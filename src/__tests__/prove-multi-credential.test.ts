/**
 * prove_identity presents every credential a verifier's DCQL query requires in one VP. One credential behaves exactly as
 * before; two or more go to the wallet as credentials[] with a reveal list each, and the owner is asked once.
 */
import { describe, expect, it, vi } from 'vitest'
import { createTools } from '../mcp-tools.js'
import { consentIdFor } from '../orchestrator/disclosure-consent.js'

const AVG = 'https://avg.test'
const VERIFIED_TPL = 'tpl-verified'
const BASIC_TPL = 'tpl-basic'
const SECOND_TPL = 'tpl-second'
const config = { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network: 'zetrix:testnet', oid4vpBaseUrl: AVG, agentCertVerifiedTemplateId: VERIFIED_TPL }
const verifiedVc = {
  id: 'did:zid:vc-1',
  validUntil: '2099-01-01T00:00:00Z',
  credentialSubject: { id: 'did:zid:h', '(azw)VerifiedAgentCert': { agentName: 'Bot', ownerDid: 'did:zid:owner', ownerVerified: 'true' } },
}
const secondVc = {
  id: 'did:zid:vc-2',
  validUntil: '2099-01-01T00:00:00Z',
  credentialSubject: { id: 'did:zid:h', '(azw)VerifiedAgentCert': { ownerDid: 'did:zid:owner-2' }, policy: { limit: '10' } },
}
const header = Buffer.from(
  JSON.stringify({ request_id: 'req-1', request_uri: `${AVG}/v1/presentation/req-1`, verification_data: { requestUri: `${AVG}/v1/presentation/req-1`, nonce: 'n1' }, nonce: 'n1' }),
  'utf8',
).toString('base64url')
const entryOf = (id: string, ...paths: string[][]) => ({ id, format: 'ldp_vc', claims: paths.map((path) => ({ path })) })
const cached = (templateId: string, vc: unknown) => ({ templateId, vc, issuedAt: '2026-01-01T00:00:00Z', validUntil: '2099-01-01T00:00:00Z' })

function setup(
  credentialQuery: unknown,
  opts: { held?: Record<string, unknown>; presentableTemplateIds?: string[]; credentialStatus?: (vc: unknown) => Promise<{ state: string }> } = {},
) {
  const held = opts.held ?? { [VERIFIED_TPL]: verifiedVc }
  const wallet = { respondToChallenge: vi.fn().mockResolvedValue({ headerValue: 'HDR', verified: true, presentationId: 'req-1' }) }
  const deps = {
    config,
    cache: { get: vi.fn(async (id: string) => (id in held ? cached(id, held[id]) : null)), set: vi.fn(), list: vi.fn(async () => []) },
    makeWallet: vi.fn().mockReturnValue(wallet),
    avgPresentation: { preview: vi.fn().mockResolvedValue({ credentialQuery, serviceName: 'Acme Shop', state: 'st-1' }), abort: vi.fn().mockResolvedValue(true) },
    ...(opts.presentableTemplateIds ? { presentableTemplateIds: opts.presentableTemplateIds } : {}),
    ...(opts.credentialStatus ? { credentialStatus: opts.credentialStatus } : {}),
  }
  return { deps, wallet, tools: createTools(deps as never) }
}

const twoCredentialQuery = {
  credentials: [entryOf(VERIFIED_TPL, ['(azw)VerifiedAgentCert', 'agentName'], ['(azw)VerifiedAgentCert', 'ownerDid']), entryOf(SECOND_TPL, ['(azw)VerifiedAgentCert', 'ownerDid'], ['policy', 'limit'])],
}
const bothHeld = { held: { [VERIFIED_TPL]: verifiedVc, [SECOND_TPL]: secondVc }, presentableTemplateIds: [VERIFIED_TPL, SECOND_TPL] }

describe('prove_identity: several credentials', () => {
  it('basic-or-verified query with verified held presents as before', async () => {
    const query = {
      credentials: [entryOf(BASIC_TPL, ['(azw)VerifiedAgentCert', 'agentName']), entryOf(VERIFIED_TPL, ['(azw)VerifiedAgentCert', 'agentName'], ['(azw)VerifiedAgentCert', 'ownerDid'])],
      credential_sets: [{ options: [[VERIFIED_TPL], [BASIC_TPL]] }],
    }
    const { tools, deps } = setup(query)
    const consentId = consentIdFor('req-1', 'Acme Shop', ['(azw)VerifiedAgentCert.ownerDid'])
    await tools.prove_identity({ proofRequest: header, ownerConsent: { consentId, approved: true } })
    const call = deps.makeWallet.mock.calls[0][0]
    expect(Object.keys(call).sort()).toEqual(['issuerKeys', 'revealAttribute', 'vc'])
    expect(call.vc).toBe(verifiedVc)
    expect(call.revealAttribute).toEqual(expect.arrayContaining(['(azw)VerifiedAgentCert.agentName', '(azw)VerifiedAgentCert.ownerDid']))
  })

  it('either-A-or-B query reveals only the chosen credential\'s claims, never the other alternative\'s', async () => {
    const query = {
      credentials: [entryOf(BASIC_TPL, ['(azw)VerifiedAgentCert', 'ownerDid']), entryOf(VERIFIED_TPL, ['(azw)VerifiedAgentCert', 'agentName'])],
      credential_sets: [{ options: [[BASIC_TPL], [VERIFIED_TPL]] }],
    }
    const { tools, deps } = setup(query)
    const out = await tools.prove_identity({ proofRequest: header })
    // ownerDid belongs to the Basic alternative, which is not presented: nothing personal, so no consent is asked.
    expect(out).not.toHaveProperty('status', 'OWNER_CONSENT_REQUIRED')
    expect(deps.makeWallet.mock.calls[0][0].revealAttribute).toEqual(['(azw)VerifiedAgentCert.agentName'])
  })

  it('either-A-or-B query with verifier-chosen ids: the alternative whose claims the presented credential holds', async () => {
    const query = {
      credentials: [entryOf('q-a', ['policy', 'limit']), entryOf('q-b', ['(azw)VerifiedAgentCert', 'agentName'])],
      credential_sets: [{ options: [['q-a'], ['q-b']] }],
    }
    const { tools, deps } = setup(query)
    await tools.prove_identity({ proofRequest: header })
    expect(deps.makeWallet.mock.calls[0][0].revealAttribute).toEqual(['(azw)VerifiedAgentCert.agentName'])
  })

  it('two required credentials both held → makeWallet gets credentials[] with per-entry reveal lists', async () => {
    const { tools, deps } = setup(twoCredentialQuery, bothHeld)
    const asked = (await tools.prove_identity({ proofRequest: header })) as { consentId: string }
    await tools.prove_identity({ proofRequest: header, ownerConsent: { consentId: asked.consentId, approved: true } })
    const call = deps.makeWallet.mock.calls[0][0]
    expect(call.vc).toBe(verifiedVc)
    expect(call.revealAttribute).toBeUndefined()
    expect(call.credentials).toEqual([
      { queryId: VERIFIED_TPL, vc: verifiedVc, revealAttribute: ['(azw)VerifiedAgentCert.agentName', '(azw)VerifiedAgentCert.ownerDid'] },
      { queryId: SECOND_TPL, vc: secondVc, revealAttribute: ['(azw)VerifiedAgentCert.ownerDid', 'policy.limit'] },
    ])
  })

  it('presentableTemplateIds that omit the Verified template still present the Verified credential beside the others', async () => {
    const { tools, deps } = setup(twoCredentialQuery, { ...bothHeld, presentableTemplateIds: [SECOND_TPL] })
    const asked = (await tools.prove_identity({ proofRequest: header })) as { consentId: string }
    await tools.prove_identity({ proofRequest: header, ownerConsent: { consentId: asked.consentId, approved: true } })
    expect(deps.makeWallet.mock.calls[0][0].credentials.map((c: { queryId: string }) => c.queryId)).toEqual([VERIFIED_TPL, SECOND_TPL])
  })

  it('one of two revoked → CREDENTIAL_REVOKED, makeWallet not called', async () => {
    const { tools, deps } = setup(twoCredentialQuery, { ...bothHeld, credentialStatus: async (vc) => ({ state: vc === secondVc ? 'revoked' : 'active' }) })
    await expect(tools.prove_identity({ proofRequest: header })).rejects.toMatchObject({ code: 'CREDENTIAL_REVOKED', message: expect.stringContaining(SECOND_TPL) })
    expect(deps.makeWallet).not.toHaveBeenCalled()
  })

  it('revealAttribute with two credentials → error, nothing built', async () => {
    const { tools, deps } = setup(twoCredentialQuery, bothHeld)
    await expect(tools.prove_identity({ proofRequest: header, revealAttribute: ['(azw)VerifiedAgentCert.agentName'] })).rejects.toMatchObject({
      code: 'INVALID_PROOF_REQUEST',
      message: expect.stringMatching(/revealAttribute names the claims of one credential; this request asks for 2/),
    })
    expect(deps.makeWallet).not.toHaveBeenCalled()
  })

  it('same claim in two credentials appears twice, qualified, in personalClaims', async () => {
    const { tools } = setup(twoCredentialQuery, bothHeld)
    const out = (await tools.prove_identity({ proofRequest: header })) as { personalClaims: string[]; consentId: string }
    expect(out.personalClaims).toEqual([
      `${VERIFIED_TPL}: (azw)VerifiedAgentCert.ownerDid`,
      `${SECOND_TPL}: (azw)VerifiedAgentCert.ownerDid`,
      `${SECOND_TPL}: policy.limit`,
    ])
    expect(out.consentId).toBe(consentIdFor('req-1', 'Acme Shop', out.personalClaims))
  })
})
