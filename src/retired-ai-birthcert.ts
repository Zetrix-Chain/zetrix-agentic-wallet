/**
 * An old AI Birthcert the wallet still holds, or is passed: it is no longer accepted, and the answer must say so and point to a new
 * Verified Agent Cert, rather than read as "none held". The code is the one issuance and create_verification_qr already use.
 */
import { AI_BIRTHCERT_RETIRED, isLegacyAiBirthcert, type AgentCertKind } from './agent-cert-templates.js'
import type { VcCacheStore } from './clients/vc-cache.js'

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Which old AI Birthcert `vc` is, read from its claim root, or undefined when it is not one. */
export function legacyAiBirthcertKind(vc: unknown): AgentCertKind | undefined {
  if (!isLegacyAiBirthcert(vc)) return undefined
  const subject = (vc as { credentialSubject: Record<string, unknown> }).credentialSubject
  return isRecord(subject) && Object.prototype.hasOwnProperty.call(subject, 'verifiedAiBirthcert') ? 'verified' : 'basic'
}

export interface HeldAiBirthcert {
  kind: AgentCertKind
  vcId?: string
}

/**
 * The first old AI Birthcert of `kind` the wallet has saved, expired or not. Undefined when there is none, no cache, or the cache
 * cannot be listed: this only improves a refusal's wording, so it never fails the call itself.
 */
export async function findHeldAiBirthcert(cache: VcCacheStore | undefined, kind: AgentCertKind): Promise<HeldAiBirthcert | undefined> {
  if (!cache) return undefined
  let entries
  try {
    entries = await cache.list()
  } catch {
    return undefined
  }
  const found = entries.find((e) => legacyAiBirthcertKind(e.vc) === kind)
  return found ? { kind, ...(found.vcId ? { vcId: found.vcId } : {}) } : undefined
}

/** prove_identity's refusal for an old Verified AI Birthcert, passed as `vc` or the only Verified one held. Code first. */
export function aiBirthcertRetiredProveMessage(source: 'passed' | 'held'): string {
  const what = source === 'passed' ? 'The credential passed' : 'The only Verified credential this wallet holds'
  return (
    `${what} is an old AI Birthcert, which is no longer accepted, so nothing was presented. ` +
    'Tell the owner, and get a new Verified Agent Cert with request_agent_cert_verification (a first issuance, not a renewal of the old one); then retry.'
  )
}

/** credential_preflight's note on an old AI Birthcert of the kind asked about. Code first. */
export function aiBirthcertRetiredPreflightMessage(held: HeldAiBirthcert): string {
  const label = held.kind === 'verified' ? 'Verified' : 'Basic'
  const instead =
    held.kind === 'verified'
      ? 'A new Verified Agent Cert (request_agent_cert_verification) is a first issuance, not a replacement of it.'
      : 'A new Basic Agent Cert (subscribe_and_issue) is a first issuance, not a replacement of it.'
  return (
    `${AI_BIRTHCERT_RETIRED}: This wallet holds an old ${label} AI Birthcert${held.vcId ? ` (${held.vcId})` : ''}, which is no longer accepted, ` +
    `so it does not count as held. ${instead} Tell the owner.`
  )
}
