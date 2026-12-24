/**
 * How a session request will name the credentials it replaces once SSIVC 1.5 takes them (PRD v1.5.4 2.9).
 *
 * Today a replacement is sent as `replacing: true` (optionalRequestFields in verify-agent-cert.ts). From SSIVC 1.5 it is
 * sent as these two fields instead, naming both VC ids of the pair the owner chose, and SSIVC revokes them. Switching over
 * means: send these in place of `replacing` in optionalRequestFields and buildQuoteBody, and keep them in the session store
 * so a replayed request still matches what was paid for. Not sent yet: SSIVC 1.4 does not know them.
 */

import type { IdentityPair } from '../clients/identity-pair-store.js'

export interface RevokeFields {
  /** Both VC ids of the replaced pair: the cert, then its Identity VC. The wire shape is SSIVC's to confirm. */
  revoke_id: [string, string]
  revoke_reason: 'Replaced'
}

export function revokeFieldsFor(pair: { agentCert: Pick<IdentityPair['agentCert'], 'vcId'>; identityVc: Pick<IdentityPair['identityVc'], 'vcId'> }): RevokeFields {
  return { revoke_id: [pair.agentCert.vcId, pair.identityVc.vcId], revoke_reason: 'Replaced' }
}
