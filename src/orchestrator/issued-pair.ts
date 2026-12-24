/**
 * Saves the Verified Agent Cert and the Identity VC issued with it as one pair (IdentityPairStore), at issuance.
 *
 * Both credentials come in the same MBI download as the cert. The Identity VC is the one SSIVC names when it names one
 * (`identityVcId`, from SSIVC 1.5); until then it is the one in the download that carries the cert's `id` claim and an ID type.
 * Nothing here ever fails the cert: it is already paid for and cached, so a pair that cannot be saved is reported, not thrown.
 */

import { claimRootOf } from '../claim-root.js'
import { IdentityPairStoreError, idTypeOf, type IdentityPairStore } from '../clients/identity-pair-store.js'
import { extractValidUntil } from '../clients/vc-cache.js'

type Json = Record<string, unknown>
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

const TEMPLATE_KEY = /[?&]key=template__([^&#]+)/

/** A VC's template id. The issuer writes it only into one `@context` entry (`...&key=template__<templateId>`). */
export function templateIdOf(vc: unknown): string | undefined {
  const context = isRecord(vc) ? vc['@context'] : undefined
  const entries = Array.isArray(context) ? context : [context]
  const ids = new Set(entries.flatMap((e) => (typeof e === 'string' ? [TEMPLATE_KEY.exec(e)?.[1]] : [])).filter((id): id is string => !!id))
  if (ids.size !== 1) return undefined
  try {
    return decodeURIComponent([...ids][0])
  } catch {
    // A malformed escape names no template we can trust.
    return undefined
  }
}

export interface IssuedCert {
  templateId: string
  vcId: string
  vc: unknown
  validUntil: string
}

/** The Identity VC to pair with the cert: the named one, or the one that carries the cert's `id`. A string says why there is none. */
function identityVcFor(entries: readonly { vc: unknown }[], cert: IssuedCert, identityVcId?: string): Json | string | undefined {
  const vcs = entries.map((e) => e.vc).filter(isRecord)
  if (identityVcId) return vcs.find((vc) => vc.id === identityVcId) ?? `SSIVC named an Identity VC (${identityVcId}) that the download does not hold`
  const pairId = claimRootOf(cert.vc)?.claims.id
  if (typeof pairId !== 'string') return undefined
  const found = vcs.filter((vc) => {
    if (vc.id === cert.vcId) return false
    const claims = claimRootOf(vc)?.claims
    return claims?.id === pairId && typeof claims.ownerIdType === 'string' && idTypeOf(claims.ownerIdType) !== undefined
  })
  if (found.length > 1) return 'the download holds more than one Identity VC for this cert'
  return found[0]
}

const notSaved = (why: string) =>
  `The Identity VC issued with this cert was not saved (${why}), so a service that asks for it will not get it. The cert itself is saved.`

/**
 * Saves the pair when the download holds its Identity VC. Returns why it was not saved, or undefined. Never throws: the cert
 * is already cached when this runs, and a throw here would fail its check.
 */
export async function saveIssuedPair(
  store: IdentityPairStore | undefined,
  cert: IssuedCert,
  entries: readonly { vc: unknown }[],
  identityVcId?: string,
): Promise<string | undefined> {
  if (!store) return undefined
  try {
    return await savePair(store, cert, entries, identityVcId)
  } catch (err) {
    // The store's own messages repeat no personal data; anything else is named by its code only.
    if (err instanceof IdentityPairStoreError) return notSaved(err.message)
    return notSaved(`it could not be written: ${(err as NodeJS.ErrnoException)?.code ?? 'unexpected error'}`)
  }
}

async function savePair(store: IdentityPairStore, cert: IssuedCert, entries: readonly { vc: unknown }[], identityVcId?: string): Promise<string | undefined> {
  const identity = identityVcFor(entries, cert, identityVcId)
  if (identity === undefined) return undefined
  if (typeof identity === 'string') return notSaved(identity)

  const claims = claimRootOf(identity)?.claims
  const idType = typeof claims?.ownerIdType === 'string' ? idTypeOf(claims.ownerIdType) : undefined
  if (!idType) return notSaved('the Identity VC names no known ID type')
  const templateId = templateIdOf(identity)
  if (!templateId) return notSaved('the Identity VC names no template')
  const validUntil = extractValidUntil(identity)
  if (!validUntil) return notSaved('the Identity VC has no expiry')
  if (typeof identity.id !== 'string') return notSaved('the Identity VC has no id')

  await store.put({
    idType,
    pairId: claims!.id as string,
    agentCert: { templateId: cert.templateId, vcId: cert.vcId, vc: cert.vc, validUntil: cert.validUntil },
    identityVc: { templateId, vcId: identity.id, vc: identity, validUntil },
    issuedAt: new Date().toISOString(),
  })
  return undefined
}
