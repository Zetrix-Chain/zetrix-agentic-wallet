/**
 * prove_identity answers a request whose query names no claims with the default claims of the credential it presents, and never
 * hands the wallet (and so MBI) an empty reveal list, which MBI reads as "reveal all".
 */
import { describe, expect, it, vi } from 'vitest'
import { createTools } from '../mcp-tools.js'
import { fakeRegistry } from './helpers/fake-registry.js'

const AVG = 'https://avg.test'
const SERVICE_DID = 'did:zid:acme-shop'
const VERIFIED_TPL = 'tpl-verified'
const testnetVc = {
  id: 'did:zid:vc-1',
  validUntil: '2099-01-01T00:00:00Z',
  credentialSubject: {
    id: 'did:zid:h',
    verifiedAgentCert: { agentName: 'Bot', ownerName: 'Ali', ownerId: '900101', ownerVerified: 'true', evidenceProvider: 'MyDigital ID', evidenceAssuranceLevel: 'high' },
  },
}
const mainnetVc = {
  id: 'did:zid:vc-2',
  validUntil: '2099-01-01T00:00:00Z',
  credentialSubject: { id: 'did:zid:h', verifiedAiBirthcert: { agentName: 'Bot', ownerName: 'Ali', ownerVerified: 'true', evidenceProvider: 'MyDigital ID' } },
}
const TESTNET_DEFAULTS = ['verifiedAgentCert.agentName', 'verifiedAgentCert.ownerVerified', 'verifiedAgentCert.evidenceProvider']
const MAINNET_DEFAULTS = ['verifiedAiBirthcert.agentName', 'verifiedAiBirthcert.ownerVerified', 'verifiedAiBirthcert.evidenceProvider']

const header = Buffer.from(
  JSON.stringify({ request_id: 'req-1', request_uri: `${AVG}/v1/presentation/req-1`, verification_data: { requestUri: `${AVG}/v1/presentation/req-1`, nonce: 'n1' }, nonce: 'n1' }),
  'utf8',
).toString('base64url')

function setup(credentialQuery: unknown, opts: { vc?: unknown; network?: string } = {}) {
  const vc = opts.vc ?? testnetVc
  const wallet = { respondToChallenge: vi.fn().mockResolvedValue({ headerValue: 'HDR', verified: true, presentationId: 'req-1' }) }
  const avgPresentation = {
    preview: vi.fn().mockResolvedValue({ credentialQuery, serviceDid: SERVICE_DID, serviceName: 'Acme Shop', state: 'st-1' }),
    abort: vi.fn().mockResolvedValue(true),
  }
  const deps = {
    config: { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network: opts.network ?? 'zetrix:testnet', verifierPin: AVG, aiBirthcertVerifiedTemplateId: VERIFIED_TPL },
    cache: { get: vi.fn(async () => ({ templateId: VERIFIED_TPL, vc, issuedAt: '2026-01-01T00:00:00Z', validUntil: '2099-01-01T00:00:00Z' })), set: vi.fn(), list: vi.fn(async () => []) },
    makeWallet: vi.fn().mockReturnValue(wallet),
    avgPresentationFor: vi.fn(() => avgPresentation),
    // The service's registry card names this AVG.
    registry: fakeRegistry({ [SERVICE_DID]: { name: 'Acme Shop', avgUrl: AVG } }).dep(),
  }
  return { deps, wallet, tools: createTools(deps as never) }
}
const revealedBy = (deps: { makeWallet: { mock: { calls: unknown[][] } } }) => (deps.makeWallet.mock.calls[0][0] as { revealAttribute: string[] }).revealAttribute

describe('prove_identity: a query naming no claims gets the default claims', () => {
  const noClaims: Array<[string, unknown]> = [
    ['no query', undefined],
    ['an empty query', {}],
    ['a query with no credentials', { credentials: [] }],
    ['a query with empty claims', { credentials: [{ id: VERIFIED_TPL, format: 'ldp_vc', claims: [] }] }],
    ['a query whose claims do not resolve', { credentials: [{ id: VERIFIED_TPL, claims: [{ path: ['noSuchRoot', 'noSuchClaim'] }] }] }],
  ]

  for (const [label, credentialQuery] of noClaims) {
    it(`${label}: presents the Verified default claims, without asking, never an empty list`, async () => {
      const { tools, deps, wallet } = setup(credentialQuery)
      const out = await tools.prove_identity({ proofRequest: header })
      expect(out).toMatchObject({ proofResponseHeader: 'HDR', verified: true })
      expect(revealedBy(deps)).toEqual(TESTNET_DEFAULTS)
      expect(wallet.respondToChallenge).toHaveBeenCalledTimes(1)
    })
  }

  it('mainnet keeps its own claim names', async () => {
    const { tools, deps } = setup({}, { vc: mainnetVc, network: 'zetrix:mainnet' })
    await tools.prove_identity({ proofRequest: header })
    expect(revealedBy(deps)).toEqual(MAINNET_DEFAULTS)
  })

  it.each([
    ['testnet', 'zetrix:testnet', { basicAgentCert: { agentName: 'Bot', agentPurpose: 'shopping' } }, ['basicAgentCert.agentName']],
    ['mainnet', 'zetrix:mainnet', { aiBirthcert: { agentUsername: 'bot01', agentId: 'x' } }, ['aiBirthcert.agentUsername']],
  ])('a Basic credential on %s presents its own default claim only, without asking', async (_label, network, subject, expected) => {
    const vc = { id: 'did:zid:vc-3', validUntil: '2099-01-01T00:00:00Z', credentialSubject: { id: 'did:zid:h', ...subject } }
    const { tools, deps } = setup({}, { vc, network })
    const out = await tools.prove_identity({ proofRequest: header })
    expect(out).toMatchObject({ proofResponseHeader: 'HDR', verified: true })
    expect(revealedBy(deps)).toEqual(expected)
  })

  it('a caller\'s empty revealAttribute does not mean reveal all', async () => {
    const { tools, deps } = setup({})
    await tools.prove_identity({ proofRequest: header, revealAttribute: [] })
    expect(revealedBy(deps)).toEqual(TESTNET_DEFAULTS)
  })

  it('a query naming claims behaves as before: the owner is asked about the personal ones', async () => {
    const { tools, deps } = setup({ credentials: [{ id: VERIFIED_TPL, claims: [{ path: ['verifiedAgentCert', 'agentName'] }, { path: ['verifiedAgentCert', 'ownerName'] }] }] })
    const out = (await tools.prove_identity({ proofRequest: header })) as Record<string, unknown>
    expect(out).toMatchObject({ status: 'OWNER_CONSENT_REQUIRED', personalClaims: ['verifiedAgentCert.ownerName'], sharedWithoutAsking: ['verifiedAgentCert.agentName'] })
    expect(deps.makeWallet).not.toHaveBeenCalled()
  })
})
