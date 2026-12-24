/**
 * Keeps the held PolicyVCs in line with the Verified Agent Certs this wallet holds.
 *
 * One rule, applied after a cert is revoked in chat, by a daily status check of the held certs (so a cert revoked by
 * anyone else is caught too), and when a new cert arrives:
 *
 * - No valid Verified Agent Cert is left, and at least one was revoked: every held PolicyVC is revoked through MBI's
 *   holder revoke. A cert that only ran out does not trigger this; its PolicyVCs end with it.
 * - A valid cert is left: each held PolicyVC whose end date differs from the latest end date among the valid certs is
 *   re-issued with that date, new one first, then the old one revoked (reissuePolicyVcEndDate). This both shortens a
 *   PolicyVC after the longer cert was revoked and extends it when a newer cert with a later expiry arrives.
 *
 * Never run for a replacement: the chat entry point takes `replacement: true` and does nothing, and while a replacement is
 * open the cert being replaced (and only that one) counts as still held even when it shows revoked; that skip is logged.
 * Revoking only an Identity VC keeps the PolicyVCs.
 *
 * Nothing is dropped silently. A PolicyVC revoke that is not confirmed becomes the record's durable `revoke_old` pending,
 * retried by the PolicyVC retry scheduler (+1, +5, +15 minutes). A re-issue that fails, or a cert status that cannot be
 * read, is retried by this module on the same delays and then logged; the next daily check tries again. A cert revoked in
 * chat is kept in a durable "owed" record until a run finishes, so the next daily check still counts it after a restart,
 * even when the cert is no longer held anywhere.
 */

import { revokeOldFields, revokeOldVcIds, type PolicyVcRecord } from '../clients/policy-vc-store.js'
import type { CascadeOwedStore } from '../clients/cascade-owed-store.js'
import type { StoredSsivcSession } from '../clients/ssivc-session-store.js'
import type { IdentityPairStore } from '../clients/identity-pair-store.js'
import type { VcCacheStore } from '../clients/vc-cache.js'
import { isLegacyAiBirthcert } from '../agent-cert-templates.js'
import {
  RETRY_DELAYS_MS,
  reissuePolicyVcEndDate,
  revokeAndConfirm,
  withServiceLock,
  type PolicyVcDeps,
  type PolicyVcRetryScheduler,
} from './policy-vc.js'

/** How often the held certs' status is checked. */
export const DAILY_CHECK_MS = 24 * 60 * 60_000
/** First daily check after start, so it does not compete with start-up. */
export const FIRST_CHECK_DELAY_MS = 60_000
/** End dates closer than this count as the same (MBI may round the date it writes into the PolicyVC). */
export const END_DATE_TOLERANCE_MS = 60_000
/** A replacement session older than this no longer holds back the cascade (an abandoned one must not block it forever). */
export const REPLACEMENT_OPEN_MAX_MS = 7 * 24 * 60 * 60_000

const REVOKE_REASON = 'Verified Agent Cert revoked'

export interface HeldAgentCert {
  vcId: string
  validUntil?: string
}

export interface PolicyVcCascadeDeps {
  policyVc: PolicyVcDeps
  /** Arms the durable retry of a `revoke_old` pending this module leaves. */
  scheduler?: Pick<PolicyVcRetryScheduler, 'schedule'>
  /** Every Verified Agent Cert held (identity pairs and the VC cache), one entry per vcId. */
  listAgentCerts: () => Promise<HeldAgentCert[]>
  /** The vcIds of the Identity VCs held next to the certs. */
  listIdentityVcIds: () => Promise<string[]>
  /** Has the issuer revoked this cert? May throw; a throw is "could not tell". */
  certStatus: (vcId: string) => Promise<{ revoked: boolean }>
  /** While a cert replacement is in progress, the vcId of the cert it replaces; otherwise undefined. Absent means never. */
  replacedCertVcId?: () => Promise<string | undefined>
  /** Certs revoked in chat whose cascade has not finished yet. Absent: only the in-memory retries carry them. */
  owed?: CascadeOwedStore
  log?: (message: string) => void
}

export type CascadeTrigger = 'cert_revoked' | 'daily_check' | 'cert_arrived'

export type ServiceResult = { templateDid: string; serviceDid: string } & (
  | { status: 'revoked'; vcIds: string[] }
  | { status: 'revoke_pending'; vcId: string; nextAt: string; reason: string }
  | { status: 'reissued'; vcId: string; validUntil: string; revokedVcId?: string }
  | { status: 'unchanged' }
  | { status: 'retry'; reason: string }
  | { status: 'failed'; reason: string }
)

export type CascadeResult =
  | { action: 'none'; reason: 'identity_vc_only' | 'replacement' | 'no_policy_vc' | 'no_valid_cert_none_revoked' | 'in_line' }
  | { action: 'deferred'; reason: string }
  | { action: 'revoke_all'; services: ServiceResult[] }
  | { action: 'redate'; validUntil: string; services: ServiceResult[] }

export interface CascadeInput {
  trigger: CascadeTrigger
  /** A Verified Agent Cert just revoked in chat: counted as revoked whatever MBI says yet, held locally or not. */
  revokedVcId?: string
  /** More certs revoked in chat and still owed a cascade (from the owed record), counted the same way. */
  revokedVcIds?: readonly string[]
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** A replacement is open while its SSIVC session is recent and its new cert has not been collected yet. */
export function isReplacementOpen(
  session: StoredSsivcSession | null,
  input: { holderDid: string; collectedAt?: string; now: Date },
): boolean {
  if (!session || session.replacing !== true || session.holderDid !== input.holderDid) return false
  const created = Date.parse(session.createdAt)
  if (Number.isNaN(created) || input.now.getTime() - created > REPLACEMENT_OPEN_MAX_MS) return false
  const collected = input.collectedAt ? Date.parse(input.collectedAt) : NaN
  return Number.isNaN(collected) || collected < created
}

/** Runs the rule once. Retry and logging are the caller's (see createPolicyVcCascade). */
export async function reconcilePolicyVcs(deps: PolicyVcCascadeDeps, input: CascadeInput): Promise<CascadeResult> {
  const now = deps.policyVc.now ?? (() => new Date())
  const records = await deps.policyVc.store.list()
  const held = records.filter((r): r is PolicyVcRecord & { held: NonNullable<PolicyVcRecord['held']> } => !!r.held)
  // A record with no PolicyVC held may still have one on its way (a replace waiting to issue) or an old one to revoke.
  // A revoke_old whose retries ran out is still a live PolicyVC: a run that revokes picks it up again.
  const touched = records.filter((r) => r.held || (r.pending && (!r.pending.failed || r.pending.op === 'revoke_old')))
  if (touched.length === 0) return { action: 'none', reason: 'no_policy_vc' }

  const replaced = await deps.replacedCertVcId?.()
  const chatRevoked = new Set([...(input.revokedVcIds ?? []), ...(input.revokedVcId !== undefined ? [input.revokedVcId] : [])])
  let anyRevoked = chatRevoked.size > 0
  let latestEnd: number | undefined
  let latestEndText: string | undefined
  const unknown: string[] = []

  for (const cert of await deps.listAgentCerts()) {
    let revoked: boolean
    if (chatRevoked.has(cert.vcId)) {
      revoked = true
    } else {
      try {
        revoked = (await deps.certStatus(cert.vcId)).revoked
      } catch (err) {
        unknown.push(`${cert.vcId}: ${errText(err)}`)
        continue
      }
    }
    if (revoked) {
      // While a replacement is open, the cert it replaces still counts as held; any other revoked cert does not.
      if (replaced === undefined || cert.vcId !== replaced || chatRevoked.has(cert.vcId)) {
        anyRevoked = true
        continue
      }
      deps.log?.(`Verified Agent Cert ${cert.vcId} shows revoked but is being replaced; it counts as held until the replacement is collected.`)
    }
    const end = cert.validUntil ? Date.parse(cert.validUntil) : NaN
    if (Number.isNaN(end) || end <= now().getTime()) continue
    if (latestEnd === undefined || end > latestEnd) {
      latestEnd = end
      latestEndText = cert.validUntil
    }
  }

  // Acting on a partial picture could revoke PolicyVCs a cert we could not read still backs.
  if (unknown.length > 0) return { action: 'deferred', reason: `Could not read the status of a Verified Agent Cert (${unknown.join('; ')}).` }

  if (latestEnd === undefined) {
    if (!anyRevoked) return { action: 'none', reason: 'no_valid_cert_none_revoked' }
    const services: ServiceResult[] = []
    for (const rec of touched) services.push(await withServiceLock(rec.serviceDid, () => revokeRecord(deps, rec.templateDid, rec.serviceDid)))
    return { action: 'revoke_all', services }
  }

  const services: ServiceResult[] = []
  for (const rec of held) {
    const heldEnd = Date.parse(rec.held.validUntil)
    if (!Number.isNaN(heldEnd) && Math.abs(heldEnd - latestEnd) <= END_DATE_TOLERANCE_MS) continue
    services.push(await withServiceLock(rec.serviceDid, () => redateRecord(deps, rec.templateDid, rec.serviceDid, latestEndText!)))
  }
  if (services.length === 0) return { action: 'none', reason: 'in_line' }
  return { action: 'redate', validUntil: latestEndText!, services }
}

/** Re-reads the record under the lock, then revokes its held PolicyVC and any older one a pending op still names. */
async function revokeRecord(deps: PolicyVcCascadeDeps, templateDid: string, serviceDid: string): Promise<ServiceResult> {
  const { store } = deps.policyVc
  const now = deps.policyVc.now ?? (() => new Date())
  const base = { templateDid, serviceDid }
  const rec = await store.get(templateDid, serviceDid)
  const op = rec?.pending
  const vcIds = new Set<string>()
  if (rec?.held) vcIds.add(rec.held.vcId)
  if (op?.op === 'revoke_old') for (const id of revokeOldVcIds(op)) vcIds.add(id)
  if (op?.op === 'replace' && op.oldVcId) vcIds.add(op.oldVcId)
  // A change still waiting to issue would put a PolicyVC back with no cert behind it: stop it, and say why.
  if (op?.op === 'replace' && !op.failed) {
    await store.setPending(templateDid, serviceDid, { ...op, failed: true, lastError: 'Stopped: no valid Verified Agent Cert is held.' })
  }
  if (vcIds.size === 0) return { ...base, status: 'unchanged' }

  const confirmed: string[] = []
  const notConfirmed: Array<{ vcId: string; lastError?: string }> = []
  for (const vcId of vcIds) {
    const r = await revokeAndConfirm(deps.policyVc, vcId, REVOKE_REASON)
    if (r.confirmed) {
      await store.retireHeld(templateDid, serviceDid, vcId, now().toISOString())
      confirmed.push(vcId)
    } else {
      notConfirmed.push({ vcId, ...(r.lastError ? { lastError: r.lastError } : {}) })
    }
  }
  if (notConfirmed.length === 0) {
    if (op) await store.clearPending(templateDid, serviceDid)
    return { ...base, status: 'revoked', vcIds: confirmed }
  }
  // Every one left unconfirmed stays in the retry record, the held one (the one in force) first.
  const first = notConfirmed[0]!
  const lastError = notConfirmed.find((n) => n.lastError)?.lastError
  const nextAt = new Date(now().getTime() + RETRY_DELAYS_MS[0]).toISOString()
  await store.setPending(templateDid, serviceDid, {
    op: 'revoke_old',
    ...revokeOldFields(notConfirmed.map((n) => n.vcId)),
    attempts: 1,
    nextAt,
    ...(lastError ? { lastError } : {}),
  })
  deps.scheduler?.schedule(templateDid, serviceDid, nextAt)
  const others = notConfirmed.slice(1).map((n) => n.vcId)
  return {
    ...base,
    status: 'revoke_pending',
    vcId: first.vcId,
    nextAt,
    reason:
      'The PolicyVC is not confirmed revoked yet; it will be retried.' + (others.length > 0 ? ` Also not confirmed revoked, retried with it: ${others.join(', ')}.` : ''),
  }
}

async function redateRecord(deps: PolicyVcCascadeDeps, templateDid: string, serviceDid: string, validUntil: string): Promise<ServiceResult> {
  const base = { templateDid, serviceDid }
  let out: Awaited<ReturnType<typeof reissuePolicyVcEndDate>>
  try {
    out = await reissuePolicyVcEndDate(deps.policyVc, { templateDid, serviceDid, validUntil })
  } catch (err) {
    return { ...base, status: 'retry', reason: errText(err) }
  }
  // A revoke of the old one that did not land is a durable pending: arm its retry.
  const pending = (await deps.policyVc.store.get(templateDid, serviceDid))?.pending
  if (pending && !pending.failed) deps.scheduler?.schedule(templateDid, serviceDid, pending.nextAt)

  switch (out.status) {
    case 'issued':
      return { ...base, status: 'reissued', vcId: out.vcId, validUntil: out.validUntil, ...(out.revokedVcId ? { revokedVcId: out.revokedVcId } : {}) }
    case 'not_reissued':
      // Another change, or an old PolicyVC still live, stands in the way: try again later. Otherwise there is nothing valid to re-date.
      if (out.reason === 'pending_change' || out.reason === 'old_still_live') return { ...base, status: 'retry', reason: out.reason }
      return { ...base, status: 'unchanged' }
    case 'refused_paid':
      return { ...base, status: 'failed', reason: out.reason }
    case 'failed':
      return { ...base, status: 'retry', reason: out.reason }
    default:
      return { ...base, status: 'retry', reason: `unexpected outcome ${out.status}` }
  }
}

const needsRetry = (r: CascadeResult): boolean =>
  r.action === 'deferred' || ((r.action === 'revoke_all' || r.action === 'redate') && r.services.some((s) => s.status === 'retry'))

export interface PolicyVcCascade {
  /**
   * Call after a Verified Agent Cert or Identity VC is revoked in chat. `replacement: true` (a revoke that is part of a
   * cert replacement) does nothing. Revoking only an Identity VC keeps the PolicyVCs.
   */
  afterCredentialRevoked(input: { vcId: string; kind?: 'agent_cert' | 'identity_vc'; replacement?: boolean }): Promise<CascadeResult>
  /** Call when a new Verified Agent Cert has been saved. */
  certArrived(): Promise<CascadeResult>
  /** The daily status check, run now. */
  dailyCheck(): Promise<CascadeResult>
  /** Starts the daily check (first run shortly after start). */
  start(): void
  stop(): void
}

/** Runs one at a time; a run that needs a retry is re-run at +1, +5, +15 minutes, then logged and left to the next daily check. */
export function createPolicyVcCascade(
  deps: PolicyVcCascadeDeps,
  timers: {
    setTimeout: typeof setTimeout
    clearTimeout: typeof clearTimeout
    setInterval: typeof setInterval
    clearInterval: typeof clearInterval
  } = { setTimeout, clearTimeout, setInterval, clearInterval },
): PolicyVcCascade {
  const log = deps.log ?? ((message: string): void => void process.stderr.write(`${message}\n`))
  let chain: Promise<unknown> = Promise.resolve()
  let stopped = false
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>()
  let interval: ReturnType<typeof setInterval> | undefined
  let first: ReturnType<typeof setTimeout> | undefined

  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => undefined)
    return run
  }

  const report = (input: CascadeInput, result: CascadeResult): void => {
    if (result.action !== 'revoke_all' && result.action !== 'redate') return
    for (const s of result.services) {
      if (s.status === 'failed') log(`PolicyVC for ${s.serviceDid} could not follow the Verified Agent Cert (${input.trigger}): ${s.reason}`)
      if (s.status === 'revoke_pending') log(`PolicyVC ${s.vcId} for ${s.serviceDid} is not confirmed revoked yet; retry at ${s.nextAt}.`)
    }
  }

  const attempt = (input: CascadeInput, tries: number): Promise<CascadeResult> =>
    serial(async () => {
      let result: CascadeResult
      let owedIds: string[] = []
      try {
        owedIds = deps.owed ? await deps.owed.list() : []
        result = await reconcilePolicyVcs(deps, owedIds.length > 0 ? { ...input, revokedVcIds: owedIds } : input)
      } catch (err) {
        result = { action: 'deferred', reason: errText(err) }
      }
      report(input, result)
      // Settled only once nothing is left to revoke: a revoke still unconfirmed keeps the cert owed, so a later run (in
      // another process, with the pair gone) still knows to revoke after the PolicyVC retries run out.
      if (owedIds.length > 0 && (await owedSettled(result))) {
        await deps.owed!.remove(owedIds).catch((err) => log(`PolicyVC cascade: could not clear the owed record: ${errText(err)}`))
      }
      if (needsRetry(result)) {
        const delay = RETRY_DELAYS_MS[tries]
        if (delay === undefined || stopped) {
          log(`PolicyVC cascade (${input.trigger}) still not done after ${tries} retries; the daily check will try again. Last: ${JSON.stringify(result)}`)
        } else {
          const timer = timers.setTimeout(() => {
            pendingTimers.delete(timer)
            void attempt(input, tries + 1)
          }, delay)
          timer.unref?.()
          pendingTimers.add(timer)
        }
      }
      return result
    })

  const owedSettled = async (result: CascadeResult): Promise<boolean> => {
    if (needsRetry(result)) return false
    if (result.action !== 'revoke_all') return true
    try {
      return (await deps.policyVc.store.list()).every((r) => !r.held && r.pending?.op !== 'revoke_old')
    } catch {
      return false
    }
  }

  /** Saved before the run, so a run cut short is still counted by the next daily check. */
  const recordOwed = async (vcId: string): Promise<void> => {
    if (!deps.owed) return
    await deps.owed.add(vcId).catch((err) => log(`PolicyVC cascade: could not record cert ${vcId} as owed: ${errText(err)}`))
  }

  return {
    async afterCredentialRevoked({ vcId, kind, replacement }) {
      if (replacement) return { action: 'none', reason: 'replacement' }
      if (kind === 'identity_vc') return { action: 'none', reason: 'identity_vc_only' }
      if (kind === undefined) {
        // Not told which it was: an Identity VC held keeps the PolicyVCs; an id that is neither held cert nor Identity VC
        // is not taken for a cert, so only what the held certs' status shows is acted on.
        let identity = false
        let cert = false
        try {
          identity = (await deps.listIdentityVcIds()).includes(vcId)
          cert = (await deps.listAgentCerts()).some((c) => c.vcId === vcId)
        } catch {
          // Could not tell: run as the daily check does, which acts only on what MBI reports.
        }
        if (identity && !cert) return { action: 'none', reason: 'identity_vc_only' }
        if (cert) await recordOwed(vcId)
        return attempt(cert ? { trigger: 'cert_revoked', revokedVcId: vcId } : { trigger: 'cert_revoked' }, 0)
      }
      await recordOwed(vcId)
      return attempt({ trigger: 'cert_revoked', revokedVcId: vcId }, 0)
    },
    certArrived: () => attempt({ trigger: 'cert_arrived' }, 0),
    dailyCheck: () => attempt({ trigger: 'daily_check' }, 0),
    start() {
      if (stopped || interval !== undefined) return
      first = timers.setTimeout(() => void attempt({ trigger: 'daily_check' }, 0), FIRST_CHECK_DELAY_MS)
      first.unref?.()
      interval = timers.setInterval(() => void attempt({ trigger: 'daily_check' }, 0), DAILY_CHECK_MS)
      interval.unref?.()
    },
    stop() {
      stopped = true
      if (first !== undefined) timers.clearTimeout(first)
      if (interval !== undefined) timers.clearInterval(interval)
      for (const t of pendingTimers) timers.clearTimeout(t)
      pendingTimers.clear()
    },
  }
}

/** The Verified Agent Certs held: each identity pair's cert, and the VC cache's copy under the Verified template, once per vcId. */
export async function listHeldVerifiedCerts(
  pairs: Pick<IdentityPairStore, 'list'>,
  cache: Pick<VcCacheStore, 'get'>,
  verifiedTemplateId: string | undefined,
): Promise<HeldAgentCert[]> {
  const out = new Map<string, HeldAgentCert>()
  for (const pair of await pairs.list()) {
    out.set(pair.agentCert.vcId, { vcId: pair.agentCert.vcId, ...(pair.agentCert.validUntil ? { validUntil: pair.agentCert.validUntil } : {}) })
  }
  const cached = verifiedTemplateId ? await cache.get(verifiedTemplateId) : null
  // A legacy AI Birthcert under the Verified id is retired, not a held Agent Cert.
  if (cached?.vcId && !out.has(cached.vcId) && !isLegacyAiBirthcert(cached.vc)) out.set(cached.vcId, { vcId: cached.vcId, ...(cached.validUntil ? { validUntil: cached.validUntil } : {}) })
  return [...out.values()]
}

/** The VC cache, telling `onSaved` after a Verified Agent Cert is written to it (a newly collected cert). */
export function notifyOnVerifiedCertSaved<C extends Pick<VcCacheStore, 'set'>>(cache: C, verifiedTemplateId: string | undefined, onSaved: () => void): C {
  return {
    ...cache,
    async set(templateId: string, entry: Parameters<VcCacheStore['set']>[1]) {
      await cache.set(templateId, entry)
      if (verifiedTemplateId !== undefined && templateId === verifiedTemplateId) onSaved()
    },
  }
}
