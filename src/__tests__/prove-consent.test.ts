/**
 * prove_identity asks the owner before sharing personal claims. The default claims go without asking; anything else
 * returns a question naming the service, with no proof built, until the owner's answer comes back bound to the same request.
 */
import { describe, expect, it, vi } from 'vitest'
import { createTools } from '../mcp-tools.js'
import { consentIdFor } from '../orchestrator/disclosure-consent.js'
import { ProveRefusal } from '../orchestrator/prove-refusal.js'
import { fakeRegistry } from './helpers/fake-registry.js'

const AVG = 'https://avg.test'
const SERVICE_DID = 'did:zid:acme'
const VERIFIED_TPL = 'tpl-verified'
const config = { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network: 'zetrix:testnet', verifierPin: AVG, aiBirthcertVerifiedTemplateId: VERIFIED_TPL }
const vc = {
  id: 'did:zid:vc-1',
  validUntil: '2099-01-01T00:00:00Z',
  credentialSubject: {
    id: 'did:zid:h',
    verifiedAgentCert: { agentName: 'Bot', ownerName: 'Ali', ownerVerified: 'true', evidenceProvider: 'MyDigital ID', evidenceAssuranceLevel: 'high' },
  },
}
const header = Buffer.from(
  JSON.stringify({ request_id: 'req-1', request_uri: `${AVG}/v1/presentation/req-1`, verification_data: { requestUri: `${AVG}/v1/presentation/req-1`, nonce: 'n1' }, nonce: 'n1' }),
  'utf8',
).toString('base64url')
const query = (...claims: string[]) => ({ credentials: [{ id: VERIFIED_TPL, format: 'ldp_vc', claims: claims.map((c) => ({ path: ['verifiedAgentCert', c] })) }] })
const PERSONAL = ['verifiedAgentCert.ownerName', 'verifiedAgentCert.evidenceAssuranceLevel']

function setup(claims: string[], preview: Partial<{ serviceName: string; state: string }> = { serviceName: 'Acme Shop', state: 'st-1' }) {
  const wallet = { respondToChallenge: vi.fn().mockResolvedValue({ headerValue: 'HDR', verified: true, presentationId: 'req-1' }) }
  const avgPresentation = {
    preview: vi.fn().mockResolvedValue({ credentialQuery: query(...claims), serviceDid: SERVICE_DID, ...preview }),
    abort: vi.fn().mockResolvedValue(true),
  }
  const deps = {
    config,
    cache: { get: vi.fn(async () => ({ templateId: VERIFIED_TPL, vc, issuedAt: '2026-01-01T00:00:00Z', validUntil: '2099-01-01T00:00:00Z' })), set: vi.fn(), list: vi.fn(async () => []) },
    makeWallet: vi.fn().mockReturnValue(wallet),
    avgPresentationFor: vi.fn(() => avgPresentation),
    // The service's registry card names this AVG; the consent question takes the service name from it.
    registry: fakeRegistry({ [SERVICE_DID]: { name: preview.serviceName ?? 'Acme Shop', avgUrl: AVG } }).dep(),
  }
  return { deps, wallet, avgPresentation, tools: createTools(deps as never) }
}
const codeOf = async (p: Promise<unknown>) => p.then(() => undefined, (err: { code?: string }) => err.code)

describe('prove_identity: owner consent', () => {
  it('shares the default claims without asking', async () => {
    const { tools, wallet, avgPresentation } = setup(['agentName', 'ownerVerified', 'evidenceProvider'])
    expect(await tools.prove_identity({ proofRequest: header })).toEqual({ proofResponseHeader: 'HDR', verified: true, presentationId: 'req-1' })
    expect(avgPresentation.preview).toHaveBeenCalledWith('req-1')
    expect(wallet.respondToChallenge).toHaveBeenCalled()
  })

  it('asks first when a personal claim is requested: names the service, builds no proof', async () => {
    const { tools, deps, wallet } = setup(['agentName', 'ownerVerified', 'ownerName', 'evidenceAssuranceLevel'])
    const out = (await tools.prove_identity({ proofRequest: header })) as Record<string, unknown>
    expect(out).toMatchObject({
      status: 'OWNER_CONSENT_REQUIRED',
      service: 'Acme Shop',
      consentId: consentIdFor('req-1', 'Acme Shop', PERSONAL),
      personalClaims: PERSONAL,
      sharedWithoutAsking: ['verifiedAgentCert.agentName', 'verifiedAgentCert.ownerVerified'],
    })
    expect(out.question).toMatch(/^"Acme Shop" asks to see your name and the assurance level/)
    expect(out.next).toMatch(/ownerConsent/)
    expect(deps.makeWallet).not.toHaveBeenCalled()
    expect(wallet.respondToChallenge).not.toHaveBeenCalled()
  })

  it('presents after the owner says yes to the same request', async () => {
    const { tools, wallet } = setup(['agentName', 'ownerVerified', 'ownerName', 'evidenceAssuranceLevel'])
    const consentId = consentIdFor('req-1', 'Acme Shop', PERSONAL)
    const out = await tools.prove_identity({ proofRequest: header, ownerConsent: { consentId, approved: true } })
    expect(out).toMatchObject({ proofResponseHeader: 'HDR' })
    expect(wallet.respondToChallenge).toHaveBeenCalledTimes(1)
  })

  it('asks again when the yes was given for something else (another request or fewer claims)', async () => {
    const { tools, wallet } = setup(['ownerName', 'evidenceAssuranceLevel'])
    const stale = consentIdFor('req-1', 'Acme Shop', ['verifiedAgentCert.ownerName'])
    const out = (await tools.prove_identity({ proofRequest: header, ownerConsent: { consentId: stale, approved: true } })) as Record<string, unknown>
    expect(out.status).toBe('OWNER_CONSENT_REQUIRED')
    expect(wallet.respondToChallenge).not.toHaveBeenCalled()
  })

  it('DISCLOSURE_DECLINED on a no: no proof, and the request is cancelled at the gateway', async () => {
    const { tools, deps, avgPresentation } = setup(['agentName', 'ownerName'])
    const consentId = consentIdFor('req-1', 'Acme Shop', ['verifiedAgentCert.ownerName'])
    const p = tools.prove_identity({ proofRequest: header, ownerConsent: { consentId, approved: false } })
    await expect(p).rejects.toMatchObject({ code: 'DISCLOSURE_DECLINED', message: expect.stringMatching(/Acme Shop.*cancelled/s) })
    expect(avgPresentation.abort).toHaveBeenCalledWith('req-1', 'st-1')
    expect(deps.makeWallet).not.toHaveBeenCalled()
  })

  it('a no is a no even without a matching consent id, and says so when the cancel failed', async () => {
    const { tools, avgPresentation, deps } = setup(['ownerName'])
    avgPresentation.abort.mockResolvedValue(false)
    const p = tools.prove_identity({ proofRequest: header, ownerConsent: { consentId: 'whatever', approved: false } })
    await expect(p).rejects.toMatchObject({ code: 'DISCLOSURE_DECLINED', message: expect.stringMatching(/expire/) })
    expect(deps.makeWallet).not.toHaveBeenCalled()
  })

  it('a caller\'s own revealAttribute is what is checked, so it cannot slip a personal claim past the question', async () => {
    const { tools, wallet } = setup(['agentName'])
    const out = (await tools.prove_identity({ proofRequest: header, revealAttribute: ['verifiedAgentCert.ownerName'] })) as Record<string, unknown>
    expect(out.status).toBe('OWNER_CONSENT_REQUIRED')
    expect(wallet.respondToChallenge).not.toHaveBeenCalled()
  })

  it('names the service as its registry card does, even when the gateway sends no name', async () => {
    const { tools } = setup(['ownerName'], { state: 'st-1' })
    const out = (await tools.prove_identity({ proofRequest: header })) as Record<string, unknown>
    expect(out.service).toBe('Acme Shop')
  })

  it('PROOF_REQUEST_EXPIRED from the gateway read stops before any proof', async () => {
    const { tools, avgPresentation, deps } = setup(['agentName'])
    avgPresentation.preview.mockRejectedValue(new ProveRefusal('PROOF_REQUEST_EXPIRED', 'expired'))
    expect(await codeOf(tools.prove_identity({ proofRequest: header }))).toBe('PROOF_REQUEST_EXPIRED')
    expect(deps.makeWallet).not.toHaveBeenCalled()
  })

  it('PROOF_REQUEST_EXPIRED when the request runs out while the owner was deciding (410 on submit)', async () => {
    const { tools, wallet } = setup(['ownerName'])
    wallet.respondToChallenge.mockRejectedValue(Object.assign(new Error('OID4VP backend returned 410: {"code":"PROOF_REQUEST_EXPIRED"}'), { code: 'SUBMIT_FAILED' }))
    const consentId = consentIdFor('req-1', 'Acme Shop', ['verifiedAgentCert.ownerName'])
    expect(await codeOf(tools.prove_identity({ proofRequest: header, ownerConsent: { consentId, approved: true } }))).toBe('PROOF_REQUEST_EXPIRED')
  })

  it('CREDENTIAL_NOT_HELD before the gateway is read, when no Verified credential is held', async () => {
    const { deps, avgPresentation } = setup(['ownerName'])
    deps.cache.get.mockResolvedValue(null as never)
    expect(await codeOf(createTools(deps as never).prove_identity({ proofRequest: header }))).toBe('CREDENTIAL_NOT_HELD')
    expect(avgPresentation.preview).not.toHaveBeenCalled()
  })
  it('asks about every claim under a parent path the caller names, not about the container', async () => {
    const { tools, wallet } = setup(['agentName'])
    const out = (await tools.prove_identity({ proofRequest: header, revealAttribute: ['verifiedAgentCert'] })) as Record<string, unknown>
    expect(out.status).toBe('OWNER_CONSENT_REQUIRED')
    expect(out.personalClaims).toEqual(expect.arrayContaining(PERSONAL))
    expect(out.question).toMatch(/your name/)
    expect(wallet.respondToChallenge).not.toHaveBeenCalled()
  })

  it('builds the proof with the reveal list read before asking, not one the x401 client derives later', async () => {
    const { tools, deps } = setup(['agentName', 'ownerVerified'])
    await tools.prove_identity({ proofRequest: header })
    expect(deps.makeWallet).toHaveBeenCalledWith(expect.objectContaining({ revealAttribute: ['verifiedAgentCert.agentName', 'verifiedAgentCert.ownerVerified'] }), AVG)
  })

  it('refuses rather than skipping the question when no verifier client is wired', async () => {
    const { deps } = setup(['agentName'])
    const tools = createTools({ ...deps, avgPresentationFor: undefined } as never)
    await expect(tools.prove_identity({ proofRequest: header })).rejects.toThrow(/cannot ask the owner first.*Nothing was presented/)
    expect(deps.makeWallet).not.toHaveBeenCalled()
  })
})
