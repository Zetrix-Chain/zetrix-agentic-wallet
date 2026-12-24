import { describe, expect, it } from 'vitest'
import { revokeFieldsFor } from '../orchestrator/replacement-fields'

describe('revokeFieldsFor (SSIVC 1.5 replacement fields, not sent yet)', () => {
  it('names both VC ids of the chosen pair, cert first, with the reason Replaced', () => {
    const pair = { agentCert: { vcId: 'did:zid:cert-1' }, identityVc: { vcId: 'did:zid:identity-1' } }
    expect(revokeFieldsFor(pair)).toEqual({ revoke_id: ['did:zid:cert-1', 'did:zid:identity-1'], revoke_reason: 'Replaced' })
  })
})
