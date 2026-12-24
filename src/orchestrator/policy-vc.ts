/**
 * Issues a PolicyVC through MBI at zero fee, revoking the one currently held first.
 *
 * Order: quote (a priced template is refused before anything changes), revoke the old one and wait until MBI reports it
 * revoked, then apply. The wallet never pays for a PolicyVC: there is no settle call here at all.
 */

import type { MbiApplyBody, MbiClient, MbiRequestSigner } from '../clients/mbi-client.js'
import { revokeOldFields, revokeOldVcIds, type PolicyVcStore, type HeldPolicyVcRecord, type PendingPolicyVcOp } from '../clients/policy-vc-store.js'
import type { CardPolicy, HeldPolicyVc, PolicyVcSubject } from '../card-policy.js'
import type { HeldCredential } from './preflight.js'
import { extractValidUntil } from '../clients/vc-cache.js'
import { zetrixHexStringToBytes } from '../zetrix-hex.js'

export const REVOKE_POLL = { intervalMs: 2_000, timeoutMs: 60_000 }
export const RETRY_DELAYS_MS = [60_000, 300_000, 900_000] as const

export interface PolicyVcDeps {
  mbi: Pick<MbiClient, 'applyChallenge' | 'revoke' | 'revokeStatus' | 'quote'>
  /** Wallet BE blob signer, as SubscribeDeps.sign. */
  signBlob: (hexBlob: string) => Promise<{ signBlob: string; publicKey: string }>
  /** Request signer for /ext calls, as the credentialStatus wiring passes. */
  signRequest: MbiRequestSigner
  store: PolicyVcStore
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  /** Where the retry scheduler reports a run that threw. Defaults to stderr. */
  log?: (message: string) => void
}

export type PolicyVcOutcome =
  | { status: 'issued'; vcId: string; validUntil: string; revokedVcId?: string }
  | { status: 'revoke_pending'; heldVcId: string; nextAt: string; reason: string } // old one still applies
  | { status: 'issue_pending'; nextAt: string; reason: string; revokedVcId?: string } // nothing valid held (BR-23, AC25)
  | { status: 'revoked'; vcId: string } // a pending revoke_old completed
  | { status: 'failed'; stage: 'revoking' | 'issuing'; reason: string }
  /**
   * A price was refused. At the quote stage nothing was revoked and nothing paid. At the issuing stage (a paid 402 after
   * the old PolicyVC was already revoked) nothing was paid either, but no PolicyVC is held now, and the reason says so.
   */
  | { status: 'refused_paid'; reason: string }

export type ExpiryRead = { ok: true; validUntil: string } | { ok: false; reason: 'not_verified' | 'expired' | 'no_valid_until' }

/** The Verified Agent Cert's end date, or why there is none usable. Never yields an open-ended PolicyVC. */
export function policyVcExpiry(cert: HeldCredential | undefined, now: Date): ExpiryRead {
  if (!cert) return { ok: false, reason: 'not_verified' }
  if (cert.expired) return { ok: false, reason: 'expired' }
  if (!cert.validUntil) return { ok: false, reason: 'no_valid_until' }
  const end = Date.parse(cert.validUntil)
  if (Number.isNaN(end)) return { ok: false, reason: 'no_valid_until' }
  if (end <= now.getTime()) return { ok: false, reason: 'expired' }
  return { ok: true, validUntil: cert.validUntil }
}

/** Tails of the per-service chains: each call waits for the one before it on the same service. */
const serviceLocks = new Map<string, Promise<unknown>>()

export async function withServiceLock<T>(serviceDid: string, fn: () => Promise<T>): Promise<T> {
  const before = serviceLocks.get(serviceDid) ?? Promise.resolve()
  const run = before.then(fn, fn)
  const tail = run.catch(() => undefined)
  serviceLocks.set(serviceDid, tail)
  try {
    return await run
  } finally {
    if (serviceLocks.get(serviceDid) === tail) serviceLocks.delete(serviceDid)
  }
}

export interface IssuePolicyVcInput {
  templateDid: string
  serviceDid: string
  subject: PolicyVcSubject
  terms: HeldPolicyVc
  validUntil: string
  builtFrom: CardPolicy
  /** The PolicyVC held now, with the template it is filed under (it may differ from `templateDid`). */
  held?: HeldPolicyVcRecord & { templateDid: string }
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Fail closed: any payment option in a 402 counts as a charge, whatever its amount (zero or missing included). */
const isPaid = (accepts: ReadonlyArray<{ maxAmountRequired?: string }> | undefined): boolean => (accepts ?? []).length > 0

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Asks MBI to revoke `vcId` and polls until it reports revoked. Never throws; idempotent on MBI's side. */
export async function revokeAndConfirm(
  deps: PolicyVcDeps,
  vcId: string,
  reason = 'PolicyVC replaced',
): Promise<{ confirmed: boolean; lastError?: string }> {
  const sleep = deps.sleep ?? realSleep
  let lastError: string | undefined
  try {
    await deps.mbi.revoke(vcId, reason, deps.signRequest)
    let waited = 0
    for (;;) {
      try {
        if ((await deps.mbi.revokeStatus(vcId, deps.signRequest)).revoked) return { confirmed: true }
      } catch (err) {
        lastError = errText(err)
      }
      if (waited >= REVOKE_POLL.timeoutMs) break
      await sleep(REVOKE_POLL.intervalMs)
      waited += REVOKE_POLL.intervalMs
    }
  } catch (err) {
    lastError = errText(err)
  }
  return { confirmed: false, ...(lastError ? { lastError } : {}) }
}

/**
 * Before a new change starts, revoke the old PolicyVC that a failed `revoke_old` left live. Clears that pending only
 * once MBI confirms it revoked; otherwise leaves it as it is, and the caller must not issue (that would leave two
 * PolicyVCs in force besides the new one).
 */
export async function settleFailedRevokeOld(deps: PolicyVcDeps, templateDid: string, serviceDid: string, vcIds: string | readonly string[]): Promise<boolean> {
  const now = deps.now ?? (() => new Date())
  const left: string[] = []
  for (const vcId of typeof vcIds === 'string' ? [vcIds] : vcIds) {
    if ((await revokeAndConfirm(deps, vcId)).confirmed) await deps.store.retireHeld(templateDid, serviceDid, vcId, now().toISOString())
    else left.push(vcId)
  }
  if (left.length === 0) {
    await deps.store.clearPending(templateDid, serviceDid)
    return true
  }
  // Keep the ones still live in the record: a confirmed one is not revoked again, and none is dropped.
  const op = (await deps.store.get(templateDid, serviceDid))?.pending
  if (op?.op === 'revoke_old') {
    const { alsoVcIds: _old, ...rest } = op
    await deps.store.setPending(templateDid, serviceDid, { ...rest, ...revokeOldFields(left) })
  }
  return false
}

type ApplyChallenge =Awaited<ReturnType<PolicyVcDeps['mbi']['applyChallenge']>>

/** One holder-signed apply call. Signing and call failures come back as { error }; building the request bytes sits outside that and can still throw. */
async function applyOnce(
  deps: PolicyVcDeps,
  templateDid: string,
  subject: PolicyVcSubject,
  validUntil: string,
): Promise<{ challenge: ApplyChallenge } | { error: string }> {
  const data = JSON.stringify([{ templateId: templateDid, metadata: subject }])
  const blob = zetrixHexStringToBytes(data).toString('hex')
  try {
    const { signBlob: signData, publicKey } = await deps.signBlob(blob)
    const body: MbiApplyBody = { data, signData, publicKey, expirationDate: validUntil }
    return { challenge: await deps.mbi.applyChallenge(body) }
  } catch (err) {
    return { error: errText(err) }
  }
}

export async function issuePolicyVc(deps: PolicyVcDeps, input: IssuePolicyVcInput): Promise<PolicyVcOutcome> {
  const now = deps.now ?? (() => new Date())
  const { templateDid, serviceDid, held } = input
  const firstDelay = RETRY_DELAYS_MS[0]
  const nextAt = (): string => new Date(now().getTime() + firstDelay).toISOString()

  // (a) A template that asks for payment, of any amount, is refused before anything is revoked.
  const quoted = await deps.mbi.quote(templateDid, input.subject)
  if (quoted.paymentRequired === true) {
    return { status: 'refused_paid', reason: 'MBI charges a fee for this PolicyVC. The wallet never pays for a PolicyVC, so nothing was changed.' }
  }

  const pendingOf = (stage: 'revoking' | 'issuing', attempts: number, at: string, lastError?: string): PendingPolicyVcOp => ({
    op: 'replace',
    stage,
    ...(held ? { oldVcId: held.vcId } : {}),
    subject: input.subject,
    terms: input.terms,
    validUntil: input.validUntil,
    builtFrom: input.builtFrom,
    attempts,
    nextAt: at,
    ...(lastError ? { lastError } : {}),
  })

  // (b) Revoke the old one first, and wait for MBI to say so.
  if (held) {
    await deps.store.setPending(templateDid, serviceDid, pendingOf('revoking', 0, now().toISOString()))
    const { confirmed, lastError } = await revokeAndConfirm(deps, held.vcId)
    if (!confirmed) {
      const at = nextAt()
      await deps.store.setPending(templateDid, serviceDid, pendingOf('revoking', 1, at, lastError))
      return {
        status: 'revoke_pending',
        heldVcId: held.vcId,
        nextAt: at,
        reason: 'The old PolicyVC is not confirmed revoked yet. It still applies; the change will be retried.',
      }
    }
    await deps.store.retireHeld(held.templateDid, serviceDid, held.vcId, now().toISOString())
    await deps.store.setPending(templateDid, serviceDid, pendingOf('issuing', 0, now().toISOString()))
  }

  // (c) Apply, signed over the canonical bytes of `data` exactly as subscribe_and_issue does.
  const issuePending = async (reason: string, lastError?: string): Promise<PolicyVcOutcome> => {
    const at = nextAt()
    await deps.store.setPending(templateDid, serviceDid, pendingOf('issuing', 1, at, lastError))
    return { status: 'issue_pending', nextAt: at, reason, ...(held ? { revokedVcId: held.vcId } : {}) }
  }

  const applied = await applyOnce(deps, templateDid, input.subject, input.validUntil)
  if ('error' in applied) return issuePending('MBI could not issue the PolicyVC yet. It will be retried.', applied.error)
  const challenge = applied.challenge

  if (challenge.issued) {
    const issued = challenge.issued
    const validUntil = extractValidUntil(issued.verifiableCredential, input.validUntil) ?? input.validUntil
    await deps.store.putHeld(templateDid, serviceDid, {
      vc: issued.verifiableCredential,
      vcId: issued.vcId,
      issuedAt: now().toISOString(),
      validUntil,
      terms: input.terms,
      subject: input.subject,
      builtFrom: input.builtFrom,
    })
    await deps.store.clearPending(templateDid, serviceDid)
    return { status: 'issued', vcId: issued.vcId, validUntil, ...(held ? { revokedVcId: held.vcId } : {}) }
  }

  if (isPaid(challenge.accepts)) {
    const reason = held
      ? 'MBI asked for a fee for this PolicyVC. The wallet never pays for a PolicyVC, and the old one is already revoked, so no PolicyVC is held now.'
      : 'MBI asked for a fee for this PolicyVC. The wallet never pays for a PolicyVC, so none was issued.'
    await deps.store.setPending(templateDid, serviceDid, { ...pendingOf('issuing', 1, now().toISOString(), reason), failed: true })
    return { status: 'refused_paid', reason }
  }

  return issuePending('MBI did not issue for free')
}

/**
 * Runs the record's pending op once if it is due (nextAt <= now and not failed); null when nothing was due.
 * Does NOT take the service lock: the caller wraps it in withServiceLock(serviceDid, ...).
 */
export async function runPendingPolicyVc(deps: PolicyVcDeps, templateDid: string, serviceDid: string): Promise<PolicyVcOutcome | null> {
  const now = deps.now ?? (() => new Date())
  const rec = await deps.store.get(templateDid, serviceDid)
  const op = rec?.pending
  if (!op || op.failed || Date.parse(op.nextAt) > now().getTime()) return null

  const attempt = op.attempts + 1
  const exhausted = attempt > RETRY_DELAYS_MS.length
  const retryAt = exhausted ? op.nextAt : new Date(now().getTime() + RETRY_DELAYS_MS[attempt - 1]!).toISOString()
  /** Records this failure: another timed attempt, or the last one (failed, nextAt left as it was). */
  const fail = (next: PendingPolicyVcOp, lastError?: string): Promise<void> =>
    deps.store.setPending(templateDid, serviceDid, {
      ...next,
      attempts: attempt,
      nextAt: retryAt,
      ...(exhausted ? { failed: true as const } : {}),
      ...(lastError ? { lastError } : {}),
    })

  if (op.op === 'revoke_old') {
    const left: string[] = []
    let lastError: string | undefined
    for (const vcId of revokeOldVcIds(op)) {
      const r = await revokeAndConfirm(deps, vcId)
      if (r.confirmed) {
        await deps.store.retireHeld(templateDid, serviceDid, vcId, now().toISOString())
      } else {
        left.push(vcId)
        lastError ??= r.lastError
      }
    }
    if (left.length === 0) {
      await deps.store.clearPending(templateDid, serviceDid)
      return { status: 'revoked', vcId: op.vcId }
    }
    const { alsoVcIds: _old, ...rest } = op
    await fail({ ...rest, ...revokeOldFields(left) }, lastError)
    if (exhausted) return { status: 'failed', stage: 'revoking', reason: 'The old PolicyVC could not be confirmed revoked after several tries.' }
    return {
      status: 'revoke_pending',
      heldVcId: left[0]!,
      nextAt: retryAt,
      reason: 'The old PolicyVC is not confirmed revoked yet. It will be retried.',
    }
  }

  if (op.stage === 'revoking' && op.oldVcId) {
    const { confirmed, lastError } = await revokeAndConfirm(deps, op.oldVcId)
    if (!confirmed) {
      await fail(op, lastError)
      if (exhausted) return { status: 'failed', stage: 'revoking', reason: 'The old PolicyVC could not be confirmed revoked after several tries. It still applies.' }
      return {
        status: 'revoke_pending',
        heldVcId: op.oldVcId,
        nextAt: retryAt,
        reason: 'The old PolicyVC is not confirmed revoked yet. It still applies; the change will be retried.',
      }
    }
    const holder = await deps.store.findHeld(serviceDid)
    if (holder?.held?.vcId === op.oldVcId) await deps.store.retireHeld(holder.templateDid, serviceDid, op.oldVcId, now().toISOString())
  }

  const revokedVcId = op.oldVcId ? { revokedVcId: op.oldVcId } : {}
  const issuing: PendingPolicyVcOp = { ...op, stage: 'issuing' }
  const applied = await applyOnce(deps, templateDid, op.subject, op.validUntil)
  if ('error' in applied) {
    await fail(issuing, applied.error)
    if (exhausted) return { status: 'failed', stage: 'issuing', reason: 'MBI could not issue the PolicyVC after several tries.' }
    return { status: 'issue_pending', nextAt: retryAt, reason: 'MBI could not issue the PolicyVC yet. It will be retried.', ...revokedVcId }
  }

  const { challenge } = applied
  if (challenge.issued) {
    const { vcId, verifiableCredential } = challenge.issued
    const validUntil = extractValidUntil(verifiableCredential, op.validUntil) ?? op.validUntil
    await deps.store.putHeld(templateDid, serviceDid, {
      vc: verifiableCredential,
      vcId,
      issuedAt: now().toISOString(),
      validUntil,
      terms: op.terms,
      subject: op.subject,
      builtFrom: op.builtFrom,
    })
    await deps.store.clearPending(templateDid, serviceDid)
    return { status: 'issued', vcId, validUntil, ...revokedVcId }
  }

  if (isPaid(challenge.accepts)) {
    const reason = 'MBI asked for a fee for this PolicyVC. The wallet never pays for a PolicyVC, and no PolicyVC is held now.'
    await deps.store.setPending(templateDid, serviceDid, { ...issuing, attempts: attempt, nextAt: op.nextAt, failed: true, lastError: reason })
    return { status: 'refused_paid', reason }
  }

  await fail(issuing, 'MBI did not issue for free')
  if (exhausted) return { status: 'failed', stage: 'issuing', reason: 'MBI did not issue the PolicyVC for free after several tries.' }
  return { status: 'issue_pending', nextAt: retryAt, reason: 'MBI did not issue for free', ...revokedVcId }
}

export interface PolicyVcRetryScheduler {
  schedule(templateDid: string, serviceDid: string, nextAt: string): void
  resumeAll(): Promise<void>
  stop(): void
}

/** One timer per record, unref'd so it never keeps the process alive. Each firing runs under the per-service lock. */
export function createPolicyVcRetryScheduler(
  deps: PolicyVcDeps,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } = { setTimeout, clearTimeout },
): PolicyVcRetryScheduler {
  const now = deps.now ?? (() => new Date())
  const log = deps.log ?? ((message: string): void => void process.stderr.write(`${message}\n`))
  const active = new Map<string, ReturnType<typeof setTimeout>>()
  let stopped = false
  const keyOf = (templateDid: string, serviceDid: string): string => `${templateDid}\n${serviceDid}`

  const schedule = (templateDid: string, serviceDid: string, nextAt: string): void => {
    if (stopped) return
    const key = keyOf(templateDid, serviceDid)
    const previous = active.get(key)
    if (previous !== undefined) timers.clearTimeout(previous)
    const parsed = Date.parse(nextAt)
    const delay = Number.isNaN(parsed) ? 0 : Math.max(0, parsed - now().getTime())
    const timer = timers.setTimeout(() => {
      active.delete(key)
      void withServiceLock(serviceDid, () => runPendingPolicyVc(deps, templateDid, serviceDid))
        .then(async (outcome) => {
          if (outcome && 'nextAt' in outcome) return schedule(templateDid, serviceDid, outcome.nextAt)
          // Nothing ran (fired early, or nothing due): keep waiting for a record that is still pending.
          const pending = (await deps.store.get(templateDid, serviceDid))?.pending
          if (pending && !pending.failed) schedule(templateDid, serviceDid, pending.nextAt)
        })
        .catch(async (err: unknown) => {
          log(`PolicyVC retry for ${serviceDid} failed: ${errText(err)}`)
          try {
            // Re-arm so the record is not stranded; never sooner than the first retry delay, to avoid a hot loop on a lasting fault.
            const pending = (await deps.store.get(templateDid, serviceDid))?.pending
            if (!pending || pending.failed) return
            const earliest = now().getTime() + RETRY_DELAYS_MS[0]
            schedule(templateDid, serviceDid, new Date(Math.max(Date.parse(pending.nextAt) || 0, earliest)).toISOString())
          } catch (rearmErr) {
            log(`PolicyVC retry for ${serviceDid} could not be re-armed: ${errText(rearmErr)}`)
          }
        })
    }, delay)
    timer.unref?.()
    active.set(key, timer)
  }

  return {
    schedule,
    async resumeAll() {
      for (const rec of await deps.store.listPending()) {
        if (rec.pending && !rec.pending.failed) schedule(rec.templateDid, rec.serviceDid, rec.pending.nextAt)
      }
    },
    stop() {
      stopped = true
      for (const timer of active.values()) timers.clearTimeout(timer)
      active.clear()
    },
  }
}

/**
 * Re-issues the held PolicyVC with a new end date (same subject and terms): issue the new one first, then revoke the old.
 * Does NOT take the service lock: the caller wraps it in withServiceLock(serviceDid, ...).
 */
export async function reissuePolicyVcEndDate(
  deps: PolicyVcDeps,
  input: { templateDid: string; serviceDid: string; validUntil: string },
): Promise<PolicyVcOutcome | { status: 'not_reissued'; reason: 'none_held' | 'not_valid' | 'pending_change' | 'old_still_live' }> {
  const now = deps.now ?? (() => new Date())
  const { templateDid, serviceDid } = input
  const held = (await deps.store.get(templateDid, serviceDid))?.held
  if (!held) return { status: 'not_reissued', reason: 'none_held' }
  const pendings = (await deps.store.listPending()).filter((r) => r.serviceDid === serviceDid && r.pending)
  // Another change is still waiting for this service (under any template): never overwrite its pending slot.
  if (pendings.some((r) => !r.pending!.failed)) return { status: 'not_reissued', reason: 'pending_change' }

  // BR-22: only a PolicyVC that is still in date and not revoked is re-dated.
  const end = Date.parse(held.validUntil)
  if (Number.isNaN(end) || end <= now().getTime()) return { status: 'not_reissued', reason: 'not_valid' }
  if ((await deps.mbi.revokeStatus(held.vcId, deps.signRequest)).revoked !== false) return { status: 'not_reissued', reason: 'not_valid' }

  // A failed revoke_old means an older PolicyVC is still live: revoke it first. Re-dating over it would overwrite that
  // pending (if this re-date's own revoke fails) and lose the older vcId while it is still in force.
  for (const r of pendings) {
    const op = r.pending!
    if (op.op === 'revoke_old' && !(await settleFailedRevokeOld(deps, r.templateDid, serviceDid, revokeOldVcIds(op)))) {
      return { status: 'not_reissued', reason: 'old_still_live' }
    }
  }

  const applied = await applyOnce(deps, templateDid, held.subject, input.validUntil)
  if ('error' in applied) {
    return { status: 'failed', stage: 'issuing', reason: 'MBI could not issue the new PolicyVC. The current one is unchanged.' }
  }
  const { challenge } = applied
  if (!challenge.issued) {
    if (isPaid(challenge.accepts)) {
      return { status: 'refused_paid', reason: 'MBI asked for a fee for this PolicyVC. The wallet never pays for a PolicyVC, so the current one is unchanged.' }
    }
    return { status: 'failed', stage: 'issuing', reason: 'MBI did not issue for free. The current PolicyVC is unchanged.' }
  }

  const { vcId, verifiableCredential } = challenge.issued
  const validUntil = extractValidUntil(verifiableCredential, input.validUntil) ?? input.validUntil
  await deps.store.putHeld(templateDid, serviceDid, {
    vc: verifiableCredential,
    vcId,
    issuedAt: now().toISOString(),
    validUntil,
    terms: held.terms,
    subject: held.subject,
    ...(held.builtFrom ? { builtFrom: held.builtFrom } : {}),
  })

  const { confirmed, lastError } = await revokeAndConfirm(deps, held.vcId)
  if (!confirmed) {
    await deps.store.setPending(templateDid, serviceDid, {
      op: 'revoke_old',
      vcId: held.vcId,
      attempts: 1,
      nextAt: new Date(now().getTime() + RETRY_DELAYS_MS[0]).toISOString(),
      ...(lastError ? { lastError } : {}),
    })
    return { status: 'issued', vcId, validUntil }
  }
  await deps.store.retireHeld(templateDid, serviceDid, held.vcId, now().toISOString())
  return { status: 'issued', vcId, validUntil, revokedVcId: held.vcId }
}
