/**
 * Where a held credential keeps its claims: the one object under `credentialSubject`.
 *
 * The issuer makes that object's name from the template's name, so it can hold brackets and dots (`(azw)NationalIdVc1.0.0`). It is
 * one opaque key: never split, and never compared with a list of known names.
 */
export interface HeldClaims {
  root: string
  claims: Record<string, unknown>
  subject: Record<string, unknown>
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Undefined when there is no such object, or more than one to choose from. */
export function claimRootOf(vc: unknown): HeldClaims | undefined {
  const subject = isRecord(vc) && isRecord(vc.credentialSubject) ? vc.credentialSubject : undefined
  if (!subject) return undefined
  const roots = Object.entries(subject).filter(([key, value]) => key !== 'id' && key !== 'ownerDid' && isRecord(value))
  return roots.length === 1 ? { root: roots[0][0], claims: roots[0][1] as Record<string, unknown>, subject } : undefined
}
