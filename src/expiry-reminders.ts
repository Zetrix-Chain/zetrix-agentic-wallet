/**
 * Reminders to the owner before an Agent Cert or Identity VC expires.
 *
 * The lead times follow PRD 2.9 BR-18: an Identity VC 30 days before it expires; a Verified Agent Cert 30 days before and
 * on the day it expires. A Basic Agent Cert gets none (BR-18 does not ask for it, and it is reissued without an owner check).
 *
 * The wallet cannot reach the owner on its own: it only answers tool calls. So a reminder rides on a tool result the agent
 * relays (wallet_status), and each one is given once per lead time. A cert first seen on its last day gets one reminder,
 * not two. What was given is kept in a small file, so a restart does not repeat it, and only credentials still held are
 * kept in it, so it does not grow.
 *
 * A reminder names the kind of credential, its vcId, the ID type of the owner check and the expiry date. It never carries
 * a claim of the credential: the Identity VC holds personal data.
 *
 * Nothing here can fail the call it rides on: a store that cannot be read or written, or a damaged pair file, means fewer or
 * repeated reminders, never an error.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { AGENT_CERT_TEMPLATES } from './agent-cert-templates.js'
import type { IdentityPairStore, PairIdType } from './clients/identity-pair-store.js'
import { extractValidUntil, type VcCacheStore } from './clients/vc-cache.js'

/** EXPIRY_REMINDERS: on unless "off" (or "none", "false", "0"). */
export function parseExpiryReminders(raw: string | undefined): boolean {
  return !['off', 'none', 'false', '0'].includes(raw?.trim().toLowerCase() ?? '')
}

export type ReminderCredential = 'Basic Agent Cert' | 'Verified Agent Cert' | 'Identity VC'

/** Days before expiry, per PRD 2.9 BR-18. 0 is the day it expires: less than a day left. */
export const EXPIRY_LEAD_DAYS: Readonly<Record<ReminderCredential, readonly number[]>> = {
  'Identity VC': [30],
  'Verified Agent Cert': [30, 0],
  'Basic Agent Cert': [],
}

export interface ExpiryReminder {
  credential: ReminderCredential
  vcId: string
  /** The ID type of the owner check the credential belongs to, for the two credentials of a pair. */
  idType?: PairIdType
  validUntil: string
  /** Whole days left, rounded up: 1 means less than a day. */
  daysLeft: number
  /** The lead time this reminder is for; 0 is the day it expires. */
  leadDays: number
  /** What to tell the owner, in plain words. */
  message: string
}

/** The reminders already given, as `<vcId>|<validUntil>|<leadDays>`. */
export interface ShownReminderStore {
  load(): Promise<Set<string>>
  save(keys: Set<string>): Promise<void>
}

/** One JSON file. Missing or damaged reads as nothing shown: the worst case is a reminder given again. */
export function createFsShownReminderStore(path: string): ShownReminderStore {
  return {
    async load() {
      try {
        const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
        const shown = (parsed as { shown?: unknown })?.shown
        return new Set(Array.isArray(shown) ? shown.filter((k): k is string => typeof k === 'string') : [])
      } catch {
        return new Set()
      }
    },
    async save(keys) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, JSON.stringify({ shown: [...keys] }), { encoding: 'utf8', mode: 0o600 })
        await rename(temp, path)
      } catch (err) {
        await rm(temp, { force: true })
        throw err
      }
    },
  }
}

export interface ExpiryReminderDeps {
  cache?: VcCacheStore
  identityPairs?: IdentityPairStore
  shown: ShownReminderStore
  /** The configured Verified Agent Cert template, which may differ from the built-in ones. */
  verifiedTemplateId?: string
  /**
   * The issuer's revoke status (MBI), asked only for a reminder that is otherwise due: a credential revoked elsewhere, or
   * one whose cached copy outlived a full revoke, gets none. Also asked of a later Verified cert before it counts against
   * the "last Verified cert" warning. Absent: not asked.
   */
  revoked?: (vcId: string) => Promise<boolean>
  now?: () => Date
}

interface Held {
  credential: ReminderCredential
  vcId: string
  idType?: PairIdType
  validUntil?: string
}

const DAY_MS = 86_400_000
const ID_TYPE_WORDS: Record<PairIdType, string> = { NATIONAL_ID: 'National ID', PASSPORT: 'passport' }

function agentCertKind(templateId: string, verifiedTemplateId: string | undefined): ReminderCredential | undefined {
  if (verifiedTemplateId && templateId === verifiedTemplateId) return 'Verified Agent Cert'
  const template = AGENT_CERT_TEMPLATES.find((t) => t.templateId === templateId)
  if (!template) return undefined
  return template.kind === 'verified' ? 'Verified Agent Cert' : 'Basic Agent Cert'
}

async function heldCredentials(deps: ExpiryReminderDeps): Promise<Held[]> {
  const held: Held[] = []
  const seen = new Set<string>()
  // Pairs first, so a paired cert that is also in the cache keeps its ID type.
  try {
    for (const pair of (await deps.identityPairs?.list()) ?? []) {
      for (const [credential, paired] of [
        ['Verified Agent Cert', pair.agentCert],
        ['Identity VC', pair.identityVc],
      ] as const) {
        if (seen.has(paired.vcId)) continue
        seen.add(paired.vcId)
        // Revoked already, its Identity VC revoke still owed: seen, so its cached copy is skipped too, but no reminder.
        if (credential === 'Verified Agent Cert' && pair.agentCertRevokedAt !== undefined) continue
        held.push({ credential, vcId: paired.vcId, idType: pair.idType, validUntil: paired.validUntil ?? extractValidUntil(paired.vc) })
      }
    }
  } catch {
    // A damaged pair file is reported where the pair is used; it must not hide the cached credentials here.
  }
  try {
    for (const entry of (await deps.cache?.list()) ?? []) {
      const credential = agentCertKind(entry.templateId, deps.verifiedTemplateId)
      if (!credential || !entry.vcId || seen.has(entry.vcId)) continue
      seen.add(entry.vcId)
      held.push({ credential, vcId: entry.vcId, validUntil: entry.validUntil })
    }
  } catch {
    // Same: no reminders from the cache rather than a failed call.
  }
  return held
}

function reminderMessage(h: Held, validUntil: string, daysLeft: number, last: boolean): string {
  const which = h.idType ? `${h.credential} from the ${ID_TYPE_WORDS[h.idType]} check` : h.credential
  const when = daysLeft <= 1 ? 'within a day' : `in ${daysLeft} days`
  const renew =
    h.credential === 'Verified Agent Cert'
      ? 'It cannot be renewed: the owner applies again with a new owner check (request_agent_cert_verification), after the owner agrees.' +
        (last
          ? ' It is the last Verified Agent Cert this wallet holds: replace it before it expires to keep the tool permissions that depend on it.'
          : '')
      : 'A new one comes with a new owner check (request_agent_cert_verification), after the owner agrees.'
  return `Tell the owner: their ${which} (${h.vcId}) expires ${when}, on ${validUntil.slice(0, 10)}. ${renew}`
}

/** A lead time is reached when the days left are at most it; the day of expiry (0) is reached with less than a day left. */
const reached = (lead: number, daysLeft: number) => daysLeft <= Math.max(lead, 1)

/**
 * The reminders due now that were not given before, recorded as given. Call it only where the result reaches the agent.
 */
export async function takeExpiryReminders(deps: ExpiryReminderDeps): Promise<ExpiryReminder[]> {
  const now = (deps.now ?? (() => new Date()))().getTime()
  const held = await heldCredentials(deps)
  const expiryOf = (h: Held) => (h.validUntil ? new Date(h.validUntil).getTime() : Number.NaN)
  // One MBI question per vcId per call, shared by the reminder check and the "last cert" check.
  const statuses = new Map<string, Promise<boolean>>()
  const isRevoked = (vcId: string): Promise<boolean> => {
    if (!deps.revoked) return Promise.resolve(false)
    let status = statuses.get(vcId)
    if (!status) {
      status = deps.revoked(vcId)
      statuses.set(vcId, status)
    }
    return status
  }
  // Another Verified cert that is still valid after `expiry`. A revoked one (a cached copy that outlived a full revoke)
  // does not count; nor does one whose status cannot be read, so the owner gets the warning rather than lose it.
  const outlivedBy = async (h: Held, expiry: number): Promise<boolean> => {
    for (const o of held) {
      if (o === h || o.credential !== 'Verified Agent Cert' || (o.validUntil && !(expiryOf(o) > expiry))) continue
      if (!(await isRevoked(o.vcId).catch(() => true))) return true
    }
    return false
  }
  let loaded: Set<string>
  try {
    loaded = await deps.shown.load()
  } catch {
    loaded = new Set()
  }
  const shown = new Set(loaded)

  const due: ExpiryReminder[] = []
  const heldIds = new Set(held.map((h) => h.vcId))
  for (const h of held) {
    if (!h.validUntil) continue
    const expiry = expiryOf(h)
    if (Number.isNaN(expiry) || expiry <= now) continue
    const daysLeft = Math.ceil((expiry - now) / DAY_MS)
    // The nearest lead time reached: a cert first seen on its last day gets the on-the-day reminder only.
    const lead = [...EXPIRY_LEAD_DAYS[h.credential]].sort((a, b) => a - b).find((l) => reached(l, daysLeft))
    if (lead === undefined) continue
    const key = `${h.vcId}|${h.validUntil}|${lead}`
    if (shown.has(key)) continue
    if (deps.revoked) {
      let revoked: boolean
      try {
        revoked = await isRevoked(h.vcId)
      } catch {
        // Not known: held back, not recorded, so a later call asks again.
        continue
      }
      if (revoked) {
        // Recorded, so the status is not asked again before the next lead time.
        shown.add(key)
        continue
      }
    }
    shown.add(key)
    // The last one: no other unrevoked Verified Agent Cert held that is still valid after this one expires (or has no expiry).
    const last = h.credential === 'Verified Agent Cert' && !(await outlivedBy(h, expiry))
    due.push({
      credential: h.credential,
      vcId: h.vcId,
      ...(h.idType ? { idType: h.idType } : {}),
      validUntil: h.validUntil,
      daysLeft,
      leadDays: lead,
      message: reminderMessage(h, h.validUntil, daysLeft, last),
    })
  }

  // Keep only what is still held, so the record does not grow with every replaced credential.
  const kept = new Set([...shown].filter((k) => heldIds.has(k.split('|')[0])))
  const changed = kept.size !== loaded.size || [...kept].some((k) => !loaded.has(k))
  try {
    if (changed) await deps.shown.save(kept)
  } catch {
    // Not recorded: the reminder may be given again, which is better than not giving it.
  }
  return due
}
