/**
 * The owner notice after a Verified Agent Cert replacement (PRD v1.5.4 AC40): which service permissions (PolicyVCs) carried
 * over to the new cert.
 *
 * A PolicyVC is tied to the wallet, not to one cert, so every PolicyVC still held after the new cert arrives carries over.
 * The cascade's `cert_arrived` run re-dates each one to the new cert's end date; one whose re-date failed or waits for a
 * retry is carried over all the same, with its old end date, and the notice says that date is still to be updated.
 *
 * The notice names the service and the end date only, never the PolicyVC's terms.
 */

import type { PolicyVcRecord } from './clients/policy-vc-store.js'
import type { CascadeResult } from './orchestrator/policy-vc-cascade.js'

export interface CarriedOverPolicyVc {
  serviceDid: string
  templateDid: string
  vcId: string
  validUntil: string
  /** The re-date to the new cert's end date did not finish yet: the PolicyVC keeps this end date until a retry succeeds. */
  endDatePending?: true
}

export interface PolicyVcCarryOver {
  policyVcs: CarriedOverPolicyVc[]
  /** For the agent to pass on to the owner. */
  message: string
}

/**
 * The notice from the PolicyVC records read after the `cert_arrived` run and that run's result (undefined: none seen).
 * Undefined when no PolicyVC is held, or when the run revoked them (no valid cert, which a replacement should never leave).
 */
export function policyVcCarryOver(records: readonly PolicyVcRecord[], cascade: CascadeResult | undefined): PolicyVcCarryOver | undefined {
  if (cascade?.action === 'revoke_all') return undefined
  const policyVcs: CarriedOverPolicyVc[] = []
  for (const r of records) {
    if (!r.held) continue
    const pending =
      cascade === undefined ||
      cascade.action === 'deferred' ||
      (cascade.action === 'redate' &&
        cascade.services.some(
          (s) => s.templateDid === r.templateDid && s.serviceDid === r.serviceDid && (s.status === 'retry' || s.status === 'failed'),
        ))
    policyVcs.push({
      serviceDid: r.serviceDid,
      templateDid: r.templateDid,
      vcId: r.held.vcId,
      validUntil: r.held.validUntil,
      ...(pending ? { endDatePending: true as const } : {}),
    })
  }
  if (policyVcs.length === 0) return undefined

  const listed = policyVcs.map((p) => `${p.serviceDid} (until ${p.validUntil.slice(0, 10)})`).join(', ')
  const pending = policyVcs.filter((p) => p.endDatePending).map((p) => p.serviceDid)
  const pendingNote =
    pending.length === 0
      ? ''
      : ` The end date of ${pending.join(', ')} is still to be moved to the new cert's; the wallet retries on its own, and the permission stays valid until its current end date.`
  return {
    policyVcs,
    message: `Tell the owner: these service permissions (PolicyVCs) carried over to the new Verified Agent Cert: ${listed}.${pendingNote}`,
  }
}
