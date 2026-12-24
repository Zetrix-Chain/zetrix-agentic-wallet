/**
 * An old AI Birthcert, held or passed, is refused with AI_BIRTHCERT_RETIRED and a pointer to a new Verified Agent Cert, instead of a
 * generic "none held": by prove_identity (version 1 and 2) and by credential_preflight. On testnet too.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  AGENT_CERT_TEMPLATES,
  LEGACY_TESTNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID,
  LEGACY_TESTNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID,
  legacyIssuanceRefusal,
} from '../agent-cert-templates'
import type { CachedVc, VcCacheStore } from '../clients/vc-cache'
import { createHeldCredentialFinder } from '../held-credential'
import { createTools } from '../mcp-tools'
import { requestAgentCertVerification } from '../orchestrator/verify-agent-cert'
import { selectPresentableCredential, selectPresentableCredentials } from '../orchestrator/present-credential'
import { ProveRefusal } from '../orchestrator/prove-refusal'
import { findHeldAiBirthcert, legacyAiBirthcertKind } from '../retired-ai-birthcert'
import { credentialPreflight, VERIFIED_AGENT_CERT } from '../orchestrator/preflight'
import { subscribeAndIssue } from '../orchestrator/subscribe'
import { listHeldVerifiedCerts } from '../orchestrator/policy-vc-cascade'

const VERIFIED = 'tpl-verified'
const LEGACY_VERIFIED = 'tpl-legacy-verified'
const NOW = new Date('2026-11-25T00:00:00Z')

const legacyVerifiedVc = {
  id: 'did:zid:legacy',
  validUntil: '2027-09-28T00:00:00Z',
  credentialSubject: { id: 'did:zid:holder', verifiedAiBirthcert: { agentName: 'a', ownerVerified: 'true' } },
}
const legacyBasicVc = {
  id: 'did:zid:legacy-basic',
  validUntil: '2027-09-28T00:00:00Z',
  credentialSubject: { id: 'did:zid:holder', aiBirthcert: { agentName: 'a' } },
}
const entry = (templateId: string, vc: unknown, vcId?: string): CachedVc => ({
  templateId,
  vc,
  issuedAt: '2026-01-01T00:00:00Z',
  validUntil: '2027-09-28T00:00:00Z',
  ...(vcId ? { vcId } : {}),
})
const cacheOf = (...entries: CachedVc[]): VcCacheStore => ({
  get: async (id) => entries.find((e) => e.templateId === id) ?? null,
  set: async () => {},
  remove: async () => {},
  list: async () => entries,
})

async function refusal(p: Promise<unknown>): Promise<ProveRefusal> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(ProveRefusal)
    return err as ProveRefusal
  }
  throw new Error('expected a refusal')
}

describe('legacyAiBirthcertKind and findHeldAiBirthcert', () => {
  it('reads the kind from the claim root', () => {
    expect(legacyAiBirthcertKind(legacyVerifiedVc)).toBe('verified')
    expect(legacyAiBirthcertKind(legacyBasicVc)).toBe('basic')
    expect(legacyAiBirthcertKind({ credentialSubject: { verifiedAgentCert: {} } })).toBeUndefined()
  })

  it('finds a held one of the kind asked, and nothing when the cache cannot be listed', async () => {
    expect(await findHeldAiBirthcert(cacheOf(entry(LEGACY_VERIFIED, legacyVerifiedVc, 'vc-old')), 'verified')).toEqual({ kind: 'verified', vcId: 'vc-old' })
    expect(await findHeldAiBirthcert(cacheOf(entry(LEGACY_VERIFIED, legacyBasicVc)), 'verified')).toBeUndefined()
    const broken: VcCacheStore = { ...cacheOf(), list: async () => Promise.reject(new Error('disk')) }
    expect(await findHeldAiBirthcert(broken, 'verified')).toBeUndefined()
    expect(await findHeldAiBirthcert(undefined, 'verified')).toBeUndefined()
  })
})

describe('prove_identity version 1: an old AI Birthcert', () => {
  it('passed as vc → AI_BIRTHCERT_RETIRED, pointing to request_agent_cert_verification', async () => {
    const err = await refusal(selectPresentableCredential({ cache: cacheOf(), verifiedTemplateId: VERIFIED, explicitVc: legacyVerifiedVc, now: NOW }))
    expect(err.code).toBe('AI_BIRTHCERT_RETIRED')
    expect(err.message).toMatch(/no longer accepted/)
    expect(err.message).toMatch(/request_agent_cert_verification/)
    expect(err.message).toMatch(/nothing was presented/i)
  })

  it('held as the only Verified credential → AI_BIRTHCERT_RETIRED, not CREDENTIAL_NOT_HELD', async () => {
    const err = await refusal(selectPresentableCredential({ cache: cacheOf(entry(LEGACY_VERIFIED, legacyVerifiedVc)), verifiedTemplateId: VERIFIED, now: NOW }))
    expect(err.code).toBe('AI_BIRTHCERT_RETIRED')
    expect(err.message).toMatch(/request_agent_cert_verification/)
  })

  it('only an old Basic one held → still CREDENTIAL_NOT_HELD (a Basic one never answered version 1)', async () => {
    const err = await refusal(selectPresentableCredential({ cache: cacheOf(entry('tpl-legacy-basic', legacyBasicVc)), verifiedTemplateId: VERIFIED, now: NOW }))
    expect(err.code).toBe('CREDENTIAL_NOT_HELD')
  })

  it('several required, the Verified entry answered only by an old one → AI_BIRTHCERT_RETIRED', async () => {
    const query = { credentials: [{ id: VERIFIED }, { id: 'tpl-second' }] }
    const err = await refusal(
      selectPresentableCredentials({
        cache: cacheOf(entry(LEGACY_VERIFIED, legacyVerifiedVc), entry('tpl-second', { credentialSubject: { x: { y: 1 } } })),
        verifiedTemplateId: VERIFIED,
        presentableTemplateIds: [VERIFIED, 'tpl-second'],
        credentialQuery: query,
        now: NOW,
      }),
    )
    expect(err.code).toBe('AI_BIRTHCERT_RETIRED')
  })
})

describe('credential_preflight: an old AI Birthcert held', () => {
  const baseDeps = {
    findHeld: async () => undefined,
    quoteVerified: async () => ({ quote: { asset: 'ZTX', maxAmountRequired: '1', paymentRequired: true } }),
    quoteTemplate: async () => ({ quote: { asset: 'ZTX', maxAmountRequired: '1', paymentRequired: true } }),
    queryTokenBalance: async (token: string) => ({ token, balance: '100', display: '100 ZTX', decimals: 6 }) as never,
    caps: undefined,
  }

  it('says the old one is no longer accepted and a new Verified Agent Cert is a first issuance', async () => {
    const out = await credentialPreflight(
      { ...baseDeps, findRetiredHeld: async (kind) => (kind === 'verified' ? { kind, vcId: 'vc-old' } : undefined) },
      { credential: VERIFIED_AGENT_CERT },
    )
    expect(out.alreadyHeld).toBeUndefined()
    expect(out.retiredHeld?.message).toMatch(/^AI_BIRTHCERT_RETIRED: /)
    expect(out.retiredHeld?.message).toMatch(/no longer accepted/)
    expect(out.retiredHeld?.message).toMatch(/request_agent_cert_verification/)
    expect(out.retiredHeld?.vcId).toBe('vc-old')
  })

  it('says nothing about it when none is held', async () => {
    const out = await credentialPreflight({ ...baseDeps, findRetiredHeld: async () => undefined }, { credential: VERIFIED_AGENT_CERT })
    expect(out).not.toHaveProperty('retiredHeld')
  })
})

/**
 * testnet retires its legacy AI Birthcert templates the same way mainnet does. The E2E wallet held a Verified AI
 * Birthcert saved under the current testnet Verified Agent Cert's cache entry, so these cover both places one can sit: under its
 * own legacy id and under the current one.
 */
describe('testnet: an old AI Birthcert is retired like on mainnet', () => {
  const TESTNET = 'zetrix:testnet'
  // The current testnet Agent Certs, read from the table so these tests follow a template switch.
  const current = (kind: 'basic' | 'verified') => AGENT_CERT_TEMPLATES.find((t) => t.network === 'testnet' && t.kind === kind)!
  const TESTNET_VERIFIED = current('verified').templateId
  const TESTNET_BASIC = current('basic').templateId
  const LEGACY_TESTNET_VERIFIED = 'did:zid:9641ee92552e9bcec672f300b071ff86d340ac78c83c225e95971cab8108fb80'
  const LEGACY_TESTNET_BASIC = 'did:zid:3c0fb79adff08e14e06dcd6e3243205010dd65f533434a3d96c55575d1d3d959'
  const agentCertVerifiedVc = {
    id: 'did:zid:agent-cert-verified',
    validUntil: '2099-01-01T00:00:00Z',
    credentialSubject: { id: 'did:zid:holder', [current('verified').root]: { agentName: 'a', ownerVerified: 'true', evidenceProvider: 'MyDigital ID' } },
  }
  const agentCertBasicVc = { id: 'did:zid:agent-cert-basic', validUntil: '2099-01-01T00:00:00Z', credentialSubject: { id: 'did:zid:holder', [current('basic').root]: { agentName: 'a' } } }
  // The two places the E2E's legacy credential could be: the current Verified entry, and its own legacy entry.
  const legacyPlacements = [
    ['under the current Verified Agent Cert id', TESTNET_VERIFIED],
    ['under its own legacy id', LEGACY_TESTNET_VERIFIED],
  ] as const

  it('pins the testnet legacy ids', () => {
    expect(LEGACY_TESTNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID).toBe(LEGACY_TESTNET_VERIFIED)
    expect(LEGACY_TESTNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID).toBe(LEGACY_TESTNET_BASIC)
  })

  it('refuses a new credential under a testnet legacy id, and nothing else on testnet', () => {
    expect(legacyIssuanceRefusal(LEGACY_TESTNET_VERIFIED.toUpperCase(), TESTNET)).toMatch(/^AI_BIRTHCERT_RETIRED: This is the old Verified template/)
    expect(legacyIssuanceRefusal(` ${LEGACY_TESTNET_BASIC} `, TESTNET)).toMatch(/^AI_BIRTHCERT_RETIRED: This is the old Basic template/)
    for (const id of [TESTNET_VERIFIED, TESTNET_BASIC, undefined]) expect(legacyIssuanceRefusal(id, TESTNET)).toBeUndefined()
    // Mainnet is unchanged: a testnet id means nothing there.
    for (const id of [LEGACY_TESTNET_VERIFIED, LEGACY_TESTNET_BASIC]) expect(legacyIssuanceRefusal(id, 'zetrix:mainnet')).toBeUndefined()
  })

  const finder = (cache: VcCacheStore) => createHeldCredentialFinder({ cache, network: TESTNET, verifiedTemplateId: TESTNET_VERIFIED, now: () => NOW })

  it.each(legacyPlacements)('the held finder does not count a Verified one %s', async (_where, id) => {
    expect(await finder(cacheOf(entry(id, legacyVerifiedVc, 'vc-old')))(VERIFIED_AGENT_CERT)).toBeUndefined()
  })

  it('the held finder does not count a Basic one under the current Basic id', async () => {
    expect(await finder(cacheOf(entry(TESTNET_BASIC, legacyBasicVc, 'vc-old-basic')))('Agent Cert')).toBeUndefined()
  })

  it('the current testnet Verified and Basic Agent Certs are still held', async () => {
    const find = finder(cacheOf(entry(TESTNET_VERIFIED, agentCertVerifiedVc, 'vc-new'), entry(TESTNET_BASIC, agentCertBasicVc, 'vc-basic')))
    expect((await find(VERIFIED_AGENT_CERT))?.vcId).toBe('vc-new')
    expect((await find('Agent Cert'))?.vcId).toBe('vc-basic')
    expect(legacyAiBirthcertKind(agentCertVerifiedVc)).toBeUndefined()
    expect(legacyAiBirthcertKind(agentCertBasicVc)).toBeUndefined()
  })

  function testnetTools(cache: VcCacheStore) {
    const verifyRequest = vi.fn(async () => ({ quote: { asset: 'ZTX', maxAmountRequired: '1', paymentRequired: true } }))
    const createVerificationLink = vi.fn(async () => ({ created: true, link: 'https://link.myid.test/x', referenceId: 'r', message: 'ok' }))
    const stop = async () => {
      throw new Error('stop here')
    }
    const mbi = { applyChallenge: vi.fn(stop), applySettle: vi.fn(), quote: vi.fn(stop) }
    const tools = createTools({
      config: { holderDid: 'did:zid:holder', zetrixAddress: 'ZTX3H', network: TESTNET, agentCertVerifiedTemplateId: TESTNET_VERIFIED },
      cache,
      findHeldCredential: finder(cache),
      queryTokenBalance: vi.fn(async (t: string) => ({ token: t, balance: '100', display: '100 ZTX', decimals: 6 })),
      verifyAgentCert: { request: verifyRequest, check: vi.fn(), clearStuckReceipt: vi.fn() },
      subscribeDeps: { mbi, sign: vi.fn(), pay: vi.fn(), holderDid: 'did:zid:holder', resolveTemplateFields: vi.fn(stop) },
      createVerificationLink,
    } as never)
    return { tools, verifyRequest, createVerificationLink, mbi }
  }

  it.each(legacyPlacements)('credential_preflight: a Verified one %s is not held, and retiredHeld says so', async (_where, id) => {
    const { tools, verifyRequest } = testnetTools(cacheOf(entry(id, legacyVerifiedVc, 'vc-old')))
    const out = (await tools.credential_preflight({ credential: VERIFIED_AGENT_CERT })) as { alreadyHeld?: unknown; retiredHeld?: { vcId?: string; message: string } }
    expect(out.alreadyHeld).toBeUndefined()
    expect(out.retiredHeld?.vcId).toBe('vc-old')
    expect(out.retiredHeld?.message).toMatch(/^AI_BIRTHCERT_RETIRED: .*first issuance/)
    expect(verifyRequest).toHaveBeenCalled()
  })

  it('credential_preflight: the raw testnet legacy Basic id is refused, not quoted', async () => {
    const { tools, mbi } = testnetTools(cacheOf())
    const out = (await tools.credential_preflight({ credential: LEGACY_TESTNET_BASIC })) as { ready: boolean; blockers: string[] }
    expect(out.ready).toBe(false)
    expect(out.blockers[0]).toMatch(/^AI_BIRTHCERT_RETIRED: /)
    expect(mbi.quote).not.toHaveBeenCalled()
  })

  it('subscribe_and_issue refuses the raw testnet legacy Verified id before anything is sent', async () => {
    const { tools, mbi } = testnetTools(cacheOf())
    const out = (await tools.subscribe_and_issue({ templateId: LEGACY_TESTNET_VERIFIED, attributes: { agentName: 'a' } } as never)) as { issued: boolean; reason: string }
    expect(out).toMatchObject({ issued: false, reason: expect.stringMatching(/^AI_BIRTHCERT_RETIRED: /) })
    expect(mbi.quote).not.toHaveBeenCalled()
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
  })

  function verifyDeps(cache: VcCacheStore) {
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
      holderDid: 'did:zid:holder',
      now: () => NOW,
      sessionStore: { get: vi.fn(async () => null), set: vi.fn(), clear: vi.fn() },
      cache,
      verifiedTemplateId: TESTNET_VERIFIED,
      network: TESTNET,
    }
    return { deps, ssivc, pay }
  }

  it('request_agent_cert_verification: one under the current Verified id does not stop a new request', async () => {
    const { deps, ssivc } = verifyDeps(cacheOf(entry(TESTNET_VERIFIED, legacyVerifiedVc, 'vc-old')))
    const out = (await requestAgentCertVerification(deps as never, { agentName: 'bot' } as never).catch(() => ({}))) as { existingVerifiedVc?: unknown }
    expect(out.existingVerifiedVc).toBeUndefined()
    expect(Object.values(ssivc).some((fn) => fn.mock.calls.length > 0)).toBe(true)
  })

  it('request_agent_cert_verification: a dry run with replacing: true is priced as a first issuance', async () => {
    const { deps, ssivc } = verifyDeps(cacheOf(entry(TESTNET_VERIFIED, legacyVerifiedVc, 'vc-old')))
    await requestAgentCertVerification(deps as never, { agentName: 'bot', dryRun: true, replacing: true } as never)
    expect(ssivc.quoteSession).toHaveBeenCalled()
    expect(ssivc.quoteSession).not.toHaveBeenCalledWith(expect.objectContaining({ replacing: true }))
  })

  it('request_agent_cert_verification: a held testnet Verified Agent Cert still stops a new request', async () => {
    const { deps, pay } = verifyDeps(cacheOf(entry(TESTNET_VERIFIED, agentCertVerifiedVc, 'vc-new')))
    const out = (await requestAgentCertVerification(deps as never, { agentName: 'bot' } as never)) as { existingVerifiedVc?: { vcId: string } }
    expect(out.existingVerifiedVc?.vcId).toBe('vc-new')
    expect(pay).not.toHaveBeenCalled()
  })

  it.each(legacyPlacements)('prove_identity: a Verified one %s → AI_BIRTHCERT_RETIRED', async (_where, id) => {
    const err = await refusal(selectPresentableCredential({ cache: cacheOf(entry(id, legacyVerifiedVc)), verifiedTemplateId: TESTNET_VERIFIED, now: NOW }))
    expect(err.code).toBe('AI_BIRTHCERT_RETIRED')
    expect(err.message).toMatch(/request_agent_cert_verification/)
  })

  it('prove_identity: a DCQL query for the current Verified id, answered only by an old one → AI_BIRTHCERT_RETIRED', async () => {
    const err = await refusal(
      selectPresentableCredentials({
        cache: cacheOf(entry(TESTNET_VERIFIED, legacyVerifiedVc)),
        verifiedTemplateId: TESTNET_VERIFIED,
        presentableTemplateIds: [TESTNET_VERIFIED],
        credentialQuery: { credentials: [{ id: TESTNET_VERIFIED }] },
        now: NOW,
      }),
    )
    expect(err.code).toBe('AI_BIRTHCERT_RETIRED')
  })

  it('prove_identity: the current testnet Verified Agent Cert is still presented', async () => {
    const out = await selectPresentableCredential({ cache: cacheOf(entry(TESTNET_VERIFIED, agentCertVerifiedVc)), verifiedTemplateId: TESTNET_VERIFIED, now: NOW })
    expect(out.vc).toBe(agentCertVerifiedVc)
  })

  it.each([
    ...legacyPlacements.map(([where, id]) => [`verified, ${where}`, { credential: 'verified' as const }, entry(id, legacyVerifiedVc)] as const),
    ['nothing named', {}, entry(TESTNET_VERIFIED, legacyVerifiedVc)] as const,
    ['basic', { credential: 'basic' as const }, entry(TESTNET_BASIC, legacyBasicVc)] as const,
  ])('create_verification_qr (%s): an old one held → AI_BIRTHCERT_RETIRED, nothing presented', async (_case, input, held) => {
    const { tools, createVerificationLink } = testnetTools(cacheOf(held))
    const out = await tools.create_verification_qr(input)
    expect(out).toMatchObject({ created: false, reason: expect.stringMatching(/^AI_BIRTHCERT_RETIRED: .*no longer accepted/) })
    expect(createVerificationLink).not.toHaveBeenCalled()
  })

  it('create_verification_qr refuses one passed as vc on testnet', async () => {
    const { tools, createVerificationLink } = testnetTools(cacheOf())
    expect(await tools.create_verification_qr({ vc: legacyVerifiedVc })).toMatchObject({ created: false, reason: expect.stringMatching(/^AI_BIRTHCERT_RETIRED: /) })
    expect(createVerificationLink).not.toHaveBeenCalled()
  })

  it('create_verification_qr still presents the current testnet Verified Agent Cert', async () => {
    const { tools, createVerificationLink } = testnetTools(cacheOf(entry(TESTNET_VERIFIED, agentCertVerifiedVc)))
    await tools.create_verification_qr({ credential: 'verified' })
    expect(createVerificationLink).toHaveBeenCalled()
  })
})

describe('a legacy AI Birthcert under a current Agent Cert id is not held', () => {
  const current = (kind: 'basic' | 'verified') => AGENT_CERT_TEMPLATES.find((t) => t.network === 'testnet' && t.kind === kind)!

  it('subscribe_and_issue does not reuse a valid one under the current Basic id; it goes on to issue a new one', async () => {
    const stop = async () => {
      throw new Error('stop here')
    }
    const mbi = { applyChallenge: vi.fn(stop), applySettle: vi.fn(), quote: vi.fn(stop) }
    const cache = { get: vi.fn(async () => entry(current('basic').templateId, legacyBasicVc, 'vc-old-basic')), set: vi.fn(), remove: vi.fn(), list: vi.fn() }
    const out = await subscribeAndIssue(
      { mbi, sign: vi.fn(), pay: vi.fn(), holderDid: 'did:zid:holder', cache } as never,
      { templateId: current('basic').templateId, attributes: { agentName: 'a' } } as never,
    ).catch((err: Error) => ({ thrown: err.message }))
    expect(cache.get).toHaveBeenCalledWith(current('basic').templateId)
    expect(out).not.toMatchObject({ fromCache: true })
    expect(out).not.toMatchObject({ alreadyHeld: true })
    expect(out).not.toMatchObject({ vcId: 'vc-old-basic' })
  })

  it('listHeldVerifiedCerts does not count one under the current Verified id', async () => {
    const pairs = { list: async () => [] } as unknown as Parameters<typeof listHeldVerifiedCerts>[0]
    const verified = current('verified').templateId
    expect(await listHeldVerifiedCerts(pairs, cacheOf(entry(verified, legacyVerifiedVc, 'vc-old')), verified)).toEqual([])
    const agentCertVc = { id: 'did:zid:new', credentialSubject: { id: 'did:zid:holder', [current('verified').root]: { agentName: 'a' } } }
    expect((await listHeldVerifiedCerts(pairs, cacheOf(entry(verified, agentCertVc, 'vc-new')), verified)).map((c) => c.vcId)).toEqual(['vc-new'])
  })
})
