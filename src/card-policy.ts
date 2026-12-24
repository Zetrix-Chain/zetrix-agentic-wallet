/**
 * The service card's policy section, the held PolicyVC's terms, and the review check between them (PRD v1.5.4 2.11
 * BR-01, BR-17, BR-21, C.3.7, C.5).
 *
 * CARD POLICY. The registry card carries `zetrix.policy`: the PolicyVC templateDID (one for every service), the service
 * version, and the tools per tier (`tier0` to `tier4`, plus `recovery`), each with its endpoint path, description and
 * owner settings as the C.5 JSON Schema. `parseCardPolicy` reads it into plain settings (one `kind` per Admin Portal
 * type). Anything it cannot read exactly is refused as a whole: the wallet never builds or checks a PolicyVC from a
 * guessed setting.
 *
 * HELD POLICYVC. `parsePolicyVcTerms` reads a PolicyVC's credentialSubject (C.3.7): templateId, serviceDid,
 * serviceVersion, ownerDid and `tier0` to `tier4` as JSON text of `{ tool, endpoint, enable, policy }`.
 *
 * REVIEW (BR-17). `reviewPolicyVc` decides whether the owner must review this service's permissions:
 * - same version as the PolicyVC: current, nothing compared, unless the cached snapshot of that version differs from the
 *   card. The cache keeps the first copy of each version, so a difference means the service republished the version
 *   under the same number: then it is compared as below;
 * - another version: the card's tools are compared with the ones the PolicyVC was built from. Review only when a tool was
 *   added or removed, or a tool's tier, endpoint path or owner settings changed. Any other change keeps the PolicyVC.
 * Tools, tiers and endpoints are always compared with the PolicyVC itself. An enabled tool's owner settings are always
 * checked against its held values, key by key: a key added or dropped, or a held value that no longer fits the card.
 * The cached card snapshot of the PolicyVC's version, when it has the tool at the held tier and endpoint, adds an exact
 * schema comparison on top (the only check a disabled tool gets); it never clears a held-value finding. The cache keeps
 * the first copy of each version, but that is the first copy this wallet saw, not proof of what the PolicyVC was built
 * from (a cache lost and refilled after a republish holds the republished card), so the PolicyVC stays the basis.
 * Until the owner reviews, the old PolicyVC applies: a new or re-tiered tool is not enabled, and an enabled tool with a
 * setting that has no valid value (or a changed endpoint) is not called.
 */
import { boundText } from './clients/policy-vocabulary-client.js'
import { canonicalizeJson } from './canonical-json.js'

/** The tiers a PolicyVC holds, as the card and the PolicyVC name them (`tier0` .. `tier4`). */
export const POLICY_TIERS = ['0', '1', '2', '3', '4'] as const
export type PolicyTier = (typeof POLICY_TIERS)[number]
export type CardTier = PolicyTier | 'recovery'

export type OwnerSettingKind = 'number' | 'boolean' | 'pickOne' | 'pickMany' | 'text' | 'textList' | 'date'

/** One owner setting, read from its C.5 JSON Schema. */
export interface OwnerSetting {
  key: string
  description: string
  kind: OwnerSettingKind
  /** `number` with unit currency only. */
  currency?: string
  /** `pickOne` and `pickMany` only. */
  options?: string[]
  /** `textList` only. */
  maxItems?: number
  /** `textList` only, when the card sets one. */
  format?: string
}

export interface CardTool {
  tool: string
  tier: CardTier
  endpoint: string
  description: string
  /** In the order the owner is asked. Empty for a tool with none (always for Tier 0 and recovery). */
  ownerSettings: OwnerSetting[]
}

export interface CardPolicy {
  templateDid: string
  serviceVersion: string
  /** Every tool on the card, Tier 0 to 4 then recovery, in card order. */
  tools: CardTool[]
}

export type CardPolicyRead = { ok: true; policy: CardPolicy } | { ok: false; problem: string }

/** One tool in a held PolicyVC tier attribute. */
export interface HeldTool {
  tool: string
  tier: PolicyTier
  endpoint: string
  enable: boolean
  /** The owner's value per setting key. */
  policy: Record<string, unknown>
}

export interface HeldPolicyVc {
  templateId: string
  serviceDid: string
  serviceVersion: string
  ownerDid: string | null
  tools: HeldTool[]
}

export type PolicyVcTermsRead = { ok: true; terms: HeldPolicyVc } | { ok: false; problem: string }

// The registry's own limits (INTEGRATION_GUIDE 5.1), so a card outside them is refused rather than trusted.
const TOOL_NAME = /^[A-Za-z0-9_-]{2,64}$/
const SETTING_KEY = /^[a-z][A-Za-z0-9]{1,39}$/
const OPTION = /^[A-Za-z0-9_.-]{1,40}$/
const CURRENCY = /^[A-Z0-9]{2,10}$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const MAX_TOOLS = 200
const MAX_SETTINGS = 10
const MAX_OPTIONS = 50
const MAX_TOOL_DESCRIPTION = 300
const MAX_SETTING_DESCRIPTION = 100
const MAX_ENDPOINT = 255
const MAX_VERSION = 20
// SemVer 2.0 without build metadata, as the registry accepts it.
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isZid(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('did:zid:') && value.length <= 300 && !/\s/.test(value)
}

function isEndpointPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && value.length <= MAX_ENDPOINT && !/\s/.test(value)
}

export function isServiceVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_VERSION && SEMVER.test(value)
}

/**
 * SemVer 2.0 precedence: negative when `a` is lower, 0 when equal, positive when higher; null when either is not a
 * version the registry accepts.
 */
export function compareServiceVersions(a: string, b: string): number | null {
  const ma = isServiceVersion(a) ? SEMVER.exec(a) : null
  const mb = isServiceVersion(b) ? SEMVER.exec(b) : null
  if (!ma || !mb) return null
  for (let i = 1; i <= 3; i++) {
    const d = Number(ma[i]) - Number(mb[i])
    if (d !== 0) return Math.sign(d)
  }
  const pa = ma[4]
  const pb = mb[4]
  if (pa === undefined || pb === undefined) return pa === pb ? 0 : pa === undefined ? 1 : -1
  const ia = pa.split('.')
  const ib = pb.split('.')
  for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
    if (ia[i] === undefined) return -1
    if (ib[i] === undefined) return 1
    const na = /^\d+$/.test(ia[i]!)
    const nb = /^\d+$/.test(ib[i]!)
    if (na && nb) {
      const d = Number(ia[i]) - Number(ib[i])
      if (d !== 0) return Math.sign(d)
    } else if (na !== nb) {
      return na ? -1 : 1
    } else if (ia[i] !== ib[i]) {
      return ia[i]! < ib[i]! ? -1 : 1
    }
  }
  return 0
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const bounded = boundText(value, max)
  return bounded.length > 0 ? bounded : null
}

function optionList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_OPTIONS) return null
  if (!value.every((v) => typeof v === 'string' && OPTION.test(v))) return null
  return new Set(value).size === value.length ? (value as string[]) : null
}

/** One property of a tool's owner-settings JSON Schema, by the C.5 table; null for any other shape. */
function readSetting(key: string, schema: unknown): OwnerSetting | string {
  if (!SETTING_KEY.test(key)) return `owner setting key "${boundText(key, 40)}" is not a setting key`
  if (!isRecord(schema)) return `owner setting ${key} is not an object`
  const description = text(schema.description, MAX_SETTING_DESCRIPTION)
  if (!description) return `owner setting ${key} has no description`
  const base = { key, description }
  const items = isRecord(schema.items) ? schema.items : null
  switch (schema.type) {
    case 'number': {
      if (schema['x-unit'] === undefined && schema['x-currency'] === undefined) return { ...base, kind: 'number' }
      if (schema['x-unit'] === 'currency' && typeof schema['x-currency'] === 'string' && CURRENCY.test(schema['x-currency'])) {
        return { ...base, kind: 'number', currency: schema['x-currency'] }
      }
      return `owner setting ${key} has a unit or currency the wallet does not know`
    }
    case 'boolean':
      return { ...base, kind: 'boolean' }
    case 'string': {
      if (schema.enum !== undefined) {
        const options = optionList(schema.enum)
        return options ? { ...base, kind: 'pickOne', options } : `owner setting ${key} has a bad option list`
      }
      if (schema.format === 'date') return { ...base, kind: 'date' }
      if (schema.format === undefined) return { ...base, kind: 'text' }
      return `owner setting ${key} has a format the wallet does not know`
    }
    case 'array': {
      if (!items || items.type !== 'string') return `owner setting ${key} is a list of something other than text`
      if (items.enum !== undefined) {
        const options = optionList(items.enum)
        return options ? { ...base, kind: 'pickMany', options } : `owner setting ${key} has a bad option list`
      }
      const maxItems = schema.maxItems
      if (typeof maxItems !== 'number' || !Number.isInteger(maxItems) || maxItems < 1 || maxItems > 50) {
        return `owner setting ${key} has no maxItems from 1 to 50`
      }
      if (items.format === undefined) return { ...base, kind: 'textList', maxItems }
      if (items.format === 'email' || items.format === 'phone') return { ...base, kind: 'textList', maxItems, format: items.format }
      return `owner setting ${key} has a format the wallet does not know`
    }
    default:
      return `owner setting ${key} has a type the wallet does not know`
  }
}

function readTool(raw: unknown, tier: CardTier): CardTool | string {
  if (!isRecord(raw)) return `a tier ${tier} tool is not an object`
  const tool = typeof raw.tool === 'string' && TOOL_NAME.test(raw.tool) ? raw.tool : null
  if (!tool) return `a tier ${tier} tool has no valid name`
  if (!isEndpointPath(raw.endpoint)) return `tool ${tool} has no endpoint path`
  const description = text(raw.description, MAX_TOOL_DESCRIPTION)
  if (!description) return `tool ${tool} has no description`
  const ownerSettings: OwnerSetting[] = []
  if (raw.ownerSettings !== undefined && raw.ownerSettings !== null) {
    if (tier === '0' || tier === 'recovery') return `tool ${tool} is tier ${tier} and cannot have owner settings`
    const schema = raw.ownerSettings
    if (!isRecord(schema) || schema.type !== 'object' || !isRecord(schema.properties)) {
      return `tool ${tool} has owner settings that are not a JSON Schema object`
    }
    const keys = Object.keys(schema.properties)
    if (keys.length > MAX_SETTINGS) return `tool ${tool} has more than ${MAX_SETTINGS} owner settings`
    for (const key of keys) {
      const setting = readSetting(key, schema.properties[key])
      if (typeof setting === 'string') return `tool ${tool}: ${setting}`
      if (setting.currency && tier !== '3' && tier !== '4') return `tool ${tool} has a money setting outside Tier 3 and 4`
      ownerSettings.push(setting)
    }
  }
  return { tool, tier, endpoint: raw.endpoint, description, ownerSettings }
}

/** Read `zetrix.policy` from a service card. Absent on a card from before the registry shows it: the caller decides. */
export function parseCardPolicy(raw: unknown): CardPolicyRead {
  if (!isRecord(raw)) return { ok: false, problem: 'the card policy is not an object' }
  if (!isZid(raw.templateDID)) return { ok: false, problem: 'the card policy has no PolicyVC templateDID' }
  if (!isServiceVersion(raw.serviceVersion)) return { ok: false, problem: 'the card policy has no valid service version' }
  const tools: CardTool[] = []
  const names = new Set<string>()
  for (const tier of [...POLICY_TIERS, 'recovery'] as const) {
    const list = raw[tier === 'recovery' ? 'recovery' : `tier${tier}`]
    if (list === undefined || list === null) continue
    if (!Array.isArray(list)) return { ok: false, problem: `the card policy's ${tier === 'recovery' ? 'recovery' : `tier${tier}`} is not a list` }
    for (const item of list) {
      const tool = readTool(item, tier)
      if (typeof tool === 'string') return { ok: false, problem: tool }
      if (names.has(tool.tool)) return { ok: false, problem: `tool ${tool.tool} is on the card twice` }
      names.add(tool.tool)
      tools.push(tool)
      if (tools.length > MAX_TOOLS) return { ok: false, problem: `the card lists more than ${MAX_TOOLS} tools` }
    }
  }
  return { ok: true, policy: { templateDid: raw.templateDID, serviceVersion: raw.serviceVersion, tools } }
}

/** Read a PolicyVC's credentialSubject (C.3.7). Tier attributes are JSON text; an already-parsed list is accepted too. */
export function parsePolicyVcTerms(subject: unknown): PolicyVcTermsRead {
  if (!isRecord(subject)) return { ok: false, problem: 'the PolicyVC has no credentialSubject' }
  if (!isZid(subject.templateId)) return { ok: false, problem: 'the PolicyVC has no templateId' }
  if (!isZid(subject.serviceDid)) return { ok: false, problem: 'the PolicyVC has no serviceDid' }
  if (typeof subject.serviceVersion !== 'string' || subject.serviceVersion.length === 0 || subject.serviceVersion.length > MAX_VERSION) {
    return { ok: false, problem: 'the PolicyVC has no serviceVersion' }
  }
  const tools: HeldTool[] = []
  const names = new Set<string>()
  for (const tier of POLICY_TIERS) {
    let list = subject[`tier${tier}`]
    if (list === undefined || list === null || list === '') continue
    if (typeof list === 'string') {
      try {
        list = JSON.parse(list)
      } catch {
        return { ok: false, problem: `the PolicyVC's tier${tier} is not JSON` }
      }
    }
    if (!Array.isArray(list)) return { ok: false, problem: `the PolicyVC's tier${tier} is not a list` }
    for (const item of list) {
      if (!isRecord(item) || typeof item.tool !== 'string' || !TOOL_NAME.test(item.tool)) {
        return { ok: false, problem: `a tool in the PolicyVC's tier${tier} has no valid name` }
      }
      if (!isEndpointPath(item.endpoint)) return { ok: false, problem: `tool ${item.tool} in the PolicyVC has no endpoint path` }
      if (typeof item.enable !== 'boolean') return { ok: false, problem: `tool ${item.tool} in the PolicyVC has no enable flag` }
      if (item.policy !== undefined && item.policy !== null && !isRecord(item.policy)) {
        return { ok: false, problem: `tool ${item.tool} in the PolicyVC has a policy that is not an object` }
      }
      if (names.has(item.tool)) return { ok: false, problem: `tool ${item.tool} is in the PolicyVC twice` }
      names.add(item.tool)
      tools.push({ tool: item.tool, tier, endpoint: item.endpoint, enable: item.enable, policy: (item.policy as Record<string, unknown>) ?? {} })
    }
  }
  return {
    ok: true,
    terms: {
      templateId: subject.templateId,
      serviceDid: subject.serviceDid,
      serviceVersion: subject.serviceVersion,
      ownerDid: typeof subject.ownerDid === 'string' && subject.ownerDid.length > 0 ? subject.ownerDid : null,
      tools,
    },
  }
}

function validDate(value: string): boolean {
  const m = DATE.exec(value)
  if (!m) return false
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3])
}

/** Whether an owner's value is a value of this setting (C.5 "Owner value in the PolicyVC"). */
export function settingValueFits(setting: OwnerSetting, value: unknown): boolean {
  switch (setting.kind) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'text':
      return typeof value === 'string'
    case 'date':
      return typeof value === 'string' && validDate(value)
    case 'pickOne':
      return typeof value === 'string' && (setting.options ?? []).includes(value)
    case 'pickMany':
      return (
        Array.isArray(value) &&
        value.every((v) => typeof v === 'string' && (setting.options ?? []).includes(v)) &&
        new Set(value).size === value.length
      )
    case 'textList':
      return Array.isArray(value) && value.length <= (setting.maxItems ?? 50) && value.every((v) => typeof v === 'string')
  }
}

export type PolicyChange =
  | { kind: 'template_changed'; from: string; to: string }
  | { kind: 'tool_added'; tool: string; tier: PolicyTier }
  | { kind: 'tool_removed'; tool: string; tier: PolicyTier }
  | { kind: 'tier_changed'; tool: string; from: PolicyTier; to: PolicyTier }
  | { kind: 'endpoint_changed'; tool: string; from: string; to: string }
  | { kind: 'settings_changed'; tool: string; added: string[]; removed: string[]; changed: string[] }

/** What still applies until the owner reviews (BR-17, BR-29). */
export interface UntilReview {
  /** Tools on the card the old PolicyVC does not enable at their current tier: new tools and re-tiered ones. */
  notEnabled: Array<{ tool: string; reason: 'new_tool' | 'tier_changed' | 'not_enabled' }>
  /** Tools the old PolicyVC enables that the wallet still does not call. */
  blocked: Array<{ tool: string; reason: 'setting_without_value'; keys: string[] } | { tool: string; reason: 'endpoint_changed' }>
  /** Tools the old PolicyVC enables that can still be used as it allows. */
  enabled: string[]
}

export type PolicyVcReview =
  | { status: 'not_for_this_service'; policyVcServiceDid: string; serviceDid: string }
  | { status: 'current'; cardVersion: string; policyVcVersion: string; cardNewer: boolean; basis: 'same_version' | 'snapshot' | 'policy_vc' }
  | {
      status: 'review_needed'
      cardVersion: string
      policyVcVersion: string
      /** -1 lower, 1 higher, null when a version could not be ordered. */
      cardOrder: number | null
      basis: 'snapshot' | 'policy_vc'
      changes: PolicyChange[]
      untilReview: UntilReview
    }

function settingFingerprint(s: OwnerSetting): string {
  return canonicalizeJson(s)
}

/**
 * Compare the card with the held PolicyVC (BR-17). `builtFrom` is the cached card policy of the PolicyVC's version; it
 * supplies settings schemas only, and only when its version and template match the PolicyVC's.
 */
export function reviewPolicyVc(input: {
  serviceDid: string
  card: CardPolicy
  held: HeldPolicyVc
  builtFrom?: CardPolicy | null
}): PolicyVcReview {
  const { card, held } = input
  if (held.serviceDid !== input.serviceDid) {
    return { status: 'not_for_this_service', policyVcServiceDid: held.serviceDid, serviceDid: input.serviceDid }
  }
  const order = compareServiceVersions(card.serviceVersion, held.serviceVersion)
  const templateChanged = card.templateDid !== held.templateId
  const snapshot =
    input.builtFrom && input.builtFrom.serviceVersion === held.serviceVersion && input.builtFrom.templateDid === held.templateId
      ? input.builtFrom
      : null
  const republished = order === 0 && snapshot !== null && canonicalizeJson(snapshot) !== canonicalizeJson(card)
  if (order === 0 && !templateChanged && !republished) {
    return { status: 'current', cardVersion: card.serviceVersion, policyVcVersion: held.serviceVersion, cardNewer: false, basis: 'same_version' }
  }
  const cardTools = new Map(card.tools.filter((t) => t.tier !== 'recovery').map((t) => [t.tool, t]))
  const heldTools = new Map(held.tools.map((t) => [t.tool, t]))
  const changes: PolicyChange[] = []
  if (templateChanged) changes.push({ kind: 'template_changed', from: held.templateId, to: card.templateDid })

  // The basis is the PolicyVC itself: its tools, tiers and endpoints are what the owner agreed to. The snapshot is the
  // first copy this wallet saw, which need not be what the PolicyVC was built from; it only supplies a tool's settings
  // schema, and only when that snapshot tool sits at the held tier and endpoint.
  type Basis = { tool: string; tier: PolicyTier; endpoint: string; settings: OwnerSetting[] | null }
  const snapshotTools = new Map((snapshot?.tools ?? []).map((t) => [t.tool, t]))
  const basis = new Map<string, Basis>()
  for (const t of held.tools) {
    const s = snapshotTools.get(t.tool)
    const settings = s && s.tier === t.tier && s.endpoint === t.endpoint ? s.ownerSettings : null
    basis.set(t.tool, { tool: t.tool, tier: t.tier, endpoint: t.endpoint, settings })
  }

  for (const b of basis.values()) {
    if (!cardTools.has(b.tool)) changes.push({ kind: 'tool_removed', tool: b.tool, tier: b.tier })
  }
  for (const c of cardTools.values()) {
    const b = basis.get(c.tool)
    const tier = c.tier as PolicyTier
    if (!b) {
      changes.push({ kind: 'tool_added', tool: c.tool, tier })
      continue
    }
    if (b.tier !== tier) changes.push({ kind: 'tier_changed', tool: c.tool, from: b.tier, to: tier })
    if (b.endpoint !== c.endpoint) changes.push({ kind: 'endpoint_changed', tool: c.tool, from: b.endpoint, to: c.endpoint })
    const added = new Set<string>()
    const removed = new Set<string>()
    const changed = new Set<string>()
    if (b.settings) {
      // The snapshot gives the settings' schema shape only; it can add findings but never clear the held-value check.
      const before = new Map(b.settings.map((s) => [s.key, settingFingerprint(s)]))
      const after = new Map(c.ownerSettings.map((s) => [s.key, settingFingerprint(s)]))
      for (const k of after.keys()) if (!before.has(k)) added.add(k)
      for (const k of before.keys()) if (!after.has(k)) removed.add(k)
      for (const k of after.keys()) if (before.has(k) && before.get(k) !== after.get(k)) changed.add(k)
    }
    // An enabled tool's held values are what the owner agreed to: always check them, snapshot or not.
    const h = heldTools.get(c.tool)
    if (h?.enable) {
      const keys = new Set(Object.keys(h.policy))
      for (const s of c.ownerSettings) if (!keys.has(s.key)) added.add(s.key)
      for (const k of keys) if (!c.ownerSettings.some((s) => s.key === k)) removed.add(k)
      for (const s of c.ownerSettings) if (keys.has(s.key) && !settingValueFits(s, h.policy[s.key])) changed.add(s.key)
    }
    if (added.size || removed.size || changed.size) {
      changes.push({ kind: 'settings_changed', tool: c.tool, added: [...added], removed: [...removed], changed: [...changed] })
    }
  }

  if (changes.length === 0) {
    return {
      status: 'current',
      cardVersion: card.serviceVersion,
      policyVcVersion: held.serviceVersion,
      cardNewer: (order ?? 1) > 0,
      basis: snapshot ? 'snapshot' : 'policy_vc',
    }
  }
  return {
    status: 'review_needed',
    cardVersion: card.serviceVersion,
    policyVcVersion: held.serviceVersion,
    cardOrder: order,
    basis: snapshot ? 'snapshot' : 'policy_vc',
    changes,
    untilReview: untilReview(card, held),
  }
}

/** What the old PolicyVC still allows against the current card (BR-17 "until the owner reviews", BR-29). */
export function untilReview(card: CardPolicy, held: HeldPolicyVc): UntilReview {
  const heldTools = new Map(held.tools.map((t) => [t.tool, t]))
  const out: UntilReview = { notEnabled: [], blocked: [], enabled: [] }
  for (const c of card.tools) {
    if (c.tier === 'recovery') continue
    const h = heldTools.get(c.tool)
    if (!h) {
      out.notEnabled.push({ tool: c.tool, reason: 'new_tool' })
    } else if (h.tier !== c.tier) {
      out.notEnabled.push({ tool: c.tool, reason: 'tier_changed' })
    } else if (!h.enable) {
      out.notEnabled.push({ tool: c.tool, reason: 'not_enabled' })
    } else if (h.endpoint !== c.endpoint) {
      out.blocked.push({ tool: c.tool, reason: 'endpoint_changed' })
    } else {
      const missing = c.ownerSettings.filter((s) => !(s.key in h.policy) || !settingValueFits(s, h.policy[s.key])).map((s) => s.key)
      if (missing.length) out.blocked.push({ tool: c.tool, reason: 'setting_without_value', keys: missing })
      else out.enabled.push(c.tool)
    }
  }
  return out
}

export interface ToolChoice {
  tool: string
  enable: boolean
  settings?: Record<string, unknown>
}

export type ChoiceProblem =
  | { kind: 'unknown_tool' | 'recovery_tool' | 'duplicate_tool'; tool: string }
  | { kind: 'missing_setting' | 'extra_setting'; tool: string; keys: string[] }
  | { kind: 'invalid_value'; tool: string; key: string }

export type ChoicesCheck = { ok: true; tools: HeldTool[] } | { ok: false; problems: ChoiceProblem[] }

/**
 * Check the owner's choices against the card. Every card tool in tiers 0-4 comes back in card order: an enabled
 * tool carries its settings, anything unlisted or switched off is not enabled with no values (BR-03).
 */
export function checkPolicyChoices(card: CardPolicy, choices: readonly ToolChoice[]): ChoicesCheck {
  const problems: ChoiceProblem[] = []
  const byName = new Map(card.tools.map((t) => [t.tool, t]))
  const chosen = new Map<string, ToolChoice>()
  for (const choice of choices) {
    const tool = byName.get(choice.tool)
    if (!tool) {
      problems.push({ kind: 'unknown_tool', tool: choice.tool })
    } else if (tool.tier === 'recovery') {
      problems.push({ kind: 'recovery_tool', tool: choice.tool })
    } else if (chosen.has(choice.tool)) {
      problems.push({ kind: 'duplicate_tool', tool: choice.tool })
    } else {
      chosen.set(choice.tool, choice)
    }
  }
  const tools: HeldTool[] = []
  for (const c of card.tools) {
    if (c.tier === 'recovery') continue
    const choice = chosen.get(c.tool)
    if (!choice || !choice.enable) {
      tools.push({ tool: c.tool, tier: c.tier, endpoint: c.endpoint, enable: false, policy: {} })
      continue
    }
    const settings = choice.settings ?? {}
    const known = new Set(c.ownerSettings.map((s) => s.key))
    const missing = c.ownerSettings.filter((s) => !(s.key in settings)).map((s) => s.key)
    const extra = Object.keys(settings).filter((k) => !known.has(k))
    if (missing.length) problems.push({ kind: 'missing_setting', tool: c.tool, keys: missing })
    if (extra.length) problems.push({ kind: 'extra_setting', tool: c.tool, keys: extra })
    for (const s of c.ownerSettings) {
      if (s.key in settings && !settingValueFits(s, settings[s.key])) problems.push({ kind: 'invalid_value', tool: c.tool, key: s.key })
    }
    tools.push({ tool: c.tool, tier: c.tier, endpoint: c.endpoint, enable: true, policy: { ...settings } })
  }
  return problems.length ? { ok: false, problems } : { ok: true, tools }
}

export type PolicyVcSubject = Record<
  'templateId' | 'serviceDid' | 'serviceVersion' | 'ownerDid' | 'tier0' | 'tier1' | 'tier2' | 'tier3' | 'tier4',
  string
>

/** The PolicyVC credentialSubject (C.3.7): each tier is JSON text of its tools; recovery tools are never listed. */
export function buildPolicyVcSubject(input: { card: CardPolicy; serviceDid: string; ownerDid: string; tools: readonly HeldTool[] }): PolicyVcSubject {
  const tier = (n: PolicyTier): string =>
    JSON.stringify(input.tools.filter((t) => t.tier === n).map((t) => ({ tool: t.tool, endpoint: t.endpoint, enable: t.enable, policy: t.policy })))
  return {
    templateId: input.card.templateDid,
    serviceDid: input.serviceDid,
    serviceVersion: input.card.serviceVersion,
    ownerDid: input.ownerDid,
    tier0: tier('0'),
    tier1: tier('1'),
    tier2: tier('2'),
    tier3: tier('3'),
    tier4: tier('4'),
  }
}

/** Whether two tool lists carry the same terms, ignoring order. */
export function sameTerms(a: readonly HeldTool[], b: readonly HeldTool[]): boolean {
  if (a.length !== b.length) return false
  const key = (t: HeldTool): string => `${t.tool}\n${t.tier}\n${t.endpoint}\n${t.enable}\n${canonicalizeJson(t.policy)}`
  const left = a.map(key).sort()
  const right = b.map(key).sort()
  return left.every((k, i) => k === right[i])
}
