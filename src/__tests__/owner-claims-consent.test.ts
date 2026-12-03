/**
 * The owner claims a service may ask for with consent: every claim of the Verified Agent Cert reaches the reveal list
 * from the gateway's query, each personal one is put to the owner in plain words, and the ID number never goes without its type.
 * The gateway is the in-test fake AVG, read through the real presentation client, so the query is the one the gateway serves.
 */
import { describe, expect, it, vi } from 'vitest'
import { buildQuery } from '../../scripts/dummy-avg-responses.mjs'
import { dcqlToRevealAttributes } from '../clients/mbi-vp-adapter.js'
import { createAvgPresentationClient } from '../clients/avg-presentation-client.js'
import { MAINNET_VERIFIED_DEFAULT_REVEAL, VERIFIED_DEFAULT_REVEAL } from '../default-reveal.js'
import { createTools } from '../mcp-tools.js'
import { claimWords, consentIdFor, consentQuestion, disclosedClaims, personalClaims, revealSetFor } from '../orchestrator/disclosure-consent.js'
import { fakeAvgFetch } from './helpers/fake-avg.js'
import { fakeRegistry } from './helpers/fake-registry.js'

const AVG = 'https://avg.test'
const TPL = 'tpl-verified'

/** Verified Agent Cert 1.1.0 (testnet), every attribute key in the template's own order (TEMPLATE_ONCHAIN_REFERENCE.md §0). */
const VERIFIED_AGENT_CERT_CLAIMS = [
  'id',
  'agentName',
  'agentPurpose',
  'ownerType',
  'ownerVerified',
  'ownerConsent',
  'ownerName',
  'ownerId',
  'ownerIdType',
  'ownerPhoneNumber',
  'dob',
  'countryOfOrigin',
  'evidenceProvider',
  'evidenceMethod',
  'evidenceAssuranceLevel',
  'evidenceDate',
] as const

/** The eight owner claims the product rules let a service ask for with consent. */
const EXTRA_OWNER_CLAIMS = ['ownerType', 'ownerConsent', 'ownerName', 'ownerId', 'ownerIdType', 'ownerPhoneNumber', 'dob', 'countryOfOrigin']

/** The claims only the mainnet Verified AI Birthcert carries. */
const MAINNET_ONLY_CLAIMS = ['ownerReference', 'evidenceReference', 'additionalDetails']

const SUBJECT: Record<string, string> = {
  id: 'Bot',
  agentName: 'Bot',
  agentPurpose: 'shopping',
  ownerType: 'Individual',
  ownerVerified: 'true',
  ownerConsent: 'true',
  ownerName: 'Ali',
  ownerId: '******-**-5678',
  ownerIdType: 'NRIC',
  ownerPhoneNumber: '+60123456789',
  dob: '1990-01-01',
  countryOfOrigin: 'MY',
  evidenceProvider: 'mydigitalid',
  evidenceMethod: 'eKYC-SSO',
  evidenceAssuranceLevel: 'high',
  evidenceDate: '2026-11-01T00:00:00Z',
}

const credential = (subject: Record<string, string> = SUBJECT) => ({
  id: 'did:zid:vc-1',
  validUntil: '2099-01-01T00:00:00Z',
  credentialSubject: { id: 'did:zid:h', verifiedAgentCert: { ...subject } },
})
const withoutIdType = () => {
  const { ownerIdType: _drop, ...rest } = SUBJECT
  return credential(rest)
}
const path = (claim: string) => `verifiedAgentCert.${claim}`

const header = Buffer.from(
  JSON.stringify({ request_id: 'req-1', request_uri: `${AVG}/v1/presentation/req-1`, verification_data: { requestUri: `${AVG}/v1/presentation/req-1`, nonce: 'n1' }, nonce: 'n1' }),
  'utf8',
).toString('base64url')

/** prove_identity against the fake gateway, which asks for `claims` under the Verified Agent Cert root. */
function setup(claims: readonly string[], vc: unknown = credential(), network = 'zetrix:testnet') {
  const avg = fakeAvgFetch({ baseUrl: AVG, presentationId: 'req-1', nonce: 'n1', templateId: TPL, claims: [...claims] })
  const wallet = { respondToChallenge: vi.fn().mockResolvedValue({ headerValue: 'HDR', verified: true, presentationId: 'req-1' }) }
  const deps = {
    config: { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network, verifierPin: AVG, aiBirthcertVerifiedTemplateId: TPL },
    cache: { get: vi.fn(async () => ({ templateId: TPL, vc, issuedAt: '2026-01-01T00:00:00Z', validUntil: '2099-01-01T00:00:00Z' })), set: vi.fn(), list: vi.fn(async () => []) },
    makeWallet: vi.fn().mockReturnValue(wallet),
    avgPresentationFor: vi.fn(() => createAvgPresentationClient({ baseUrl: AVG, fetchImpl: avg.fetch })),
    // The fake gateway names service did:zid:dummy-service; its registry card points at this gateway.
    registry: fakeRegistry({ 'did:zid:dummy-service': { name: 'dummy', avgUrl: AVG } }).dep(),
  }
  return { tools: createTools(deps as never), deps, wallet, calls: avg.calls }
}

describe('the gateway query to the reveal list, under the verifiedAgentCert root', () => {
  it.each(VERIFIED_AGENT_CERT_CLAIMS)('maps a request for %s to verifiedAgentCert.%s', (claim) => {
    expect(dcqlToRevealAttributes(buildQuery(TPL, [claim]), credential())).toEqual([path(claim)])
  })

  it('maps a request for every claim to every claim, in the order the credential signed them', () => {
    const shuffled = [...VERIFIED_AGENT_CERT_CLAIMS].reverse()
    expect(dcqlToRevealAttributes(buildQuery(TPL, shuffled), credential())).toEqual(VERIFIED_AGENT_CERT_CLAIMS.map(path))
  })
})

describe('plain words for every claim', () => {
  it.each([...VERIFIED_AGENT_CERT_CLAIMS, ...MAINNET_ONLY_CLAIMS])('names %s in words, never by its field name', (claim) => {
    const words = claimWords(path(claim))
    expect(words).not.toBe(claim)
    expect(words).not.toMatch(/[a-z][A-Z]/)
  })

  it.each([
    ['ownerIdType', 'the type of your ID'],
    ['ownerPhoneNumber', 'your phone number'],
    ['dob', 'your date of birth'],
    ['countryOfOrigin', 'your country of origin'],
    ['ownerType', 'whether you are an individual or an organisation'],
    ['ownerConsent', 'that you agreed to be named as the owner'],
  ])('asks about %s as "%s"', (claim, words) => {
    expect(consentQuestion('Acme', [path(claim)])).toBe(`"Acme" asks to see ${words}. Do you want to share this? (yes or no)`)
  })
})

describe('the default set holds no personal claim', () => {
  it('is still the agent name, the evidence provider and the owner-verified flag, on both networks', () => {
    expect(VERIFIED_DEFAULT_REVEAL).toEqual([path('agentName'), path('evidenceProvider'), path('ownerVerified')])
    expect(MAINNET_VERIFIED_DEFAULT_REVEAL).toEqual(['verifiedAiBirthcert.agentName', 'verifiedAiBirthcert.evidenceProvider', 'verifiedAiBirthcert.ownerVerified'])
  })

  it.each([...EXTRA_OWNER_CLAIMS, ...MAINNET_ONLY_CLAIMS])('needs a yes for %s on either root', (claim) => {
    expect(personalClaims([path(claim), `verifiedAiBirthcert.${claim}`])).toEqual([path(claim), `verifiedAiBirthcert.${claim}`])
  })
})

describe('the ID number goes with its type', () => {
  it('adds the ID type when only the ID number is asked for, in the order the credential signed them', () => {
    expect(revealSetFor({ credentialQuery: buildQuery(TPL, ['ownerId', 'agentName']), vc: credential() })).toEqual([path('agentName'), path('ownerId'), path('ownerIdType')])
  })

  it('adds it to a list the caller passes too', () => {
    expect(revealSetFor({ credentialQuery: buildQuery(TPL, ['agentName']), vc: credential(), revealAttribute: [path('ownerId')] })).toEqual([path('ownerId'), path('ownerIdType')])
  })

  it('leaves a list without the ID number alone', () => {
    expect(revealSetFor({ credentialQuery: buildQuery(TPL, ['agentName', 'ownerName']), vc: credential() })).toEqual([path('agentName'), path('ownerName')])
  })

  it.each([
    ['the gateway asks for it', { credentialQuery: buildQuery(TPL, ['ownerId']) }],
    ['the caller names it', { credentialQuery: buildQuery(TPL, ['agentName']), revealAttribute: [path('ownerId')] }],
    ['a parent path covers it', { credentialQuery: buildQuery(TPL, ['agentName']), revealAttribute: ['verifiedAgentCert'] }],
    ['everything is revealed', { credentialQuery: { credentials: [{ id: TPL }] } }],
  ])('refuses OWNER_ID_TYPE_MISSING when %s and the credential has no ID type', (_case, opts) => {
    expect(() => revealSetFor({ ...opts, vc: withoutIdType() })).toThrow(expect.objectContaining({ code: 'OWNER_ID_TYPE_MISSING' }))
    expect(() => disclosedClaims({ ...opts, vc: withoutIdType() })).toThrow(expect.objectContaining({ code: 'OWNER_ID_TYPE_MISSING' }))
  })

  it('asks about the pair as one item', () => {
    const q = consentQuestion('Acme', [path('ownerName'), path('ownerId'), path('ownerIdType')])
    expect(q).toBe('"Acme" asks to see your name and your ID number with its ID type. Do you want to share this? (yes or no)')
  })
})

describe('prove_identity: a fake gateway asks for the extra owner claims', () => {
  it('asks the owner in plain words, naming each claim, before anything is presented', async () => {
    const { tools, wallet, calls } = setup(['agentName', 'ownerVerified', ...EXTRA_OWNER_CLAIMS])
    const out = (await tools.prove_identity({ proofRequest: header })) as Record<string, unknown>
    expect(calls).toEqual([`${AVG}/v1/presentation/req-1`])
    expect(out.status).toBe('OWNER_CONSENT_REQUIRED')
    expect(out.service).toBe('dummy')
    expect(out.personalClaims).toEqual(EXTRA_OWNER_CLAIMS.map(path))
    expect(out.sharedWithoutAsking).toEqual([path('agentName'), path('ownerVerified')])
    expect(out.question).toBe(
      '"dummy" asks to see whether you are an individual or an organisation, that you agreed to be named as the owner, your name, ' +
        'your ID number with its ID type, your phone number, your date of birth and your country of origin. Do you want to share this? (yes or no)',
    )
    expect(wallet.respondToChallenge).not.toHaveBeenCalled()
  })

  it('on a yes, presents the claims asked about, with the ID type beside the ID number', async () => {
    const { tools, deps, wallet } = setup(['agentName', 'ownerId', 'dob'])
    const first = (await tools.prove_identity({ proofRequest: header })) as Record<string, unknown>
    expect(first.personalClaims).toEqual([path('ownerId'), path('ownerIdType'), path('dob')])
    expect(first.question).toBe('"dummy" asks to see your ID number with its ID type and your date of birth. Do you want to share this? (yes or no)')
    expect(first.consentId).toBe(consentIdFor('req-1', 'dummy', [path('ownerId'), path('ownerIdType'), path('dob')]))

    const out = await tools.prove_identity({ proofRequest: header, ownerConsent: { consentId: first.consentId as string, approved: true } })
    expect(out).toMatchObject({ proofResponseHeader: 'HDR' })
    expect(deps.makeWallet).toHaveBeenCalledWith(expect.objectContaining({ revealAttribute: [path('agentName'), path('ownerId'), path('ownerIdType'), path('dob')] }), AVG)
    expect(wallet.respondToChallenge).toHaveBeenCalledTimes(1)
  })

  it('refuses OWNER_ID_TYPE_MISSING, asking nothing and presenting nothing, when the credential has no ID type', async () => {
    const { tools, deps } = setup(['agentName', 'ownerId'], withoutIdType())
    await expect(tools.prove_identity({ proofRequest: header })).rejects.toMatchObject({
      code: 'OWNER_ID_TYPE_MISSING',
      message: expect.stringMatching(/ID number.*never shared without/s),
    })
    expect(deps.makeWallet).not.toHaveBeenCalled()
  })

  it('still shares a request for only the default claims without asking', async () => {
    const { tools, wallet } = setup(['agentName', 'evidenceProvider', 'ownerVerified'])
    expect(await tools.prove_identity({ proofRequest: header })).toMatchObject({ proofResponseHeader: 'HDR' })
    expect(wallet.respondToChallenge).toHaveBeenCalledTimes(1)
  })
})

describe('review round 1: a bare claim name the caller passes is read as the credential claim it names', () => {
  it('pairs a bare ownerId with its type, as the full paths', () => {
    expect(revealSetFor({ credentialQuery: buildQuery(TPL, ['agentName']), vc: credential(), revealAttribute: ['ownerId'] })).toEqual([path('ownerId'), path('ownerIdType')])
  })

  it('refuses a bare ownerId OWNER_ID_TYPE_MISSING when the credential has no ID type', () => {
    const opts = { credentialQuery: buildQuery(TPL, ['agentName']), vc: withoutIdType(), revealAttribute: ['ownerId'] }
    expect(() => revealSetFor(opts)).toThrow(expect.objectContaining({ code: 'OWNER_ID_TYPE_MISSING' }))
    expect(() => disclosedClaims(opts)).toThrow(expect.objectContaining({ code: 'OWNER_ID_TYPE_MISSING' }))
  })

  it('passes a path that matches nothing in the credential through unchanged, and it still needs a yes', () => {
    const opts = { credentialQuery: buildQuery(TPL, ['agentName']), vc: credential(), revealAttribute: ['nothing.here'] }
    expect(revealSetFor(opts)).toEqual(['nothing.here'])
    expect(personalClaims(disclosedClaims(opts))).toEqual(['nothing.here'])
  })
})

describe('review round 1: the OWNER_ID_TYPE_MISSING wording follows the network', () => {
  const mainnetVc = () => {
    const { ownerIdType: _drop, ...rest } = SUBJECT
    return { id: 'did:zid:vc-1', credentialSubject: { id: 'did:zid:h', verifiedAiBirthcert: { ...rest } } }
  }
  const refusal = (fn: () => unknown): Error & { code?: string } => {
    try {
      fn()
    } catch (e) {
      return e as Error & { code?: string }
    }
    throw new Error('expected a refusal')
  }

  it('on testnet, says the owner needs a Verified Agent Cert issued with the ID type', () => {
    const e = refusal(() => revealSetFor({ credentialQuery: buildQuery(TPL, ['ownerId']), vc: withoutIdType(), network: 'zetrix:testnet' }))
    expect(e.code).toBe('OWNER_ID_TYPE_MISSING')
    expect(e.message).toMatch(/Verified Agent Cert issued with the ID type/)
  })

  it('on mainnet, says the ID number cannot be shared on mainnet for now, and does not send the owner after a Verified Agent Cert', () => {
    const e = refusal(() => revealSetFor({ credentialQuery: { credentials: [{ id: TPL }] }, vc: mainnetVc(), network: 'zetrix:mainnet' }))
    expect(e.code).toBe('OWNER_ID_TYPE_MISSING')
    expect(e.message).toMatch(/mainnet/)
    expect(e.message).toMatch(/not shared on mainnet for now/)
    expect(e.message).not.toMatch(/Verified Agent Cert/)
  })

  it('prove_identity passes the network through', async () => {
    const { tools } = setup(['agentName', 'ownerId'], withoutIdType(), 'zetrix:mainnet')
    await expect(tools.prove_identity({ proofRequest: header })).rejects.toMatchObject({ code: 'OWNER_ID_TYPE_MISSING', message: expect.stringMatching(/mainnet/) })
  })
})

describe('review round 1: create_verification_qr never reveals the ID number without its type', () => {
  const qrLink = { created: true, link: 'https://link.myid.test/agentic-verify?referenceId=v2-1', referenceId: 'v2-1' }
  const qrTools = (network = 'zetrix:testnet') => {
    const createVerificationLink = vi.fn().mockResolvedValue(qrLink)
    const deps = {
      config: { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network, aiBirthcertVerifiedTemplateId: TPL },
      cache: { get: vi.fn(), set: vi.fn(), list: vi.fn(async () => []) },
      makeWallet: vi.fn(),
      createVerificationLink,
    }
    return { tools: createTools(deps as never), createVerificationLink }
  }

  it('reveals the ID type beside a named ID number', async () => {
    const { tools, createVerificationLink } = qrTools()
    const out = await tools.create_verification_qr({ vc: credential(), revealAttribute: [path('ownerId')] })
    expect(out).toMatchObject({ created: true })
    expect(createVerificationLink.mock.calls[0][0].revealAttribute).toEqual([path('ownerId'), path('ownerIdType')])
  })

  it('keeps the credential order when the ID number is named with other attributes', async () => {
    const { tools, createVerificationLink } = qrTools()
    await tools.create_verification_qr({ vc: credential(), revealAttribute: [path('dob'), path('ownerId'), path('agentName')] })
    expect(createVerificationLink.mock.calls[0][0].revealAttribute).toEqual([path('agentName'), path('ownerId'), path('ownerIdType'), path('dob')])
  })

  it('leaves a list without the ID number alone', async () => {
    const { tools, createVerificationLink } = qrTools()
    await tools.create_verification_qr({ vc: credential(), revealAttribute: [path('ownerName')] })
    expect(createVerificationLink.mock.calls[0][0].revealAttribute).toEqual([path('ownerName')])
  })

  it('refuses OWNER_ID_TYPE_MISSING and presents nothing when the credential has no ID type', async () => {
    const { tools, createVerificationLink } = qrTools()
    const out = (await tools.create_verification_qr({ vc: withoutIdType(), revealAttribute: [path('ownerId')] })) as { created: boolean; reason: string }
    expect(out.created).toBe(false)
    expect(out.reason).toMatch(/^OWNER_ID_TYPE_MISSING: /)
    expect(out.reason).toMatch(/Verified Agent Cert issued with the ID type/)
    expect(createVerificationLink).not.toHaveBeenCalled()
  })

  it('uses the mainnet wording on mainnet', async () => {
    const { tools, createVerificationLink } = qrTools('zetrix:mainnet')
    const out = (await tools.create_verification_qr({ vc: withoutIdType(), revealAttribute: [path('ownerId')] })) as { created: boolean; reason: string }
    expect(out.created).toBe(false)
    expect(out.reason).toMatch(/not shared on mainnet for now/)
    expect(createVerificationLink).not.toHaveBeenCalled()
  })

  it('does not rewrite a bare name: it is passed on unchanged, for the link builder to refuse as not a full path', async () => {
    const { tools, createVerificationLink } = qrTools()
    await tools.create_verification_qr({ vc: withoutIdType(), revealAttribute: ['ownerId'] })
    expect(createVerificationLink.mock.calls[0][0].revealAttribute).toEqual(['ownerId'])
  })
})
