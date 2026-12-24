import { describe, it, expect } from 'vitest'
import type { CachedVc, VcCacheStore } from '../clients/vc-cache'
import { selectPresentableCredential, selectPresentableCredentials, isVerifiedAgentCert } from '../orchestrator/present-credential'
import { ProveRefusal, type ProveRefusalCode } from '../orchestrator/prove-refusal'

const VERIFIED = 'tpl-verified'
const BASIC = 'tpl-basic'
const NOW = new Date('2026-11-25T00:00:00Z')

const verifiedVc = (validUntil = '2027-09-28T00:00:00Z') => ({
  id: 'did:zid:verified',
  validUntil,
  credentialSubject: { id: 'did:zid:holder', '(azw)VerifiedAgentCert': { agentName: 'a', ownerVerified: 'true' } },
})
const basicVc = () => ({
  id: 'did:zid:basic',
  validUntil: '2027-09-28T00:00:00Z',
  credentialSubject: { id: 'did:zid:holder', '(azw)BasicAgentCert': { agentName: 'a' } },
})

const entry = (templateId: string, vc: unknown, validUntil?: string): CachedVc => ({
  templateId,
  vc,
  issuedAt: '2026-01-01T00:00:00Z',
  validUntil,
})

const cacheOf = (...entries: CachedVc[]): VcCacheStore => ({
  get: async (id) => entries.find((e) => e.templateId === id) ?? null,
  set: async () => {},
  remove: async () => {},
  list: async () => entries,
})

async function refusalOf(p: Promise<unknown>): Promise<ProveRefusalCode> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(ProveRefusal)
    return (err as ProveRefusal).code
  }
  throw new Error('expected a refusal, but the call succeeded')
}

describe('selectPresentableCredential — from the cache', () => {
  it('returns the Verified credential when Basic and Verified are both cached', async () => {
    const v = verifiedVc()
    const cache = cacheOf(entry(BASIC, basicVc(), '2027-09-28T00:00:00Z'), entry(VERIFIED, v, '2027-09-28T00:00:00Z'))
    const out = await selectPresentableCredential({ cache, verifiedTemplateId: VERIFIED, now: NOW })
    expect(out).toEqual({ vc: v, source: 'cache' })
  })

  it('CREDENTIAL_NOT_HELD when only a Basic birthcert is cached', async () => {
    const cache = cacheOf(entry(BASIC, basicVc(), '2027-09-28T00:00:00Z'))
    expect(await refusalOf(selectPresentableCredential({ cache, verifiedTemplateId: VERIFIED, now: NOW }))).toBe('CREDENTIAL_NOT_HELD')
  })

  it('CREDENTIAL_NOT_HELD when the cache is empty', async () => {
    expect(await refusalOf(selectPresentableCredential({ cache: cacheOf(), verifiedTemplateId: VERIFIED, now: NOW }))).toBe('CREDENTIAL_NOT_HELD')
  })

  it('CREDENTIAL_EXPIRED when the Verified entry\'s validUntil is before now, even with a valid Basic cached', async () => {
    const cache = cacheOf(
      entry(BASIC, basicVc(), '2027-09-28T00:00:00Z'),
      entry(VERIFIED, verifiedVc('2026-01-01T00:00:00Z'), '2026-01-01T00:00:00Z'),
    )
    expect(await refusalOf(selectPresentableCredential({ cache, verifiedTemplateId: VERIFIED, now: NOW }))).toBe('CREDENTIAL_EXPIRED')
  })

  it('CREDENTIAL_EXPIRED when validUntil is malformed', async () => {
    const cache = cacheOf(entry(VERIFIED, verifiedVc('not-a-date'), 'not-a-date'))
    expect(await refusalOf(selectPresentableCredential({ cache, verifiedTemplateId: VERIFIED, now: NOW }))).toBe('CREDENTIAL_EXPIRED')
  })

  it('the not-held message tells the agent how to get one and names no host', async () => {
    try {
      await selectPresentableCredential({ cache: cacheOf(), verifiedTemplateId: VERIFIED, now: NOW })
      throw new Error('expected a refusal')
    } catch (err) {
      expect((err as Error).message).toMatch(/Verified Agent Cert/)
      expect((err as Error).message).toMatch(/subscribe_and_issue/)
      expect((err as Error).message).not.toMatch(/https?:\/\//)
    }
  })
})

describe('selectPresentableCredential — an explicit vc', () => {
  it('explicit vc without ownerVerified === "true" → CREDENTIAL_NOT_HELD', async () => {
    expect(
      await refusalOf(selectPresentableCredential({ cache: cacheOf(), verifiedTemplateId: VERIFIED, explicitVc: basicVc(), now: NOW })),
    ).toBe('CREDENTIAL_NOT_HELD')
  })

  it('explicit expired vc → CREDENTIAL_EXPIRED', async () => {
    const vc = verifiedVc('2026-01-01T00:00:00Z')
    expect(await refusalOf(selectPresentableCredential({ cache: cacheOf(), verifiedTemplateId: VERIFIED, explicitVc: vc, now: NOW }))).toBe(
      'CREDENTIAL_EXPIRED',
    )
  })

  it('explicit vc with an unparseable validUntil → CREDENTIAL_EXPIRED', async () => {
    const vc = verifiedVc('soon')
    expect(await refusalOf(selectPresentableCredential({ cache: cacheOf(), verifiedTemplateId: VERIFIED, explicitVc: vc, now: NOW }))).toBe(
      'CREDENTIAL_EXPIRED',
    )
  })

  it('explicit valid Verified vc is returned with source \'explicit\'', async () => {
    const vc = verifiedVc()
    const out = await selectPresentableCredential({ cache: cacheOf(), verifiedTemplateId: VERIFIED, explicitVc: vc, now: NOW })
    expect(out).toEqual({ vc, source: 'explicit' })
  })
})

describe('isVerifiedAgentCert', () => {
  it('is true only for ownerVerified === "true"', () => {
    expect(isVerifiedAgentCert(verifiedVc())).toBe(true)
    expect(isVerifiedAgentCert(basicVc())).toBe(false)
    expect(isVerifiedAgentCert({ credentialSubject: { 'verifiedAgentCert1.0.0': { ownerVerified: true } } })).toBe(false)
    expect(isVerifiedAgentCert(null)).toBe(false)
  })

  it('accepts the Verified Agent Cert root (testnet)', () => {
    expect(isVerifiedAgentCert({ credentialSubject: { '(azw)VerifiedAgentCert': { ownerVerified: 'true' } } })).toBe(true)
    expect(isVerifiedAgentCert({ credentialSubject: { '(azw)VerifiedAgentCert': { ownerVerified: true } } })).toBe(false)
    expect(isVerifiedAgentCert({ credentialSubject: { '(azw)VerifiedAgentCert': { ownerVerified: 'false' } } })).toBe(false)
  })

  it('accepts the Verified Agent Cert root (mainnet)', () => {
    expect(isVerifiedAgentCert({ credentialSubject: { 'verifiedAgentCert1.0.0': { ownerVerified: 'true' } } })).toBe(true)
    expect(isVerifiedAgentCert({ credentialSubject: { 'verifiedAgentCert1.0.0': { ownerVerified: 'false' } } })).toBe(false)
  })

  it('refuses the legacy Verified AI Birthcert root', () => {
    expect(isVerifiedAgentCert({ credentialSubject: { verifiedAiBirthcert: { ownerVerified: 'true' } } })).toBe(false)
  })

  it('never accepts a Basic root, whatever it carries', () => {
    expect(isVerifiedAgentCert({ credentialSubject: { '(azw)BasicAgentCert': { agentName: 'a', ownerVerified: 'true' } } })).toBe(false)
    expect(isVerifiedAgentCert({ credentialSubject: { 'basicAgentCert1.0.0': { agentName: 'a', ownerVerified: 'true' } } })).toBe(false)
    expect(isVerifiedAgentCert({ credentialSubject: { '(azw)VerifiedAgentCert': null, 'verifiedAgentCert1.0.0': 'true' } })).toBe(false)
  })
})

describe('selectPresentableCredentials', () => {
  const q = (...ids: string[]) => ({ credentials: ids.map((id) => ({ id })) })
  const both = [VERIFIED, BASIC]

  it('one verified entry → one credential with queryId', async () => {
    const v = verifiedVc()
    const out = await selectPresentableCredentials({
      cache: cacheOf(entry(VERIFIED, v, '2027-09-28T00:00:00Z')),
      verifiedTemplateId: VERIFIED,
      presentableTemplateIds: both,
      credentialQuery: q(VERIFIED),
      now: NOW,
    })
    expect(out).toEqual([{ queryId: VERIFIED, entry: { id: VERIFIED }, vc: v }])
  })

  it('basic-or-verified sets, verified cached → verified only', async () => {
    const v = verifiedVc()
    const out = await selectPresentableCredentials({
      cache: cacheOf(entry(VERIFIED, v, '2027-09-28T00:00:00Z')),
      verifiedTemplateId: VERIFIED,
      presentableTemplateIds: both,
      credentialQuery: { ...q(BASIC, VERIFIED), credential_sets: [{ options: [[VERIFIED], [BASIC]] }] },
      now: NOW,
    })
    expect(out.map((o) => o.queryId)).toEqual([VERIFIED])
  })

  it('two required entries, one not presentable → CREDENTIAL_NOT_HELD naming it, no partial result', async () => {
    const p = selectPresentableCredentials({
      cache: cacheOf(entry(VERIFIED, verifiedVc(), '2027-09-28T00:00:00Z')),
      verifiedTemplateId: VERIFIED,
      presentableTemplateIds: [VERIFIED],
      credentialQuery: q(VERIFIED, 'tpl-other'),
      now: NOW,
    })
    await expect(p).rejects.toMatchObject({ code: 'CREDENTIAL_NOT_HELD', message: expect.stringContaining('tpl-other') })
  })

  it('a required set with no options → CREDENTIAL_NOT_HELD, never an empty list', async () => {
    const p = selectPresentableCredentials({
      cache: cacheOf(),
      verifiedTemplateId: VERIFIED,
      presentableTemplateIds: both,
      credentialQuery: { ...q(VERIFIED), credential_sets: [{ options: [] }] },
      now: NOW,
    })
    expect(await refusalOf(p)).toBe('CREDENTIAL_NOT_HELD')
  })

  it('query without credentials → same result as selectPresentableCredential', async () => {
    const v = verifiedVc()
    const cache = cacheOf(entry(VERIFIED, v, '2027-09-28T00:00:00Z'))
    const out = await selectPresentableCredentials({
      cache,
      verifiedTemplateId: VERIFIED,
      presentableTemplateIds: both,
      credentialQuery: undefined,
      now: NOW,
    })
    const single = await selectPresentableCredential({ cache, verifiedTemplateId: VERIFIED, now: NOW })
    expect(out).toEqual([{ vc: single.vc }])
  })

  it('explicit vc answers the verified entry', async () => {
    const vc = verifiedVc()
    const out = await selectPresentableCredentials({
      cache: cacheOf(),
      verifiedTemplateId: VERIFIED,
      presentableTemplateIds: both,
      credentialQuery: q(VERIFIED),
      explicitVc: vc,
      now: NOW,
    })
    expect(out).toEqual([{ queryId: VERIFIED, entry: { id: VERIFIED }, vc }])
  })

  it('explicit vc does not answer another entry', async () => {
    const p = selectPresentableCredentials({
      cache: cacheOf(),
      verifiedTemplateId: VERIFIED,
      presentableTemplateIds: both,
      credentialQuery: q(BASIC),
      explicitVc: verifiedVc(),
      now: NOW,
    })
    expect(await refusalOf(p)).toBe('CREDENTIAL_NOT_HELD')
  })

  it('expired cached credential → CREDENTIAL_EXPIRED', async () => {
    const p = selectPresentableCredentials({
      cache: cacheOf(entry(VERIFIED, verifiedVc('2026-01-01T00:00:00Z'), '2026-01-01T00:00:00Z')),
      verifiedTemplateId: VERIFIED,
      presentableTemplateIds: both,
      credentialQuery: q(VERIFIED),
      now: NOW,
    })
    expect(await refusalOf(p)).toBe('CREDENTIAL_EXPIRED')
  })

  it('an expired non-Verified entry is named by its template id, not as the Verified Agent Cert', async () => {
    const p = selectPresentableCredentials({
      cache: cacheOf(entry(VERIFIED, verifiedVc(), '2027-09-28T00:00:00Z'), entry(BASIC, basicVc(), '2026-01-01T00:00:00Z')),
      verifiedTemplateId: VERIFIED,
      presentableTemplateIds: both,
      credentialQuery: { credentials: [{ id: VERIFIED, format: 'ldp_vc' }, { id: BASIC, format: 'ldp_vc' }] },
      now: NOW,
    })
    const err = (await p.catch((e: unknown) => e)) as ProveRefusal
    expect(err.code).toBe('CREDENTIAL_EXPIRED')
    expect(err.message).toContain(BASIC)
    expect(err.message).not.toMatch(/Verified Agent Cert/)
  })

  it('two required entries both cached → two credentials, each with its own queryId and vc', async () => {
    const v = verifiedVc()
    const b = basicVc()
    const out = await selectPresentableCredentials({
      cache: cacheOf(entry(VERIFIED, v, '2027-09-28T00:00:00Z'), entry(BASIC, b, '2027-09-28T00:00:00Z')),
      verifiedTemplateId: VERIFIED,
      presentableTemplateIds: both,
      credentialQuery: q(VERIFIED, BASIC),
      now: NOW,
    })
    expect(out).toEqual([
      { queryId: VERIFIED, entry: { id: VERIFIED }, vc: v },
      { queryId: BASIC, entry: { id: BASIC }, vc: b },
    ])
  })

  it('explicit vc routes to the verified entry while the other entry comes from the cache', async () => {
    const v = verifiedVc()
    const b = basicVc()
    const out = await selectPresentableCredentials({
      cache: cacheOf(entry(BASIC, b, '2027-09-28T00:00:00Z')),
      verifiedTemplateId: VERIFIED,
      presentableTemplateIds: both,
      credentialQuery: q(VERIFIED, BASIC),
      explicitVc: v,
      now: NOW,
    })
    expect(out.map((o) => [o.queryId, o.vc])).toEqual([
      [VERIFIED, v],
      [BASIC, b],
    ])
  })
})
