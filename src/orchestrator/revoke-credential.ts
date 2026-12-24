/**
 * Revoking the owner's Verified Agent Cert and the Identity VC issued with it.
 *
 * A pair is always revoked as both of its VC ids, the Agent Cert first, one revoke call each. The Agent Cert is never
 * revoked alone: nothing here takes a single VC id to revoke, and a VC id given to find a pair still revokes both.
 * If the cert is revoked and the Identity VC is not, the pair is kept with the cert marked revoked, so the next revoke
 * sends only the Identity VC. Once both are revoked the pair is dropped from the store, and so is the cert's VC cache
 * entry, so nothing reading the cache takes the revoked cert as still held.
 *
 * {@link revokeIdentityPair} is the step other flows call; {@link revokeCredentialTool} is the owner-confirmed chat tool.
 */

import { createHash } from 'node:crypto'
import { ID_TYPES, type IdentityPair, type IdentityPairStore, type PairIdType } from '../clients/identity-pair-store.js'
import type { VcCacheStore } from '../clients/vc-cache.js'
import type { PolicyVcCascade } from './policy-vc-cascade.js'

export interface RevokePairDeps {
  pairs: IdentityPairStore
  /** Revokes one exact VC id at its issuer. Resolves only once the issuer said it is revoked. */
  revokeVc: (vcId: string) => Promise<void>
  /**
   * Asks the issuer's revoke status for one VC id. Consulted only after a revoke call failed: a VC it shows revoked
   * counts as `revoked_earlier` (an earlier call whose answer was lost, or a revoke made elsewhere). Without it, or when
   * it fails, the failed call stands.
   */
  isRevoked?: (vcId: string) => Promise<boolean>
  now: () => Date
  /**
   * The local VC cache. Once both credentials are revoked, the Agent Cert's entry is removed from it, but only while it
   * still holds that very cert: a newer cert cached under the same template is left alone. A partial revoke keeps it.
   */
  cache?: Pick<VcCacheStore, 'get' | 'remove'>
  /**
   * Told once the Agent Cert is revoked (now or by an earlier call), so PolicyVCs it backed follow it. Run after the
   * pair lock is released; its failure is reported beside the outcome and never hides the revoke.
   */
  cascade?: Pick<PolicyVcCascade, 'afterCredentialRevoked'>
}

export type RevokeItemResult = 'revoked' | 'revoked_earlier' | 'failed' | 'not_attempted'

export interface RevokeItem {
  credential: 'Verified Agent Cert' | 'Identity VC'
  vcId: string
  result: RevokeItemResult
  error?: string
}

export interface RevokePairOutcome {
  /** `revoked`: both are revoked. `partially_revoked`: the cert is, the Identity VC is not. `not_revoked`: neither is. */
  status: 'revoked' | 'partially_revoked' | 'not_revoked' | 'not_held' | 'changed'
  idType: PairIdType
  results: RevokeItem[]
  /** Set when the revoke went through but this wallet could not record it. */
  storeError?: string
}

const locks = new Map<PairIdType, Promise<unknown>>()

/** One revoke at a time per ID type in this process, so two calls never send the same pair twice at once. */
function withPairLock<T>(idType: PairIdType, fn: () => Promise<T>): Promise<T> {
  const prior = locks.get(idType) ?? Promise.resolve()
  const run = prior.then(fn, fn)
  const tail = run.catch(() => undefined)
  locks.set(idType, tail)
  void tail.then(() => {
    if (locks.get(idType) === tail) locks.delete(idType)
  })
  return run
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Sends one revoke and sets the item's result. True when the VC is revoked at the issuer, now or before. */
async function revokeItem(deps: RevokePairDeps, item: RevokeItem): Promise<boolean> {
  try {
    await deps.revokeVc(item.vcId)
    item.result = 'revoked'
    return true
  } catch (err) {
    if (deps.isRevoked) {
      try {
        if (await deps.isRevoked(item.vcId)) {
          item.result = 'revoked_earlier'
          return true
        }
      } catch {
        // The status check failing says nothing about the VC: the failed revoke call stands.
      }
    }
    item.result = 'failed'
    item.error = errorText(err)
    return false
  }
}

/**
 * Revokes the pair held for this ID type: the Agent Cert, then the Identity VC. The Identity VC is not sent when the cert
 * could not be revoked. Never throws for a failed revoke call; the outcome says what happened to each id.
 *
 * `expected`: when given, the pair is revoked only if it is still that one (same id and state), checked under the lock;
 * otherwise nothing is sent and the status is `changed`.
 */
export function revokeIdentityPair(deps: RevokePairDeps, idType: PairIdType, expected?: (pair: IdentityPair) => boolean): Promise<RevokePairOutcome> {
  return withPairLock(idType, async () => {
    const pair = await deps.pairs.get(idType)
    if (!pair) return { status: 'not_held', idType, results: [] }
    if (expected && !expected(pair)) return { status: 'changed', idType, results: [] }

    const cert: RevokeItem = { credential: 'Verified Agent Cert', vcId: pair.agentCert.vcId, result: 'not_attempted' }
    const identity: RevokeItem = { credential: 'Identity VC', vcId: pair.identityVc.vcId, result: 'not_attempted' }
    const results = [cert, identity]

    let certRevokedAt = pair.agentCertRevokedAt
    if (certRevokedAt) {
      cert.result = 'revoked_earlier'
    } else {
      if (!(await revokeItem(deps, cert))) return { status: 'not_revoked', idType, results }
      certRevokedAt = deps.now().toISOString()
    }

    const identityRevoked = await revokeItem(deps, identity)

    const storeErrors: string[] = []
    try {
      if (identityRevoked) await deps.pairs.remove(idType)
      else if (!pair.agentCertRevokedAt) await deps.pairs.put({ ...pair, agentCertRevokedAt: certRevokedAt })
    } catch (err) {
      storeErrors.push(errorText(err))
    }
    if (identityRevoked && deps.cache) {
      try {
        const cached = await deps.cache.get(pair.agentCert.templateId)
        if (cached?.vcId === pair.agentCert.vcId) await deps.cache.remove(pair.agentCert.templateId)
      } catch (err) {
        storeErrors.push(errorText(err))
      }
    }
    const storeError = storeErrors.length > 0 ? storeErrors.join('; ') : undefined
    return {
      status: identityRevoked ? 'revoked' : 'partially_revoked',
      idType,
      results,
      ...(storeError ? { storeError } : {}),
    }
  })
}

export interface RevokeCredentialInput {
  idType?: string
  vcId?: string
  confirmId?: string
}

/** Binds a confirmation to the exact pair shown: its ID type, both VC ids and whether the cert is already revoked. */
export function revokeConfirmId(pair: IdentityPair): string {
  const basis = JSON.stringify([pair.idType, pair.agentCert.vcId, pair.identityVc.vcId, pair.agentCertRevokedAt ?? null])
  return createHash('sha256').update(`revoke_credential\n${basis}`).digest('hex').slice(0, 32)
}

const ID_TYPE_NAMES: Record<PairIdType, string> = { NATIONAL_ID: 'National ID', PASSPORT: 'Passport' }

/** What the owner is shown before agreeing. Only ids and dates: the Identity VC's personal data is never repeated. */
function revokeSummary(pair: IdentityPair): Record<string, unknown> {
  const credentials = [
    {
      credential: 'Verified Agent Cert',
      vcId: pair.agentCert.vcId,
      ...(pair.agentCert.validUntil ? { validUntil: pair.agentCert.validUntil } : {}),
      ...(pair.agentCertRevokedAt ? { alreadyRevokedAt: pair.agentCertRevokedAt } : {}),
    },
    {
      credential: 'Identity VC',
      vcId: pair.identityVc.vcId,
      ...(pair.identityVc.validUntil ? { validUntil: pair.identityVc.validUntil } : {}),
    },
  ]
  const what = pair.agentCertRevokedAt
    ? `The Verified Agent Cert of the ${ID_TYPE_NAMES[pair.idType]} check is already revoked. Its Identity VC will now be revoked too.`
    : `The Verified Agent Cert and the Identity VC of the ${ID_TYPE_NAMES[pair.idType]} check will both be revoked, the Agent Cert first.`
  return {
    idType: pair.idType,
    credentials,
    effect:
      `${what} Revoking cannot be undone. Services that ask for a verified owner will refuse this agent on this ID type ` +
      'until a new verification is done.',
  }
}

function pairChoice(pair: IdentityPair): Record<string, unknown> {
  return {
    idType: pair.idType,
    agentCertVcId: pair.agentCert.vcId,
    identityVcVcId: pair.identityVc.vcId,
    ...(pair.agentCertRevokedAt ? { agentCertAlreadyRevoked: true } : {}),
  }
}

function outcomeMessage(outcome: RevokePairOutcome): string {
  const name = ID_TYPE_NAMES[outcome.idType]
  const stored = outcome.storeError
    ? ` This wallet could not update its own record (${outcome.storeError}), so it may still list these credentials.`
    : ''
  switch (outcome.status) {
    case 'revoked':
      return `The Verified Agent Cert and the Identity VC of the ${name} check are both revoked.${stored}`
    case 'partially_revoked':
      return (
        `The Verified Agent Cert of the ${name} check is revoked, but its Identity VC is NOT: the revoke call for it failed. ` +
        `Tell the owner, and with their agreement call revoke_credential again for this ID type to revoke the Identity VC.${stored}`
      )
    case 'not_revoked':
      return `Nothing was revoked: the revoke call for the Verified Agent Cert failed, so the Identity VC was not sent. Both remain valid.`
    case 'not_held':
      return `This wallet holds no verified credentials for the ${name} check. Nothing was revoked.`
    case 'changed':
      return `The ${name} credentials changed since the owner agreed, so nothing was revoked. Call again without confirmId and show the owner the new summary.`
  }
}

/**
 * The chat tool. Without `confirmId` it only shows what would be revoked and returns the id to confirm with. With the id
 * of the summary the owner agreed to, it revokes. Anything that changed in between asks again with a new summary.
 */
export async function revokeCredentialTool(deps: RevokePairDeps, input: RevokeCredentialInput = {}): Promise<Record<string, unknown>> {
  const held = await deps.pairs.list()
  if (held.length === 0) {
    return { status: 'NOTHING_TO_REVOKE', message: 'This wallet holds no Verified Agent Cert with an Identity VC. Nothing was revoked.' }
  }

  let pair: IdentityPair | undefined
  if (input.idType !== undefined) {
    if (!ID_TYPES.some((t) => t === input.idType)) {
      return { error: `idType must be one of ${ID_TYPES.join(', ')}. Nothing was revoked.` }
    }
    pair = held.find((p) => p.idType === input.idType)
    if (!pair) return { status: 'NOTHING_TO_REVOKE', message: `This wallet holds no verified credentials for that ID type. Nothing was revoked.`, held: held.map(pairChoice) }
  }
  if (input.vcId !== undefined) {
    const byVc = held.find((p) => p.agentCert.vcId === input.vcId || p.identityVc.vcId === input.vcId)
    if (!byVc || (pair && byVc !== pair)) {
      return { error: 'That VC id is not one of the verified credentials this wallet holds (for that ID type). Nothing was revoked.', held: held.map(pairChoice) }
    }
    pair = byVc
  }
  if (!pair) {
    if (held.length > 1) {
      return {
        status: 'CHOOSE_ID_TYPE',
        message: 'This wallet holds verified credentials for more than one ID type. Ask the owner which one to revoke, then call again with its idType.',
        held: held.map(pairChoice),
      }
    }
    pair = held[0]
  }

  const confirmId = revokeConfirmId(pair)
  const summary = revokeSummary(pair)
  if (input.confirmId === undefined) return { status: 'OWNER_CONFIRMATION_REQUIRED', summary, confirmId }
  if (input.confirmId !== confirmId) {
    return { error: 'This summary is out of date. Show the owner the new summary and ask again. Nothing was revoked.', status: 'OWNER_CONFIRMATION_REQUIRED', summary, confirmId }
  }

  // Under the lock, revoke only the very pair the owner agreed to: one replaced or finished in between is not touched.
  const outcome = await revokeIdentityPair(deps, pair.idType, (now) => revokeConfirmId(now) === confirmId)
  const response: Record<string, unknown> = { ...outcome, message: outcomeMessage(outcome) }
  const cert = outcome.results.find((r) => r.credential === 'Verified Agent Cert')
  if (deps.cascade && cert && (cert.result === 'revoked' || cert.result === 'revoked_earlier')) {
    try {
      response.policyVcs = await deps.cascade.afterCredentialRevoked({ vcId: cert.vcId, kind: 'agent_cert' })
    } catch (err) {
      response.policyVcError = `The credentials above are revoked, but the PolicyVCs this cert backed were not updated: ${errorText(err)}. The daily check will try again.`
    }
  }
  return response
}
