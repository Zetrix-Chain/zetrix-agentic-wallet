import { AGENT_CERT_TEMPLATES, claimsUnder, isLegacyAiBirthcert } from '../agent-cert-templates.js'
import { extractValidUntil, isVcValid, type VcCacheStore } from '../clients/vc-cache.js'
import { ProveRefusal } from './prove-refusal.js'
import { requiredEntries, type DcqlEntry } from './dcql-select.js'
import { aiBirthcertRetiredProveMessage, findHeldAiBirthcert, legacyAiBirthcertKind } from '../retired-ai-birthcert.js'

/** Not held: unless the only Verified one held is an old AI Birthcert, which is no longer accepted and is named as such. */
async function notHeldRefusal(cache: VcCacheStore, message: string): Promise<ProveRefusal> {
  if (await findHeldAiBirthcert(cache, 'verified')) return new ProveRefusal('AI_BIRTHCERT_RETIRED', aiBirthcertRetiredProveMessage('held'))
  return new ProveRefusal('CREDENTIAL_NOT_HELD', message)
}

/**
 * True when the VC is a Verified credential: the owner's identity was verified at issuance (`ownerVerified` is exactly
 * "true"). This is the test the verification gateway applies, and the only level it accepts, so a Basic one is never
 * presented.
 */
export function isVerifiedAgentCert(vc: unknown): boolean {
  return AGENT_CERT_TEMPLATES.some((t) => t.kind === 'verified' && claimsUnder(t, vc)?.ownerVerified === 'true')
}

const NOT_HELD =
  'This wallet holds no Verified Agent Cert, which is the only credential the verifier accepts. ' +
  'Get one first with subscribe_and_issue (the Verified Agent Cert), then retry.'
const EXPIRED =
  'The held Verified Agent Cert has expired, so it cannot be presented. ' +
  'Renew it with subscribe_and_issue (the Verified Agent Cert), then retry.'
// For an entry that is not the Verified template (several-credential queries) the template is named instead.
const notHeldFor = (templateId: string) => `This wallet holds no credential for template ${templateId}, which the verifier requires. Get it first, then retry.`
const expiredFor = (templateId: string) => `The held credential for template ${templateId} has expired, so it cannot be presented. Renew it, then retry.`

/**
 * The credential `prove_identity` presents. Only the Verified Agent Cert qualifies: from the cache by its template id,
 * or an explicit VC the caller passed in. Anything else is refused with a coded reason rather than falling back.
 */
export async function selectPresentableCredential(opts: {
  cache: VcCacheStore
  verifiedTemplateId: string
  explicitVc?: unknown
  /** Set when `verifiedTemplateId` is a template other than the Verified one, so refusals name it instead. */
  generic?: boolean
  now?: Date
}): Promise<{ vc: unknown; source: 'cache' | 'explicit' }> {
  const now = opts.now ?? new Date()
  const NOT_HELD_MSG = opts.generic ? notHeldFor(opts.verifiedTemplateId) : NOT_HELD
  const EXPIRED_MSG = opts.generic ? expiredFor(opts.verifiedTemplateId) : EXPIRED

  if (opts.explicitVc !== undefined) {
    if (legacyAiBirthcertKind(opts.explicitVc) !== undefined) throw new ProveRefusal('AI_BIRTHCERT_RETIRED', aiBirthcertRetiredProveMessage('passed'))
    if (!isVerifiedAgentCert(opts.explicitVc)) throw new ProveRefusal('CREDENTIAL_NOT_HELD', NOT_HELD_MSG)
    // An unparseable expiry fails closed, the same as a cached one.
    if (!isVcValid({ validUntil: extractValidUntil(opts.explicitVc) }, now)) throw new ProveRefusal('CREDENTIAL_EXPIRED', EXPIRED_MSG)
    return { vc: opts.explicitVc, source: 'explicit' }
  }

  const entry = await opts.cache.get(opts.verifiedTemplateId)
  // An old AI Birthcert stored under this template (one collected before the template changed) is no longer accepted.
  if (entry && isLegacyAiBirthcert(entry.vc)) throw new ProveRefusal('AI_BIRTHCERT_RETIRED', aiBirthcertRetiredProveMessage('held'))
  if (entry && isVcValid(entry, now)) return { vc: entry.vc, source: 'cache' }
  if (entry) throw new ProveRefusal('CREDENTIAL_EXPIRED', EXPIRED_MSG)
  if (opts.generic) throw new ProveRefusal('CREDENTIAL_NOT_HELD', NOT_HELD_MSG)
  throw await notHeldRefusal(opts.cache, NOT_HELD_MSG)
}

/**
 * The credentials `prove_identity` presents for a verifier's DCQL query: one per required entry, each picked by
 * `selectPresentableCredential` so expiry (and the Verified check on the explicit VC) apply to every one. A query with
 * no `credentials` array falls back to the single-credential path with no `queryId`. If any required entry cannot be
 * answered the whole call is refused with CREDENTIAL_NOT_HELD naming the template ids; there is never a partial result.
 */
export async function selectPresentableCredentials(opts: {
  cache: VcCacheStore
  verifiedTemplateId: string
  presentableTemplateIds: readonly string[]
  credentialQuery: unknown
  explicitVc?: unknown
  now?: Date
}): Promise<Array<{ queryId?: string; entry?: DcqlEntry; vc: unknown }>> {
  const { cache, verifiedTemplateId, presentableTemplateIds, credentialQuery, explicitVc, now } = opts

  // canAnswer is synchronous, so learn what the cache holds up front.
  const held = new Set<string>()
  for (const id of presentableTemplateIds) {
    const entry = await cache.get(id)
    // An old AI Birthcert answers nothing: it is no longer accepted.
    if (entry && !isLegacyAiBirthcert(entry.vc)) held.add(id)
  }
  if (explicitVc !== undefined) held.add(verifiedTemplateId)

  const canAnswer = (e: DcqlEntry) => presentableTemplateIds.includes(e.id) && held.has(e.id)
  const notHeld = async (ids: string[]) => {
    const message = `This wallet holds no credential the verifier requires${ids.length > 0 ? ` (${ids.join(', ')})` : ''}. Get it first, then retry.`
    // The Verified one missing may be because only an old AI Birthcert is held: say so.
    return ids.includes(verifiedTemplateId) ? notHeldRefusal(cache, message) : new ProveRefusal('CREDENTIAL_NOT_HELD', message)
  }

  const picked = requiredEntries(credentialQuery, canAnswer)
  if ('missing' in picked) throw await notHeld(picked.missing)
  // Without credential_sets every entry is required and requiredEntries does not filter, so check them here.
  const unanswerable = picked.entries.filter((e) => !canAnswer(e)).map((e) => e.id)
  if (unanswerable.length > 0) throw await notHeld(unanswerable)
  if (picked.entries.length === 0) {
    const { vc } = await selectPresentableCredential({ cache, verifiedTemplateId, explicitVc, now })
    return [{ vc }]
  }

  const out: Array<{ queryId?: string; entry?: DcqlEntry; vc: unknown }> = []
  for (const entry of picked.entries) {
    const { vc } = await selectPresentableCredential({
      cache,
      verifiedTemplateId: entry.id,
      explicitVc: entry.id === verifiedTemplateId ? explicitVc : undefined,
      generic: entry.id !== verifiedTemplateId,
      now,
    })
    out.push({ queryId: entry.id, entry, vc })
  }
  return out
}
