/**
 * mainnet issues Agent Cert under the templates the BA released on 2026-12-15, like testnet. A legacy AI Birthcert
 * is no longer accepted, as on the gateway: no new one is issued (refused before anything is paid or sent), and one
 * still in the wallet's store is not found as held, not presented, and does not count for a renewal.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  AI_BIRTHCERT_RETIRED,
  LEGACY_MAINNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID,
  LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID,
  MAINNET_AGENT_CERT_BASIC_TEMPLATE_ID,
  MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID,
  legacyIssuanceRefusal,
} from '../agent-cert-templates'
import { loadConfig } from '../config'
import { createTools } from '../mcp-tools'
import { resolvePassDesignId, resolveTemplateAlias, derivedAttributeKeys } from '../template-aliases'
import { createHeldCredentialFinder } from '../held-credential'
import { VERIFIED_AGENT_CERT } from '../orchestrator/preflight'
import { isVerifiedAgentCert } from '../orchestrator/present-credential'
import { requestAgentCertVerification } from '../orchestrator/verify-agent-cert'
import { defaultRevealFor } from '../default-reveal'
import type { CachedVc, VcCacheStore } from '../clients/vc-cache'

const MAINNET = 'zetrix:mainnet'
const TESTNET_VERIFIED = 'did:zid:e5632efa730f2ab9e9939c4f45d5a9fa7f401c9e5782510bc6435e1224b9b526'
const TESTNET_BASIC = 'did:zid:4f6de1238e749adcabc3302aa671bf263e8f65bf66e4b67f248731d8244f89d2'
const OVERRIDE_VERIFIED = 'did:zid:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
// Read from the mainnet template registry (ZTX3GqJM1U6ifMPonwD4fGvrgoTKJua7b2cKX) on 2026-12-15.
const REAL_MAINNET_VERIFIED = 'did:zid:9496ff2191057a607ff9a05612f46db64938d77784b391d882693bfe337a0857'
const REAL_MAINNET_BASIC = 'did:zid:f57f2270df54fab42e8ae95d21853bff5cd0ed755a668a3bf54e72d8a00bbe91'
const REAL_MAINNET_BASIC_PASS_DESIGN = 'did:zid:ff04c93a9906059ade4dfb95e724a1a47cdf43cf55bd3bfb121376958ab604c2'
const NOW = new Date('2026-12-15T00:00:00Z')

const legacyVerifiedVc = {
  id: 'did:zid:legacy-verified',
  validUntil: '2099-01-01T00:00:00Z',
  credentialSubject: {
    id: 'did:zid:h',
    verifiedAiBirthcert: { agentName: 'Bot', ownerName: 'Ali', ownerVerified: 'true', evidenceProvider: 'MyDigital ID' },
  },
}
const legacyBasicVc = { id: 'did:zid:legacy-basic', credentialSubject: { id: 'did:zid:h', aiBirthcert: { agentUsername: 'bot', id: 'bot' } } }
const agentCertVerifiedVc = {
  id: 'did:zid:agent-cert-verified',
  validUntil: '2099-01-01T00:00:00Z',
  credentialSubject: { id: 'did:zid:h', 'verifiedAgentCert1.0.0': { agentName: 'Bot', ownerVerified: 'true', evidenceProvider: 'MyDigital ID' } },
}

const entry = (templateId: string, vc: unknown, over: Partial<CachedVc> = {}): CachedVc => ({
  templateId,
  vc,
  vcId: (vc as { id: string }).id,
  issuedAt: '2026-01-01T00:00:00Z',
  validUntil: '2099-01-01T00:00:00Z',
  ...over,
})
const cacheOf = (...entries: CachedVc[]): VcCacheStore => ({
  get: vi.fn(async (id: string) => entries.find((e) => e.templateId === id) ?? null),
  set: vi.fn(async () => undefined),
  remove: vi.fn(async () => undefined),
  list: vi.fn(async () => entries),
})

describe('agent-cert-templates', () => {
  it('pins the released mainnet ids and the Basic pass design', () => {
    expect(MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID).toBe(REAL_MAINNET_VERIFIED)
    expect(MAINNET_AGENT_CERT_BASIC_TEMPLATE_ID).toBe(REAL_MAINNET_BASIC)
    expect(resolvePassDesignId(REAL_MAINNET_BASIC, MAINNET)).toBe(REAL_MAINNET_BASIC_PASS_DESIGN)
  })

  it('refuses only the legacy AI Birthcert ids for new issuance, with the retired code', () => {
    expect(legacyIssuanceRefusal(LEGACY_MAINNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID, MAINNET)).toMatch(
      new RegExp(`^${AI_BIRTHCERT_RETIRED}: This is the old Basic template, which is no longer issued`),
    )
    expect(legacyIssuanceRefusal(LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID.toUpperCase(), MAINNET)).toMatch(
      /This is the old Verified template, which is no longer issued.*request_agent_cert_verification/,
    )
    for (const id of [REAL_MAINNET_BASIC, REAL_MAINNET_VERIFIED, TESTNET_BASIC, undefined]) expect(legacyIssuanceRefusal(id, MAINNET)).toBeUndefined()
    expect(legacyIssuanceRefusal(LEGACY_MAINNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID, 'zetrix:testnet')).toBeUndefined()
  })

  it('says the old certificate is no longer accepted, so nobody is told to present one', () => {
    for (const id of [LEGACY_MAINNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID, LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID]) {
      const text = legacyIssuanceRefusal(id, MAINNET)
      expect(text).toMatch(/no longer accepted/)
      expect(text).not.toMatch(/stays valid|still be presented/)
    }
  })
})

describe('mainnet template ids', () => {
  const base = { ZETRIX_NETWORK: MAINNET, HSM_PASSWORD: 'pw123456' } as NodeJS.ProcessEnv

  it('the Verified template derives to Verified Agent Cert 1.0.0 on mainnet', () => {
    expect(loadConfig(base).agentCertVerifiedTemplateId).toBe(REAL_MAINNET_VERIFIED)
  })

  it('an env override still wins', () => {
    expect(loadConfig({ ...base, AGENT_CERT_VERIFIED_TEMPLATE_ID: OVERRIDE_VERIFIED }).agentCertVerifiedTemplateId).toBe(OVERRIDE_VERIFIED)
  })

  it('the Basic Agent Cert name resolves to the mainnet Basic Agent Cert, with its pass design and nothing derived', () => {
    expect(resolveTemplateAlias('Agent Cert', MAINNET)).toBe(REAL_MAINNET_BASIC)
    expect(resolveTemplateAlias('AI Birthcert', MAINNET)).toBe(REAL_MAINNET_BASIC)
    expect(resolvePassDesignId('Agent Cert', MAINNET)).toBe(REAL_MAINNET_BASIC_PASS_DESIGN)
    expect(derivedAttributeKeys('Agent Cert', MAINNET)).toEqual([])
  })
})

function mainnetTools(over: Record<string, unknown> = {}) {
  const stop = async () => {
    throw new Error('stop here')
  }
  const mbi = { applyChallenge: vi.fn(stop), applySettle: vi.fn(), quote: vi.fn(stop) }
  const sign = vi.fn(async () => ({ signBlob: 'sig', publicKey: 'pk' }))
  const pay = vi.fn()
  const resolveTemplateFields = vi.fn(async () => ({ required: ['agentName'], allKeys: ['agentName', 'agentPurpose'] }))
  const verifyRequest = vi.fn(async () => ({ error: 'stop here' }))
  const queryTokenBalance = vi.fn(async (t: string) => ({ token: t, balance: '1' }))
  const deps = {
    config: { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network: MAINNET, agentCertVerifiedTemplateId: MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID },
    makeWallet: vi.fn() as never,
    payer: vi.fn(),
    subscribeDeps: { mbi: mbi as never, sign, pay, holderDid: 'did:zid:h', resolveTemplateFields },
    createAccount: vi.fn(),
    saveAccount: vi.fn(),
    queryContract: vi.fn(),
    chainQuery: vi.fn(),
    checkActivationStatus: vi.fn(),
    sleep: vi.fn(),
    queryTokenBalance,
    verifyAgentCert: { request: verifyRequest, check: vi.fn(), clearStuckReceipt: vi.fn() },
    ...over,
  }
  const nothingSent = () => {
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    expect(mbi.applySettle).not.toHaveBeenCalled()
    expect(mbi.quote).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(pay).not.toHaveBeenCalled()
    expect(resolveTemplateFields).not.toHaveBeenCalled()
    expect(queryTokenBalance).not.toHaveBeenCalled()
  }
  return { tools: createTools(deps as never), mbi, pay, verifyRequest, resolveTemplateFields, nothingSent }
}

describe('new mainnet issuance goes ahead under the Agent Cert templates', () => {

  for (const name of ['Agent Cert', 'AI Birthcert', 'basic agent cert']) {
    it(`subscribe_and_issue("${name}") asks MBI to price the mainnet Basic Agent Cert`, async () => {
      const { tools, mbi } = mainnetTools()
      await tools.subscribe_and_issue({ templateId: name, attributes: { agentName: 'bot' } } as never).catch(() => undefined)
      expect(mbi.quote).toHaveBeenCalledWith(REAL_MAINNET_BASIC, expect.anything())
    })
  }

  it('subscribe_and_issue takes the raw mainnet Basic Agent Cert id too', async () => {
    const { tools, mbi } = mainnetTools()
    await tools.subscribe_and_issue({ templateId: REAL_MAINNET_BASIC, attributes: { agentName: 'bot' } } as never).catch(() => undefined)
    expect(mbi.quote).toHaveBeenCalledWith(REAL_MAINNET_BASIC, expect.anything())
  })

  for (const [label, legacyId] of [
    ['Basic', LEGACY_MAINNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID],
    ['Verified', LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID],
  ] as const) {
    it(`subscribe_and_issue refuses a new credential under the legacy ${label} AI Birthcert id`, async () => {
      const { tools, nothingSent } = mainnetTools()
      const out = await tools.subscribe_and_issue({ templateId: ` ${legacyId.toUpperCase()} `, attributes: { agentUsername: 'bot' } } as never)
      expect(out).toMatchObject({ issued: false, nextStep: 'follow_message' })
      expect(out.reason).toMatch(new RegExp(`^${AI_BIRTHCERT_RETIRED}: `))
      expect(out.reason).toMatch(/[Nn]othing was paid/)
      nothingSent()
    })
  }

  it('get_template_schema reads the mainnet Basic Agent Cert from chain', async () => {
    const { tools, resolveTemplateFields } = mainnetTools()
    const out = await tools.get_template_schema({ templateId: 'Agent Cert' })
    expect(resolveTemplateFields).toHaveBeenCalledWith(REAL_MAINNET_BASIC)
    expect(out.error).toBeUndefined()
  })

  it('credential_preflight for the Basic one asks MBI for a quote', async () => {
    const { tools, mbi, resolveTemplateFields } = mainnetTools()
    const out = (await tools.credential_preflight({ credential: 'Agent Cert' })) as { blockers: string[] }
    expect(resolveTemplateFields).toHaveBeenCalledWith(REAL_MAINNET_BASIC)
    expect(mbi.quote).toHaveBeenCalledWith(REAL_MAINNET_BASIC, expect.anything())
    expect(out.blockers.join(' ')).not.toMatch(AI_BIRTHCERT_RETIRED)
  })

  it('credential_preflight for the legacy Basic AI Birthcert id returns the refusal, not a quote', async () => {
    const { tools, nothingSent } = mainnetTools()
    const out = (await tools.credential_preflight({ credential: LEGACY_MAINNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID })) as { ready: boolean; blockers: string[] }
    expect(out.ready).toBe(false)
    expect(out.blockers[0]).toMatch(new RegExp(`^${AI_BIRTHCERT_RETIRED}: `))
    nothingSent()
  })

  it('credential_preflight for the Verified one asks for a quote', async () => {
    const { tools, verifyRequest } = mainnetTools()
    await tools.credential_preflight({ credential: VERIFIED_AGENT_CERT })
    expect(verifyRequest).toHaveBeenCalled()
  })

  it('credential_preflight does not count a legacy credential as held: it prices a new one', async () => {
    const cache = cacheOf(entry(LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, legacyVerifiedVc))
    const findHeldCredential = createHeldCredentialFinder({ cache, network: MAINNET, verifiedTemplateId: MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID, now: () => NOW })
    const { tools, verifyRequest } = mainnetTools({ findHeldCredential })
    const out = (await tools.credential_preflight({ credential: VERIFIED_AGENT_CERT })) as { alreadyHeld?: unknown }
    expect(out.alreadyHeld).toBeUndefined()
    expect(verifyRequest).toHaveBeenCalled()
  })

  it('testnet is untouched: the Basic Agent Cert is quoted as before', async () => {
    const { tools, resolveTemplateFields } = mainnetTools({ config: { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network: 'zetrix:testnet', agentCertVerifiedTemplateId: TESTNET_VERIFIED } })
    await tools.credential_preflight({ credential: 'Agent Cert' })
    expect(resolveTemplateFields).toHaveBeenCalledWith(TESTNET_BASIC)
  })
})

describe('request_agent_cert_verification goes ahead on the mainnet Verified template', () => {
  it('asks SSIVC for a quote under the mainnet id', async () => {
    const ssivc = {
      createSessionChallenge: vi.fn(),
      createSessionSettle: vi.fn(),
      createSessionWithReceipt: vi.fn(),
      getSession: vi.fn(),
      quoteSession: vi.fn(async () => ({ paymentRequired: true, accepts: [] })),
      startSession: vi.fn(),
    }
    const deps = {
      ssivc,
      signHexBlob: vi.fn(async () => ({ signBlob: 'sig' })),
      messageSigner: vi.fn(),
      mbi: { downloadVcs: vi.fn() },
      pay: vi.fn(),
      publicKeyHex: 'b001',
      address: 'ZTX3F7fCN3zDga7qPxwxfpRRXiVa2pDdGCgxw',
      holderDid: 'did:zid:h',
      now: () => NOW,
      sessionStore: { get: vi.fn(async () => null), set: vi.fn(), clear: vi.fn() },
      cache: cacheOf(),
      verifiedTemplateId: MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID,
      network: MAINNET,
    }
    await requestAgentCertVerification(deps as never, { agentName: 'bot', dryRun: true } as never).catch(() => undefined)
    expect(Object.values(ssivc).some((fn) => fn.mock.calls.length > 0)).toBe(true)
  })
})

describe('a Verified credential under the legacy template is not one to renew (real mainnet id)', () => {
  function renewalDeps(cache: VcCacheStore) {
    const ssivc = {
      createSessionChallenge: vi.fn(),
      createSessionSettle: vi.fn(),
      createSessionWithReceipt: vi.fn(),
      getSession: vi.fn(),
      quoteSession: vi.fn(async () => ({ paymentRequired: true, accepts: [] })),
      startSession: vi.fn(),
    }
    const pay = vi.fn()
    const deps = {
      ssivc,
      signHexBlob: vi.fn(async () => ({ signBlob: 'sig' })),
      messageSigner: vi.fn(),
      mbi: { downloadVcs: vi.fn() },
      pay,
      publicKeyHex: 'b001',
      address: 'ZTX3F7fCN3zDga7qPxwxfpRRXiVa2pDdGCgxw',
      holderDid: 'did:zid:h',
      now: () => NOW,
      sessionStore: { get: vi.fn(async () => null), set: vi.fn(), clear: vi.fn() },
      cache,
      verifiedTemplateId: REAL_MAINNET_VERIFIED,
    }
    return { deps, ssivc, pay }
  }

  it('a new request is not stopped by a legacy credential', async () => {
    const { deps, ssivc } = renewalDeps(cacheOf(entry(LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, legacyVerifiedVc)))
    // Nothing held, so the request goes on to SSIVC (whose stub here answers nothing useful).
    const out = (await requestAgentCertVerification(deps as never, { agentName: 'bot' } as never).catch(() => ({}))) as { existingVerifiedVc?: unknown }
    expect(out.existingVerifiedVc).toBeUndefined()
    expect(Object.values(ssivc).some((fn) => fn.mock.calls.length > 0)).toBe(true)
  })

  it('a held Agent Cert still stops a new request, before anything is paid', async () => {
    const { deps, ssivc, pay } = renewalDeps(cacheOf(entry(MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID, agentCertVerifiedVc)))
    const out = (await requestAgentCertVerification(deps as never, { agentName: 'bot' } as never)) as {
      existingVerifiedVc?: { vcId: string }
      nextStep?: string
    }
    expect(out.existingVerifiedVc?.vcId).toBe('did:zid:agent-cert-verified')
    expect(out.nextStep).toBe('ask_user_whether_to_replace')
    expect(pay).not.toHaveBeenCalled()
    expect(ssivc.createSessionChallenge).not.toHaveBeenCalled()
  })

  it('a dry run with replacing: true is priced as a first certificate when only a legacy one is there', async () => {
    const { deps, ssivc } = renewalDeps(cacheOf(entry(LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, legacyVerifiedVc)))
    await requestAgentCertVerification(deps as never, { agentName: 'bot', dryRun: true, replacing: true } as never)
    expect(ssivc.quoteSession).toHaveBeenCalled()
    expect(ssivc.quoteSession).not.toHaveBeenCalledWith(expect.objectContaining({ replacing: true }))
  })
})

describe('legacy AI Birthcert credentials are not accepted on mainnet', () => {
  const finder = (cache: VcCacheStore) =>
    createHeldCredentialFinder({ cache, network: MAINNET, verifiedTemplateId: MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID, now: () => NOW })

  it('the finder does not see a legacy Verified or Basic one, valid or expired', async () => {
    for (const over of [{}, { validUntil: '2026-01-01T00:00:00Z' }]) {
      const find = finder(
        cacheOf(
          entry(LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, legacyVerifiedVc, over),
          entry(LEGACY_MAINNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID, legacyBasicVc, over),
        ),
      )
      for (const name of [VERIFIED_AGENT_CERT, 'verified_ai_birthcert', 'Agent Cert', 'AI Birthcert']) expect(await find(name)).toBeUndefined()
    }
  })

  it('the finder sees the Agent Cert beside a legacy one', async () => {
    const held = await finder(
      cacheOf(entry(LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, legacyVerifiedVc), entry(MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID, agentCertVerifiedVc)),
    )(VERIFIED_AGENT_CERT)
    expect(held?.vcId).toBe('did:zid:agent-cert-verified')
  })

  const link = { created: true, link: 'https://link.myid.test/x', referenceId: 'r', message: 'ok' }
  const qrTools = (cache: VcCacheStore, verifiedTemplateId = MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID) => {
    const createVerificationLink = vi.fn().mockResolvedValue(link)
    const tools = createTools({
      config: { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network: MAINNET, agentCertVerifiedTemplateId: verifiedTemplateId },
      cache,
      createVerificationLink,
    } as never)
    return { tools, createVerificationLink }
  }

  it.each([{}, { credential: 'verified' as const }, { credential: 'basic' as const }])('create_verification_qr(%j) never picks a legacy credential', async (input) => {
    const { tools, createVerificationLink } = qrTools(
      cacheOf(
        entry(LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, legacyVerifiedVc),
        entry(LEGACY_MAINNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID, legacyBasicVc),
      ),
    )
    expect(await tools.create_verification_qr(input)).toMatchObject({ created: false, reason: expect.stringMatching(/the wallet holds n/) })
    expect(createVerificationLink).not.toHaveBeenCalled()
  })

  it('create_verification_qr gives a mainnet Agent Cert credential the Agent Cert reveal set', async () => {
    const { tools, createVerificationLink } = qrTools(cacheOf(entry(REAL_MAINNET_VERIFIED, agentCertVerifiedVc)), REAL_MAINNET_VERIFIED)
    await tools.create_verification_qr({})
    expect(createVerificationLink.mock.calls[0][0].revealAttribute).toEqual([
      'verifiedAgentCert1.0.0.agentName',
      'verifiedAgentCert1.0.0.evidenceProvider',
      'verifiedAgentCert1.0.0.ownerVerified',
    ])
  })

  it.each([
    ['Verified', LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, legacyVerifiedVc],
    ['Basic', LEGACY_MAINNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID, legacyBasicVc],
  ])('create_verification_qr refuses a passed-in legacy %s credential, whatever it is asked to reveal', async (_kind, id, vc) => {
    const { tools, createVerificationLink } = qrTools(cacheOf(entry(id, vc)))
    for (const reveal of [{}, { revealAttribute: ['verifiedAiBirthcert.agentName'] }, { revealAll: true }]) {
      expect(await tools.create_verification_qr({ vc, ...reveal })).toMatchObject({ created: false, reason: expect.stringMatching(/no longer accepted/) })
    }
    expect(createVerificationLink).not.toHaveBeenCalled()
  })

  it('isVerifiedAgentCert refuses the legacy root and accepts the mainnet Agent Cert root', () => {
    expect(isVerifiedAgentCert(legacyVerifiedVc)).toBe(false)
    expect(isVerifiedAgentCert(agentCertVerifiedVc)).toBe(true)
  })

  const proveTools = (cache: VcCacheStore, credentialQuery: unknown, presentableTemplateIds?: string[]) => {
    const AVG = 'https://avg.test'
    const makeWallet = vi.fn().mockReturnValue({ respondToChallenge: vi.fn().mockResolvedValue({ headerValue: 'HDR', verified: true, presentationId: 'req-1' }) })
    const tools = createTools({
      config: { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network: MAINNET, oid4vpBaseUrl: AVG, agentCertVerifiedTemplateId: MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID },
      cache,
      ...(presentableTemplateIds ? { presentableTemplateIds } : {}),
      makeWallet,
      avgPresentation: { preview: vi.fn().mockResolvedValue({ credentialQuery, serviceName: 'Acme', state: 'st' }), abort: vi.fn() },
    } as never)
    const proofRequest = Buffer.from(JSON.stringify({ request_id: 'req-1', request_uri: `${AVG}/v1/presentation/req-1` }), 'utf8').toString('base64url')
    return { tools, makeWallet, proofRequest }
  }

  it('prove_identity refuses a legacy Verified credential, held or passed in', async () => {
    const { tools, makeWallet, proofRequest } = proveTools(cacheOf(entry(LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, legacyVerifiedVc)), undefined)
    await expect(tools.prove_identity({ proofRequest })).rejects.toMatchObject({ code: 'AI_BIRTHCERT_RETIRED' })
    await expect(tools.prove_identity({ proofRequest, vc: legacyVerifiedVc })).rejects.toMatchObject({ code: 'AI_BIRTHCERT_RETIRED' })
    expect(makeWallet).not.toHaveBeenCalled()
  })

  it('prove_identity does not answer a verifier that asks by the legacy Verified template id among several', async () => {
    const OTHER = 'did:zid:other'
    const otherVc = { id: 'did:zid:o', validUntil: '2099-01-01T00:00:00Z', credentialSubject: { id: 'did:zid:h', thing: { a: '1' } } }
    const query = {
      credentials: [
        { id: LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, claims: [{ path: ['verifiedAiBirthcert', 'ownerVerified'] }] },
        { id: OTHER, claims: [{ path: ['thing', 'a'] }] },
      ],
    }
    const cache = cacheOf(entry(LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, legacyVerifiedVc), entry(OTHER, otherVc))
    const { tools, makeWallet, proofRequest } = proveTools(cache, query, [OTHER])
    await expect(tools.prove_identity({ proofRequest })).rejects.toMatchObject({
      code: 'CREDENTIAL_NOT_HELD',
      message: expect.stringContaining(LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID),
    })
    expect(makeWallet).not.toHaveBeenCalled()
  })
})

describe('defaultRevealFor follows the credential’s own claim root', () => {
  it('a legacy root has no set of its own', () => {
    expect(defaultRevealFor('verified', legacyVerifiedVc)).toEqual(defaultRevealFor('verified'))
    expect(defaultRevealFor('basic', legacyBasicVc)).toEqual(defaultRevealFor('basic'))
  })

  it('an Agent Cert root, or no readable root, gets the Agent Cert set', () => {
    expect(defaultRevealFor('verified', agentCertVerifiedVc)).toEqual(['verifiedAgentCert1.0.0.agentName', 'verifiedAgentCert1.0.0.evidenceProvider', 'verifiedAgentCert1.0.0.ownerVerified'])
    expect(defaultRevealFor('basic')).toEqual(['(azw)BasicAgentCert.agentName'])
    expect(defaultRevealFor('verified', { id: 'x' })).toEqual(['(azw)VerifiedAgentCert.agentName', '(azw)VerifiedAgentCert.evidenceProvider', '(azw)VerifiedAgentCert.ownerVerified'])
  })
})
