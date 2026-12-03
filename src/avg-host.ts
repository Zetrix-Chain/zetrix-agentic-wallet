/**
 * Which hosts an AVG address may name. One rule for both places an AVG address is read: the proof request's
 * header (x401-audience.ts), checked before the wallet's first GET to it, and the service's registry card (registry-client.ts).
 *
 * The header is written by the service, and the definition is read from its address BEFORE the registry check, so a hostile
 * service could otherwise point the wallet at the owner's own machine or local network. So:
 * - https, or plain http only on a loopback host (localhost, 127.0.0.1, [::1]) and only off mainnet: local stand-in gateways and
 *   the e2e tests use it on testnet;
 * - no loopback host of any form on mainnet, over https either;
 * - never a private, link-local, shared, multicast or otherwise non-public IP literal, on any network, IPv4 or IPv6, including an
 *   IPv4 address carried inside an IPv6 one (::ffff:a.b.c.d, NAT64, 6to4).
 *
 * Host NAMES are not resolved: a public-looking name whose DNS answer is a private address is not caught here. That would need the
 * check at connect time, which fetch does not expose; the registry check is what decides trust in any case.
 */

/** Mainnet, told the way the rest of the wallet tells it apart from testnet. */
export const isMainnet = (network: string): boolean => network.includes('mainnet')

/** The loopback hosts plain http is accepted for, off mainnet: the same set config.ts accepts for its local URLs. */
const HTTP_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

type HostKind = 'loopback' | 'non-public' | 'public'

/** Dotted IPv4 to its four octets; undefined when it is not exactly that. The URL parser has already normalised other forms. */
function ipv4Octets(s: string): number[] | undefined {
  const parts = s.split('.')
  if (parts.length !== 4) return undefined
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN))
  return octets.every((o) => o >= 0 && o <= 255) ? octets : undefined
}

function ipv4Kind([a, b, c]: number[]): HostKind {
  if (a === 127) return 'loopback'
  if (
    a === 0 || // "this network", 0.0.0.0
    a === 10 ||
    (a === 100 && b! >= 64 && b! <= 127) || // shared address space (CGNAT)
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol assignments, TEST-NET-1
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a! >= 224 // multicast, reserved, broadcast
  ) {
    return 'non-public'
  }
  return 'public'
}

/** An IPv6 literal (no brackets) to its eight 16-bit groups; undefined when it is not one. */
function ipv6Groups(s: string): number[] | undefined {
  let text = s
  let tail: number[] = []
  // A trailing dotted IPv4 part (::ffff:1.2.3.4) is two groups.
  const lastColon = text.lastIndexOf(':')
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

function ipv6Kind(g: number[]): HostKind {
  const embedded = (hi: number, lo: number) => ipv4Kind([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff])
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0)
  if (zero(0, 7) && g[7] === 1) return 'loopback' // ::1
  if (zero(0, 6)) return 'non-public' // :: and the deprecated IPv4-compatible ::a.b.c.d
  if (zero(0, 5) && g[5] === 0xffff) return embedded(g[6]!, g[7]!) // IPv4-mapped ::ffff:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b) return embedded(g[6]!, g[7]!) // NAT64 64:ff9b::/96 (and the local-use /48)
  if (g[0] === 0x2002) return embedded(g[1]!, g[2]!) === 'public' ? 'public' : 'non-public' // 6to4
  const top = g[0]!
  if ((top & 0xfe00) === 0xfc00) return 'non-public' // unique local fc00::/7
  if ((top & 0xffc0) === 0xfe80 || (top & 0xffc0) === 0xfec0) return 'non-public' // link-local fe80::/10, old site-local fec0::/10
  if ((top & 0xff00) === 0xff00) return 'non-public' // multicast
  if (top === 0x2001 && (g[1] === 0x0db8 || g[1] === 0)) return 'non-public' // documentation, Teredo
  return 'public'
}

/** What a URL's host is, from its literal form alone (no DNS). `hostname` as the URL parser gives it: IPv6 in brackets. */
export function hostKind(hostname: string): HostKind {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback'
  if (host.startsWith('[') && host.endsWith(']')) {
    const groups = ipv6Groups(host.slice(1, -1))
    // A bracketed host the URL parser accepted is always valid IPv6; refuse anything this parser cannot read, to fail closed.
    return groups ? ipv6Kind(groups) : 'non-public'
  }
  const v4 = ipv4Octets(host)
  return v4 ? ipv4Kind(v4) : 'public'
}

/**
 * Why an AVG at `url` may not be contacted on `network`, as the end of a sentence ("... must be https"), or undefined when it may.
 * Covers the scheme and the host; user name, path and the rest are the caller's.
 */
export function avgUrlProblem(url: URL, network: string): string | undefined {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'must be https'
  const kind = hostKind(url.hostname)
  if (kind === 'non-public') return 'names a private, link-local or otherwise non-public IP address, which a verifier never has'
  if (kind === 'loopback' && isMainnet(network)) return 'names this machine (a loopback host), which is refused on mainnet'
  if (url.protocol === 'https:') return undefined
  if (HTTP_LOOPBACK_HOSTS.has(url.hostname) && !isMainnet(network)) return undefined
  return 'must be https (plain http only for localhost, and never on mainnet)'
}
