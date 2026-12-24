/**
 * Where the wallet may send a request whose URL came from the agent. `pay_and_fetch` fetches a URL the agent
 * passes and returns the answer, so without this an agent (or a prompt-injected one) could make the wallet read its own
 * machine, the local network or a cloud metadata service (169.254.169.254) and hand the answer back. One rule, for every
 * request and every redirect hop:
 *
 * - https only, and no user name or password in the URL;
 * - never this machine, a private, link-local, shared (CGNAT), multicast or otherwise non-public address, on any network,
 *   IPv4 or IPv6, including an IPv4 address carried inside an IPv6 one (::ffff:a.b.c.d, NAT64, 6to4). The URL parser has
 *   already turned decimal, octal and hex IPv4 forms (http://2130706433/) into dotted ones, so those are caught too;
 * - a host NAME is resolved, and refused when ANY address it resolves to is one of those;
 * - redirects are never left to fetch: each hop's Location goes through the same check, at most MAX_REDIRECTS of them.
 *
 * Remaining gap (DNS rebinding): the name is resolved here, and fetch resolves it again when it connects. A name whose DNS
 * answer changes between the two (public now, private a moment later) is not caught. Closing it means pinning the
 * connection to the checked address, which the global fetch gives no hook for: it would need undici's Agent with a
 * `connect.lookup` (a new dependency), or replacing fetch with node:https (and redoing decompression, streaming and
 * timeouts by hand). Egress rules on the host (no route to 169.254.169.254 or the private ranges) are the backstop.
 *
 * The loopback exception config.ts makes for URLs the OPERATOR sets (plain http to localhost) does not apply here: a URL
 * from the agent that names this machine is exactly what this check is for.
 */

import { isIP } from 'node:net'
import { ProveRefusal } from './orchestrator/prove-refusal.js'

/** How many redirects one request may follow. */
export const MAX_REDIRECTS = 5

/** Every address a host name resolves to, as `dns.promises.lookup(name, { all: true })` gives them. */
export type LookupAll = (hostname: string) => Promise<ReadonlyArray<{ address: string; family?: number }>>

type AddressKind = 'loopback' | 'non-public' | 'public'

/** Dotted IPv4 to its four octets; undefined when it is not exactly that. */
function ipv4Octets(s: string): number[] | undefined {
  const parts = s.split('.')
  if (parts.length !== 4) return undefined
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN))
  return octets.every((o) => o >= 0 && o <= 255) ? octets : undefined
}

function ipv4Kind([a, b, c]: number[]): AddressKind {
  if (a === 127) return 'loopback'
  if (
    a === 0 || // "this network", 0.0.0.0/8
    a === 10 ||
    (a === 100 && b! >= 64 && b! <= 127) || // shared address space (CGNAT) 100.64/10
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol assignments, TEST-NET-1
    (a === 192 && b === 88 && c === 99) || // 6to4 relay anycast
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a! >= 224 // multicast, reserved, broadcast
  ) {
    return 'non-public'
  }
  return 'public'
}

/** An IPv6 address (no brackets, no zone) to its eight 16-bit groups; undefined when it is not one. */
function ipv6Groups(s: string): number[] | undefined {
  let text = s
  let tail: number[] = []
  // A trailing dotted IPv4 part (::ffff:1.2.3.4) is two groups.
  const lastColon = text.lastIndexOf(':')
  if (lastColon < 0) return undefined
  if (text.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4Octets(text.slice(lastColon + 1))
    if (!v4) return undefined
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!]
    const prefix = text.slice(0, lastColon + 1)
    text = prefix.endsWith('::') ? prefix : prefix.slice(0, -1)
  }
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN)))
  const head = parse(halves[0]!)
  const rest = halves.length === 2 ? parse(halves[1]!) : []
  const want = 8 - tail.length
  if ([...head, ...rest].some((g) => Number.isNaN(g))) return undefined
  if (halves.length === 1 && head.length !== want) return undefined
  if (halves.length === 2 && head.length + rest.length >= want) return undefined
  const zeros = new Array<number>(want - head.length - rest.length).fill(0)
  return [...head, ...zeros, ...rest, ...tail]
}

function ipv6Kind(g: number[]): AddressKind {
  const embedded = (hi: number, lo: number) => ipv4Kind([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff])
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0)
  if (zero(0, 7) && g[7] === 1) return 'loopback' // ::1
  if (zero(0, 6)) return 'non-public' // :: and the deprecated IPv4-compatible ::a.b.c.d
  if (zero(0, 5) && g[5] === 0xffff) return embedded(g[6]!, g[7]!) // IPv4-mapped ::ffff:a.b.c.d
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return embedded(g[6]!, g[7]!) // IPv4-translated ::ffff:0:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b) return embedded(g[6]!, g[7]!) // NAT64 64:ff9b::/96 (and the local-use /48)
  if (g[0] === 0x2002) return embedded(g[1]!, g[2]!) === 'public' ? 'public' : 'non-public' // 6to4
  const top = g[0]!
  if ((top & 0xfe00) === 0xfc00) return 'non-public' // unique local fc00::/7
  if ((top & 0xffc0) === 0xfe80 || (top & 0xffc0) === 0xfec0) return 'non-public' // link-local fe80::/10, old site-local fec0::/10
  if ((top & 0xff00) === 0xff00) return 'non-public' // multicast
  if (top === 0x0100 && zero(1, 4)) return 'non-public' // discard-only 100::/64
  if (top === 0x2001 && (g[1] === 0x0db8 || g[1] === 0)) return 'non-public' // documentation, Teredo
  return 'public'
}

/**
 * What an IP address is: as a URL's hostname gives it (IPv6 in brackets) or as DNS returns it (no brackets, perhaps a
 * zone). Undefined when the text is not an IP address at all.
 */
export function ipAddressKind(text: string): AddressKind | undefined {
  let s = text.toLowerCase()
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1)
  s = s.replace(/%.*$/, '') // an IPv6 zone (fe80::1%eth0)
  const v4 = ipv4Octets(s)
  if (v4) return ipv4Kind(v4)
  if (!s.includes(':')) return undefined
  const groups = ipv6Groups(s)
  // Looks like IPv6 but this parser cannot read it: fail closed.
  return groups ? ipv6Kind(groups) : 'non-public'
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)

/**
 * A refused destination. `requestsSent` is how many requests of the chain had already gone out when the refused one was
 * stopped: 0 when the URL itself was refused, more when a redirect target was.
 */
export class DestinationRefusal extends ProveRefusal {
  readonly why: string
  readonly requestsSent: number

  constructor(why: string, requestsSent = 0) {
    super('DESTINATION_NOT_ALLOWED', requestsSent === 0 ? `${why} Nothing was fetched or paid.` : `${why} The wallet did not call that address. Nothing was paid.`, 'stop')
    this.why = why
    this.requestsSent = requestsSent
  }
}

function refuse(why: string, requestsSent = 0): DestinationRefusal {
  return new DestinationRefusal(why, requestsSent)
}

/** Throws DESTINATION_NOT_ALLOWED unless `raw` is an https URL on a public address; returns the parsed URL. No DNS. */
export function checkUrlShape(raw: string, what = 'The URL'): URL {
  let url: URL
  try {
    url = new URL(String(raw).trim())
  } catch {
    throw refuse(`${what} is not a valid URL.`)
  }
  if (url.protocol !== 'https:') throw refuse(`${what} must be https; the wallet does not fetch ${url.protocol.replace(/:$/, '')} URLs for an agent.`)
  if (url.username !== '' || url.password !== '') throw refuse(`${what} carries a user name or password, which the wallet does not send.`)
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) throw refuse(`${what} names this machine, which the wallet does not fetch for an agent.`)
  const kind = ipAddressKind(host)
  if (kind === 'loopback') throw refuse(`${what} names this machine, which the wallet does not fetch for an agent.`)
  if (kind === 'non-public') throw refuse(`${what} names a private, link-local or otherwise non-public address, which the wallet does not fetch for an agent.`)
  return url
}

/**
 * Throws DESTINATION_NOT_ALLOWED unless `raw` passes checkUrlShape and, for a host name, every address it resolves to is
 * public. A name that does not resolve is refused too: the wallet cannot tell where it would go.
 */
export async function checkDestination(raw: string, lookup: LookupAll, what = 'The URL'): Promise<URL> {
  const url = checkUrlShape(raw, what)
  const host = url.hostname.replace(/\.$/, '')
  if (ipAddressKind(host) !== undefined || isIP(host) !== 0) return url
  let addresses: ReadonlyArray<{ address: string }>
  try {
    addresses = await lookup(host)
  } catch {
    throw refuse(`The host name in ${lower(what)} could not be resolved, so the wallet cannot check where it leads.`)
  }
  if (addresses.length === 0) throw refuse(`The host name in ${lower(what)} could not be resolved, so the wallet cannot check where it leads.`)
  for (const { address } of addresses) {
    const kind = ipAddressKind(address)
    if (kind !== 'public') {
      throw refuse(`The host name in ${lower(what)} resolves to this machine or a private, link-local or otherwise non-public address, which the wallet does not fetch for an agent.`)
    }
  }
  return url
}

/** A redirect answer under `redirect: 'manual'`: Node returns the 3xx itself, a browser an opaque redirect. */
export function isRedirect(res: Response): boolean {
  return res.type === 'opaqueredirect' || [301, 302, 303, 307, 308].includes(res.status)
}

/** Headers that must not follow a request to another origin: credentials, and a payment signed for the first one. */
const CROSS_ORIGIN_DROPPED = new Set(['authorization', 'proxy-authorization', 'cookie', 'x-payment'])
/** Headers that describe a body, dropped when a redirect turns the request into a GET. */
const BODY_HEADERS = new Set(['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location'])

function filterHeaders(headers: RequestInit['headers'], drop: Set<string>): Record<string, string> | undefined {
  if (headers === undefined) return undefined
  const out: Record<string, string> = {}
  new Headers(headers).forEach((value, key) => {
    if (!drop.has(key.toLowerCase())) out[key] = value
  })
  return out
}

/** The request for the next hop, the way fetch's own redirect handling would build it. */
function nextHopInit(init: RequestInit, status: number, from: URL, to: URL): RequestInit {
  let next: RequestInit = { ...init }
  const method = (init.method ?? 'GET').toUpperCase()
  if (((status === 301 || status === 302) && method === 'POST') || (status === 303 && method !== 'GET' && method !== 'HEAD')) {
    next = { ...next, method: 'GET', body: undefined, headers: filterHeaders(next.headers, BODY_HEADERS) }
  }
  if (from.origin !== to.origin) next = { ...next, headers: filterHeaders(next.headers, CROSS_ORIGIN_DROPPED) }
  return next
}

export interface GuardedFetchOptions {
  /** Follow redirects (each hop checked). When false, a redirect answer is returned as it is, for the caller to handle. */
  followRedirects: boolean
}

export type GuardedFetch = (url: string, init: RequestInit, opts: GuardedFetchOptions) => Promise<Response>

/**
 * fetch, with checkDestination before every request and every redirect hop. Redirects are always `manual` to fetch.
 * Throws DESTINATION_NOT_ALLOWED (a ProveRefusal) for a refused address, before that request is sent.
 */
export function createGuardedFetch(deps: { fetchFn: typeof fetch; lookup: LookupAll; maxRedirects?: number }): GuardedFetch {
  const maxRedirects = deps.maxRedirects ?? MAX_REDIRECTS
  return async (url, init, opts) => {
    let current = await checkDestination(url, deps.lookup)
    let currentInit: RequestInit = { ...init, redirect: 'manual' }
    for (let hops = 0; ; hops++) {
      const res = await deps.fetchFn(current.href, currentInit)
      if (!opts.followRedirects || !isRedirect(res)) return res
      // An opaque redirect (a browser) shows no Location; nothing to follow.
      const location = res.headers?.get?.('location')
      if (!location) return res
      const sent = hops + 1
      if (hops >= maxRedirects) throw refuse(`The URL redirected more than ${maxRedirects} times, so the wallet stopped following it.`, sent)
      let target: URL
      try {
        target = new URL(location, current)
      } catch {
        throw refuse('The URL redirected to an address that is not a valid URL.', sent)
      }
      let checked: URL
      try {
        checked = await checkDestination(target.href, deps.lookup, 'The address the URL redirected to')
      } catch (err) {
        throw err instanceof DestinationRefusal ? refuse(err.why, sent) : err
      }
      currentInit = { ...nextHopInit(currentInit, res.status, current, checked), redirect: 'manual' }
      current = checked
    }
  }
}

/** Whether an error is this module's refusal. */
export function isDestinationRefusal(err: unknown): err is DestinationRefusal {
  return err instanceof DestinationRefusal
}
