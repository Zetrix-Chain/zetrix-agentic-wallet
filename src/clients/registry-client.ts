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
import { parseCardPolicy, type CardPolicyRead } from '../card-policy.js'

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
const AGENT_CERT_LEVELS = new Set(['basic', 'verified', 'either'])
const REGISTRY_TIERS = ['tier0', 'tier1', 'tier2', 'tier3', 'tier4'] as const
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
  /** Only on entries from a registry before 0.4.0. Newer ones say it per tier, in the card's `tierSettings`. */
  requiredCredential?: 'basic' | 'verified' | 'either'
  /** Only on entries from a registry before 0.4.0, as above. */
  allowedClaims?: string[]
  registryController: string
  /** Null when the entry has no Service Cert. */
  serviceCertId: string | null
}

/** Who may call one tier of a service, and what it may ask for (registry 0.4.0, `zetrix.tierSettings.tier<N>`). */
export interface RegistryTierSettings {
  /** The Agent Cert the tier accepts. */
  agentCert: 'basic' | 'verified' | 'either'
  idIssuers?: string[]
  idTypes?: string[]
  issuingCountries?: 'ANY' | string[]
  /** The identity claims the tier may ask for, with the owner's consent. */
  claims?: string[]
  ageCheck?: boolean
}

export type RegistryTier = (typeof REGISTRY_TIERS)[number]

export interface RegistryAgentCard {
  /** How the endpoint is spoken to: `A2A`, `MCP` or `web`. */
  protocol: string
  protocolVersion: string | null
  x402Support: boolean
  supportedTrust: string[]
  capabilityTags: string[]
  agentCardUrl: string
  /** Per tier, only the tiers the service has tools on. Null when the card has none (registry before 0.4.0) or it cannot be read. */
  tierSettings: Partial<Record<RegistryTier, RegistryTierSettings>> | null
  /** Why `tierSettings` on the card could not be read. Such a card gives no tier rules at all, never part of them. */
  tierSettingsProblem?: string
  /** The age an age check proves, from 1 to 150. Null when the card has none, or one outside that range. */
  minimumAge: number | null
  /**
   * Every URL the service may be called on. A card from before the list shows its one endpoint. Null when the card's list
   * cannot be read: then no URL of the service is called, but the rest of the card is still read.
   */
  verifiedEndpoints: string[] | null
  /** Why `verifiedEndpoints` on the card could not be read. */
  verifiedEndpointsProblem?: string
}

export type RegistryUnavailableCause = 'unreachable' | 'unreadable' | 'rate_limited' | 'rejected' | 'http_error' | 'bad_reply'
export type RegistryUnavailable = { available: false; cause: RegistryUnavailableCause; detail: string }

export type RegistrySearch = { available: true; total: number; skipped: number; results: RegistryEntry[] } | RegistryUnavailable

export type RegistryEntryRead =
  | {
      available: true
      found: true
      entry: RegistryEntry
      agentCard: RegistryAgentCard
      /**
       * The card's `zetrix.policy` as read, or null when the card has none (a card from before the registry shows it).
       * A policy that cannot be read does not fail the entry: it comes back as `{ ok: false, problem }`.
       */
      policy: CardPolicyRead | null
      /** `zetrix.policy` as the registry sent it, for the snapshot cache. Undefined when the card has none. */
      rawPolicy: unknown
      /** The whole agent card as the registry sent it, for a check that must see what the wallet does not parse. Never agent output as is. */
      rawCard: Record<string, unknown>
    }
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

type TierSettingsRead = Pick<RegistryAgentCard, 'tierSettings' | 'tierSettingsProblem'>

/** All of `zetrix.tierSettings` or none of it: a tier that cannot be read must not look like a tier with no rules. */
function readTierSettings(value: unknown): TierSettingsRead {
  if (value === undefined || value === null) return { tierSettings: null }
  const bad = (what: string): TierSettingsRead => ({ tierSettings: null, tierSettingsProblem: `${what} on the card cannot be read` })
  if (typeof value !== 'object' || Array.isArray(value)) return bad('tierSettings')
  const out: Partial<Record<RegistryTier, RegistryTierSettings>> = {}
  for (const tier of REGISTRY_TIERS) {
    const raw = (value as Record<string, unknown>)[tier]
    if (raw === undefined) continue
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return bad(tier)
    const t = raw as Record<string, unknown>
    if (!AGENT_CERT_LEVELS.has(t.agentCert as string)) return bad(`${tier}.agentCert`)
    const settings: RegistryTierSettings = { agentCert: t.agentCert as RegistryTierSettings['agentCert'] }
    for (const key of ['idIssuers', 'idTypes', 'claims'] as const) {
      if (t[key] === undefined) continue
      const list = strList(t[key])
      if (!list) return bad(`${tier}.${key}`)
      settings[key] = list
    }
    if (t.issuingCountries !== undefined) {
      const countries = t.issuingCountries === 'ANY' ? ('ANY' as const) : strList(t.issuingCountries)
      if (!countries) return bad(`${tier}.issuingCountries`)
      settings.issuingCountries = countries
    }
    if (t.ageCheck !== undefined) {
      if (typeof t.ageCheck !== 'boolean') return bad(`${tier}.ageCheck`)
      settings.ageCheck = t.ageCheck
    }
    out[tier] = settings
  }
  return { tierSettings: out }
}

type VerifiedEndpointsRead = Pick<RegistryAgentCard, 'verifiedEndpoints' | 'verifiedEndpointsProblem'>

/**
 * The card's endpoint list; its one endpoint when the card has no list. A malformed list is read like a malformed
 * `tierSettings`: null with the reason, never part of it, and the rest of the card is still read. Null means no URL of the
 * service may be called (service-trust.ts), so the policy tools still work while the calls stay refused.
 */
function readVerifiedEndpoints(value: unknown, endpoint: string): VerifiedEndpointsRead {
  if (value === undefined || value === null) return { verifiedEndpoints: [endpoint] }
  const bad: VerifiedEndpointsRead = { verifiedEndpoints: null, verifiedEndpointsProblem: 'verifiedEndpoints on the card cannot be read' }
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LIST_ITEMS) return bad
  const urls = value.map(endpointOf)
  return urls.every((u): u is string => u !== null) ? { verifiedEndpoints: urls } : bad
}

const MIN_AGE = 1
const MAX_AGE = 150

function readMinimumAge(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_AGE && value <= MAX_AGE ? value : null
}

function buildEntry(fields: Record<string, unknown>): RegistryEntry | null {
  const id = typeof fields.id === 'string' && UUID.test(fields.id) ? fields.id : null
  const name = str(fields.name, MAX_NAME_CHARS)
  const didZid = did(fields.didZid, 'zid')
  const didOan = fields.didOan === undefined || fields.didOan === null ? null : did(fields.didOan, 'oan')
  const type = (REGISTRY_ENTRY_TYPES as readonly unknown[]).includes(fields.type) ? (fields.type as RegistryEntryType) : null
  const endpoint = endpointOf(fields.endpoint)
  const description = typeof fields.description === 'string' ? boundText(fields.description, MAX_DESCRIPTION_CHARS) : null
  // Registry 0.4.0 dropped both. An older entry that carries one must still carry a valid one; null is the same as absent.
  const requiredCredential =
    fields.requiredCredential === undefined || fields.requiredCredential === null
      ? undefined
      : AGENT_CERT_LEVELS.has(fields.requiredCredential as string)
        ? (fields.requiredCredential as RegistryEntry['requiredCredential'])
        : null
  const allowedClaims = fields.allowedClaims === undefined || fields.allowedClaims === null ? undefined : strList(fields.allowedClaims)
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
    requiredCredential === null ||
    allowedClaims === null ||
    !registryController ||
    serviceCertId === undefined
  ) {
    return null
  }
  return {
    id,
    name,
    didZid,
    didOan,
    type,
    endpoint,
    description,
    ...(requiredCredential ? { requiredCredential } : {}),
    ...(allowedClaims ? { allowedClaims } : {}),
    registryController,
    serviceCertId,
  }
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
      ...readTierSettings(zetrix.tierSettings),
      minimumAge: readMinimumAge(zetrix.minimumAge),
      ...readVerifiedEndpoints(zetrix.verifiedEndpoints, entry.endpoint),
    },
    policy: zetrix.policy === undefined || zetrix.policy === null ? null : parseCardPolicy(zetrix.policy),
    rawPolicy: zetrix.policy ?? undefined,
    rawCard: card,
  }
}

/** The line an agent sees when the registry could not be read. It always says no endpoint was guessed. */
export function describeRegistryUnavailable(read: RegistryUnavailable): string {
  if (read.cause === 'rejected') return `The registry refused the query: ${read.detail}.`
  return `registry unavailable (${read.detail}). No endpoint was returned; do not guess one — try again later.`
}
