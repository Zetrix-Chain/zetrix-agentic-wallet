/**
 * Zetrix Registry reads: search for a listed service, and read one entry through its agent card.
 *
 * PUBLIC ROUTES ONLY. The registry serves `GET /v1/entries` (search) and
 * `GET /v1/entries/:id/agent-card.json` without auth. `GET /v1/entries/:id` needs the portal key, so
 * "read one entry" goes through the agent card, which carries every field the search result does.
 *
 * ACTIVE ONLY. Search returns Listed entries only (the registry filters on `state = 'Listed'`). The
 * agent card is still served for a Suspended entry, marked `active: false`; this client reports that
 * as `not_active` and returns none of its fields, so an agent is never handed a suspended endpoint.
 *
 * NEVER A GUESSED ENDPOINT. A registry that does not answer in 5 seconds, answers an error, or
 * answers something malformed is `available: false`. There is no fallback and no cached endpoint, so
 * the only endpoint an agent ever gets is one the registry just returned. An empty search is
 * `available: true` with no results, never an error.
 *
 * REMOTE TEXT IS BOUNDED. Names and descriptions are written by service owners and reach an agent as
 * tool output, so each is flattened to one line and cut at a fixed length.
 */
import { boundText } from './policy-vocabulary-client.js'
import { BodyTooLargeError, readBoundedText } from './bounded-body.js'
import { avgUrlProblem } from '../avg-host.js'

export const REGISTRY_TIMEOUT_MS = 5_000

/** The entry types the registry accepts. */
export const REGISTRY_ENTRY_TYPES = ['agent_service', 'skill', 'mcp_server', 'tool_api'] as const
export type RegistryEntryType = (typeof REGISTRY_ENTRY_TYPES)[number]

export const DEFAULT_SEARCH_LIMIT = 10
export const MAX_SEARCH_LIMIT = 50
export const MIN_KEYWORD_CHARS = 2
export const MAX_KEYWORD_CHARS = 100

/** Longest body read, in bytes; the read stops there. A full page of 50 results is well under this. */
const MAX_BODY_CHARS = 1024 * 1024
const MAX_NAME_CHARS = 200
const MAX_DESCRIPTION_CHARS = 500
const MAX_SHORT_CHARS = 200
const MAX_LIST_ITEMS = 50

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const REQUIRED_CREDENTIALS = new Set(['basic', 'verified', 'either'])
const ENDPOINT_SERVICE_NAMES = new Set(['A2A', 'MCP', 'web'])

/** The slice of `fetch` this needs, so a test can supply a fake without a network. */
export type HttpGet = (
  url: string,
  init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal; redirect: 'error' },
) => Promise<{
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  /** Read with a size limit (bounded-body.ts), never whole; null for a reply with no body. */
  body: ReadableStream<Uint8Array> | null
}>

export interface RegistryEntry {
  id: string
  name: string
  didZid: string
  /** Null until the registry's OAN mirror has written it back. */
  didOan: string | null
  type: RegistryEntryType
  endpoint: string
  description: string
  requiredCredential: 'basic' | 'verified' | 'either'
  allowedClaims: string[]
  registryController: string
  /** Null when the entry has no Service Cert. */
  serviceCertId: string | null
}

export interface RegistryAgentCard {
  /** How the endpoint is spoken to: `A2A`, `MCP` or `web`. */
  protocol: string
  protocolVersion: string | null
  x402Support: boolean
  supportedTrust: string[]
  capabilityTags: string[]
  agentCardUrl: string
}

export type RegistryUnavailableCause = 'unreachable' | 'unreadable' | 'rate_limited' | 'rejected' | 'http_error' | 'bad_reply'
export type RegistryUnavailable = { available: false; cause: RegistryUnavailableCause; detail: string }

export type RegistrySearch = { available: true; total: number; skipped: number; results: RegistryEntry[] } | RegistryUnavailable

export type RegistryEntryRead =
  | { available: true; found: true; entry: RegistryEntry; agentCard: RegistryAgentCard }
  | { available: true; found: false; reason: 'bad_id' | 'not_found' }
  | { available: true; found: false; reason: 'not_active'; listingState: string }
  | RegistryUnavailable

export interface SearchQuery {
  keyword: string
  type?: RegistryEntryType
  limit: number
}

/** Validate the tool's input the way the registry will, so a bad query is refused here with a clear reason. */
export function checkSearchInput(input: { keyword?: unknown; type?: unknown; limit?: unknown }):
  | { ok: true; query: SearchQuery }
  | { ok: false; error: string } {
  if (typeof input.keyword !== 'string') return { ok: false, error: 'keyword is required (2 to 100 characters).' }
  const keyword = input.keyword.trim()
  const length = Array.from(keyword).length
  if (length < MIN_KEYWORD_CHARS || length > MAX_KEYWORD_CHARS) {
    return { ok: false, error: `keyword must be ${MIN_KEYWORD_CHARS} to ${MAX_KEYWORD_CHARS} characters after trimming; got ${length}.` }
  }
  let type: RegistryEntryType | undefined
  if (input.type !== undefined && input.type !== null) {
    if (typeof input.type !== 'string' || !(REGISTRY_ENTRY_TYPES as readonly string[]).includes(input.type)) {
      return { ok: false, error: `type must be one of ${REGISTRY_ENTRY_TYPES.join(', ')}.` }
    }
    type = input.type as RegistryEntryType
  }
  let limit = DEFAULT_SEARCH_LIMIT
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_SEARCH_LIMIT) {
      return { ok: false, error: `limit must be a whole number from 1 to ${MAX_SEARCH_LIMIT}.` }
    }
    limit = input.limit
  }
  return { ok: true, query: type ? { keyword, type, limit } : { keyword, limit } }
}

function str(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const bounded = boundText(value, max)
  return bounded.length > 0 ? bounded : null
}

function optionalStr(value: unknown, max: number): string | null | undefined {
  if (value === undefined || value === null) return null
  return str(value, max) ?? undefined
}

function strList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) return null
  const out: string[] = []
  for (const v of value) {
    const s = str(v, MAX_SHORT_CHARS)
    if (s === null) return null
    out.push(s)
  }
  return out
}

/** An endpoint the agent may call: an absolute http(s) URL, unchanged. Anything else is malformed, never repaired. */
function endpointOf(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? value : null
  } catch {
    return null
  }
}

function did(value: unknown, method: 'zid' | 'oan'): string | null {
  return typeof value === 'string' && value.startsWith(`did:${method}:`) && value.length <= 300 ? value : null
}

function buildEntry(fields: Record<string, unknown>): RegistryEntry | null {
  const id = typeof fields.id === 'string' && UUID.test(fields.id) ? fields.id : null
  const name = str(fields.name, MAX_NAME_CHARS)
  const didZid = did(fields.didZid, 'zid')
  const didOan = fields.didOan === undefined || fields.didOan === null ? null : did(fields.didOan, 'oan')
  const type = (REGISTRY_ENTRY_TYPES as readonly unknown[]).includes(fields.type) ? (fields.type as RegistryEntryType) : null
  const endpoint = endpointOf(fields.endpoint)
  const description = typeof fields.description === 'string' ? boundText(fields.description, MAX_DESCRIPTION_CHARS) : null
  const requiredCredential = REQUIRED_CREDENTIALS.has(fields.requiredCredential as string)
    ? (fields.requiredCredential as RegistryEntry['requiredCredential'])
    : null
  const allowedClaims = strList(fields.allowedClaims)
  const registryController = str(fields.registryController, MAX_SHORT_CHARS)
  const serviceCertId = optionalStr(fields.serviceCertId, MAX_SHORT_CHARS)
  if (
    !id ||
    !name ||
    !didZid ||
    (fields.didOan !== undefined && fields.didOan !== null && !didOan) ||
    !type ||
    !endpoint ||
    description === null ||
    !requiredCredential ||
    !allowedClaims ||
    !registryController ||
    serviceCertId === undefined
  ) {
    return null
  }
  return { id, name, didZid, didOan, type, endpoint, description, requiredCredential, allowedClaims, registryController, serviceCertId }
}

type Fetched = { ok: true; status: number; json: unknown } | RegistryUnavailable

async function fetchJson(url: string, get: HttpGet, timeoutMs: number): Promise<Fetched> {
  let res: Awaited<ReturnType<HttpGet>>
  try {
    res = await get(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      // The base URL comes from trusted config; a redirect would send the read somewhere nobody configured.
      redirect: 'error',
    })
  } catch (e) {
    return { available: false, cause: 'unreachable', detail: `no answer — ${boundText(String((e as Error)?.message ?? e), 200)}` }
  }
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_BODY_CHARS) {
    await res.body?.cancel().catch(() => undefined)
    return { available: false, cause: 'bad_reply', detail: 'the reply declared a size larger than any real registry answer' }
  }
  let body: string
  try {
    // Counted while it is read: a reply with no content-length is cut off at the limit instead of being buffered whole.
    body = await readBoundedText(res.body, MAX_BODY_CHARS)
  } catch (e) {
    if (e instanceof BodyTooLargeError) return { available: false, cause: 'bad_reply', detail: 'the reply was larger than any real registry answer' }
    return { available: false, cause: 'unreadable', detail: `could not read the reply — ${boundText(String((e as Error)?.message ?? e), 200)}` }
  }
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    json = undefined
  }
  if (res.status === 429) return { available: false, cause: 'rate_limited', detail: 'HTTP 429: the registry is rate-limiting this address' }
  if (res.status === 400) {
    const issues = (json as { issues?: unknown } | undefined)?.issues
    const text = Array.isArray(issues)
      ? issues
          .slice(0, 5)
          .map((i) => `${boundText(String((i as { path?: unknown })?.path ?? ''), 40)}: ${boundText(String((i as { message?: unknown })?.message ?? ''), 120)}`)
          .join('; ')
      : ''
    return { available: false, cause: 'rejected', detail: `HTTP 400: the registry refused the query${text ? ` (${text})` : ''}` }
  }
  if (res.status === 404) return { ok: true, status: 404, json }
  if (!res.ok) return { available: false, cause: 'http_error', detail: `HTTP ${res.status}` }
  if (json === undefined) return { available: false, cause: 'bad_reply', detail: 'the reply was not JSON' }
  return { ok: true, status: res.status, json }
}

/** One search, never throwing. */
export async function searchRegistry(
  baseUrl: string,
  get: HttpGet,
  query: SearchQuery,
  timeoutMs = REGISTRY_TIMEOUT_MS,
): Promise<RegistrySearch> {
  const params = new URLSearchParams({ q: query.keyword })
  if (query.type) params.set('type', query.type)
  params.set('limit', String(query.limit))
  const fetched = await fetchJson(`${baseUrl.replace(/\/+$/, '')}/v1/entries?${params}`, get, timeoutMs)
  if (!('ok' in fetched)) return fetched
  if (fetched.status === 404) return { available: false, cause: 'http_error', detail: 'HTTP 404: the search route was not found' }
  const page = fetched.json as { items?: unknown; total?: unknown } | null
  if (typeof page !== 'object' || page === null || !Array.isArray(page.items) || page.items.length > MAX_SEARCH_LIMIT) {
    return { available: false, cause: 'bad_reply', detail: 'the reply carried no result list' }
  }
  const results: RegistryEntry[] = []
  let skipped = 0
  for (const raw of page.items) {
    const entry = typeof raw === 'object' && raw !== null ? buildEntry(raw as Record<string, unknown>) : null
    if (entry) results.push(entry)
    else skipped++
  }
  const total = typeof page.total === 'number' && Number.isInteger(page.total) && page.total >= 0 ? page.total : results.length
  return { available: true, total, skipped, results }
}

/** One entry through its public agent card, never throwing. */
export async function readRegistryEntry(
  baseUrl: string,
  get: HttpGet,
  id: string,
  timeoutMs = REGISTRY_TIMEOUT_MS,
): Promise<RegistryEntryRead> {
  const normalized = typeof id === 'string' ? id.trim().toLowerCase() : ''
  if (!UUID.test(normalized)) return { available: true, found: false, reason: 'bad_id' }
  const agentCardUrl = `${baseUrl.replace(/\/+$/, '')}/v1/entries/${normalized}/agent-card.json`
  const fetched = await fetchJson(agentCardUrl, get, timeoutMs)
  if (!('ok' in fetched)) return fetched
  if (fetched.status === 404) return { available: true, found: false, reason: 'not_found' }

  const card = fetched.json as Record<string, unknown> | null
  const zetrix = (card?.zetrix ?? null) as Record<string, unknown> | null
  if (typeof card !== 'object' || card === null || typeof zetrix !== 'object' || zetrix === null) {
    return { available: false, cause: 'bad_reply', detail: 'the agent card was not an object with a zetrix section' }
  }
  if (card.active !== true || zetrix.listingState !== 'Listed') {
    return { available: true, found: false, reason: 'not_active', listingState: str(zetrix.listingState, 40) ?? 'unknown' }
  }

  const services = Array.isArray(card.services) ? (card.services as Array<Record<string, unknown>>) : []
  const main = services.find((s) => typeof s === 'object' && s !== null && ENDPOINT_SERVICE_NAMES.has(s.name as string))
  const didOan = services.find((s) => s?.name === 'DID' && typeof s.endpoint === 'string' && s.endpoint.startsWith('did:oan:'))
  const didZid = (zetrix.didZid as { did?: unknown } | undefined)?.did
  const serviceCert = zetrix.serviceCert as { reference?: unknown } | undefined

  const entry = buildEntry({
    id: normalized,
    name: card.name,
    didZid,
    didOan: didOan?.endpoint,
    type: zetrix.entryType,
    endpoint: main?.endpoint,
    description: card.description,
    requiredCredential: zetrix.requiredCredential,
    allowedClaims: zetrix.allowedClaims,
    registryController: zetrix.registryController,
    serviceCertId: serviceCert?.reference,
  })
  if (!entry || !main) {
    return { available: false, cause: 'bad_reply', detail: 'the agent card was missing a field or carried no usable endpoint' }
  }
  return {
    available: true,
    found: true,
    entry,
    agentCard: {
      protocol: main.name as string,
      protocolVersion: optionalStr(main.version, 40) ?? null,
      x402Support: card.x402Support === true,
      supportedTrust: strList(card.supportedTrust) ?? [],
      capabilityTags: strList(zetrix.capabilityTags) ?? [],
      agentCardUrl,
    },
  }
}

/** The line an agent sees when the registry could not be read. It always says no endpoint was guessed. */
export function describeRegistryUnavailable(read: RegistryUnavailable): string {
  if (read.cause === 'rejected') return `The registry refused the query: ${read.detail}.`
  return `registry unavailable (${read.detail}). No endpoint was returned; do not guess one — try again later.`
}

// ---- the service card, looked up by did:zid (prove_identity's trust step) --------------------------------------------

/**
 * The registry's public card lookup by did:zid. Everything this wallet reads from it is in this block:
 *
 *   GET {REGISTRY_BASE_URL}/v1/entries/by-did/{url-encoded did:zid}/agent-card.json      public, no key
 *     200  the same agent card `GET /v1/entries/:id/agent-card.json` serves, with the AVG address on it:
 *          { name, active, zetrix: { listingState, didZid: { did }, avg: { endpoint } } }
 *     404  no Listed or Suspended entry has that did:zid
 *     400  the did:zid is not one the registry could hold (read as bad_did, not as the registry being down)
 *
 * `zetrix.avg.endpoint` is the verification gateway (AVG) the service's proof requests must name. Only Zetrix sets it, never the
 * portal or the service. A Suspended entry is served with `active: false`.
 */
export const SERVICE_CARD_BY_DID_PATH = (didZid: string): string => `/v1/entries/by-did/${encodeURIComponent(didZid)}/agent-card.json`
/** Where on the card the AVG address sits (see {@link SERVICE_CARD_BY_DID_PATH}). */
const cardAvgUrl = (zetrix: Record<string, unknown>): unknown => {
  const avg = zetrix.avg
  return typeof avg === 'object' && avg !== null ? (avg as { endpoint?: unknown }).endpoint : undefined
}

/** How long a card read is reused before the registry is asked again, so a run of proofs is not one registry call each. */
export const SERVICE_CARD_CACHE_TTL_MS = 60_000
const SERVICE_CARD_CACHE_MAX = 500

/** What the trust step needs from a Listed service's card. */
export interface ServiceCard {
  didZid: string
  /** The service name as the registry holds it, bounded to one line. */
  name: string
  /** `scheme://host[:port]` of the card's AVG address; null when the card names none, or none that is usable. */
  avgOrigin: string | null
}

export type ServiceCardLookup =
  | { available: true; found: true; card: ServiceCard }
  | { available: true; found: false; reason: 'bad_did' | 'not_found' }
  | { available: true; found: false; reason: 'not_active'; listingState: string }
  | RegistryUnavailable

/**
 * The origin of an AVG address on a card, under the same host rule as the proof request's address (avg-host.ts): https, or plain
 * http on a loopback host off mainnet only; never a private or link-local IP literal; no user name or password. A `network` left
 * out is treated as not mainnet; prove_identity always passes the wallet's own.
 */
function avgOriginOf(value: unknown, network: string | undefined): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.username !== '' || url.password !== '') return null
  if (avgUrlProblem(url, network ?? '') !== undefined) return null
  // URL.host is already lower case with the scheme's default port dropped.
  return `${url.protocol}//${url.host}`
}

/** One service card by did:zid, never throwing. */
export async function lookupServiceCard(
  baseUrl: string,
  get: HttpGet,
  didZid: string,
  timeoutMs = REGISTRY_TIMEOUT_MS,
  /** The wallet's network: on mainnet a loopback AVG on the card is refused, as in the proof request's address. */
  network?: string,
): Promise<ServiceCardLookup> {
  const wanted = did(didZid, 'zid')
  if (!wanted) return { available: true, found: false, reason: 'bad_did' }
  const fetched = await fetchJson(`${baseUrl.replace(/\/+$/, '')}${SERVICE_CARD_BY_DID_PATH(wanted)}`, get, timeoutMs)
  // The registry answers 400 only when the did:zid cannot be one of its own: the service is not listed, the registry is not down.
  if (!('ok' in fetched)) return fetched.cause === 'rejected' ? { available: true, found: false, reason: 'bad_did' } : fetched
  if (fetched.status === 404) return { available: true, found: false, reason: 'not_found' }

  const card = fetched.json as Record<string, unknown> | null
  const zetrix = (typeof card === 'object' && card !== null ? card.zetrix : null) as Record<string, unknown> | null
  if (typeof card !== 'object' || card === null || typeof zetrix !== 'object' || zetrix === null) {
    return { available: false, cause: 'bad_reply', detail: 'the service card was not an object with a zetrix section' }
  }
  // A card for another service is never used for this one.
  if ((zetrix.didZid as { did?: unknown } | undefined)?.did !== wanted) {
    return { available: false, cause: 'bad_reply', detail: 'the registry answered with the card of a different did:zid' }
  }
  if (card.active !== true || zetrix.listingState !== 'Listed') {
    return { available: true, found: false, reason: 'not_active', listingState: str(zetrix.listingState, 40) ?? 'unknown' }
  }
  const name = str(card.name, MAX_NAME_CHARS)
  if (!name) return { available: false, cause: 'bad_reply', detail: 'the service card carried no name' }
  return { available: true, found: true, card: { didZid: wanted, name, avgOrigin: avgOriginOf(cardAvgUrl(zetrix), network) } }
}

/**
 * {@link lookupServiceCard} behind a short cache. Only answers the registry actually gave are kept (a card, not found, not
 * Listed); an unavailable registry is never cached, so the next proof asks again instead of reusing a failure.
 */
export function createServiceCardLookup(opts: {
  baseUrl: string
  get: HttpGet
  timeoutMs?: number
  ttlMs?: number
  now?: () => number
  /** The wallet's network, for the AVG host rule (see lookupServiceCard). */
  network?: string
}): (didZid: string) => Promise<ServiceCardLookup> {
  const ttlMs = opts.ttlMs ?? SERVICE_CARD_CACHE_TTL_MS
  const now = opts.now ?? Date.now
  const cache = new Map<string, { at: number; read: ServiceCardLookup }>()
  return async (didZid) => {
    const hit = cache.get(didZid)
    if (hit && now() - hit.at < ttlMs) return hit.read
    cache.delete(didZid)
    const read = await lookupServiceCard(opts.baseUrl, opts.get, didZid, opts.timeoutMs, opts.network)
    if (read.available) {
      // Oldest first out: a Map iterates in insertion order.
      if (cache.size >= SERVICE_CARD_CACHE_MAX) cache.delete(cache.keys().next().value as string)
      cache.set(didZid, { at: now(), read })
    }
    return read
  }
}
