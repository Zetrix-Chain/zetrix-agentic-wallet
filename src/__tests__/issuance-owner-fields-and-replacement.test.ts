/**
 * The Verified AI Birthcert request:
 * - the owner fields the credential service sets (ownerType, ownerVerified, evidenceAssuranceLevel) are SSIVC's to set,
 *   never the agent's, so a call that tries to set them is refused, and the wallet never sends them;
 * - a request that replaces a held cert says so: `replacing: true` on the quote and on the session request;
 * - a held cert is never replaced without asking the owner first, whether it is still valid or has already expired, and
 *   the question names the cert.
 */
import { describe, it, expect, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { requestAiBirthcertVerification, checkAiBirthcertVerification } from '../orchestrator/verify-ai-birthcert'
import { credentialPreflight, VERIFIED_AI_BIRTHCERT } from '../orchestrator/preflight'
import { subscribeAndIssue } from '../orchestrator/subscribe'
import { canonicalizeJson } from '../canonical-json'
import { orderAccepts } from '../accept-selection'
import { quoteOf } from '../price-confirmation'
import { confirmedInput, subscribeBindingFor, verificationBindingFor } from './helpers/confirmed-quote'

const SAMPLE_ACCEPT = { scheme: 'exact', network: 'zetrix:testnet', asset: 'ZTX', payTo: 'ZTX3Pay', maxAmountRequired: '1000', extra: [] }
const FREE_SESSION = { sessionId: 's-free', verificationUrl: 'https://zvg.test/verify/free', expiresAt: '2026-08-17T09:30:00+00:00' }

const VALID_HELD = { templateId: 'did:zid:verified-template', vc: {}, vcId: 'did:zid:held-valid', issuedAt: '2026-01-01T00:00:00Z', validUntil: '2027-01-01T00:00:00Z' }
const EXPIRED_HELD = { templateId: 'did:zid:verified-template', vc: {}, vcId: 'did:zid:held-expired', issuedAt: '2025-01-01T00:00:00Z', validUntil: '2026-01-01T00:00:00Z' }

function makeDeps(opts: { held?: unknown; freeQuote?: boolean } = {}) {
  const createSessionChallenge = vi.fn().mockResolvedValue({ x402Version: 2, accepts: [SAMPLE_ACCEPT] })
  const createSessionSettle = vi.fn().mockResolvedValue({
    session: { sessionId: 's-1', verificationUrl: 'https://zvg.test/verify/tok', expiresAt: '2026-08-17T09:30:00+00:00' },
    paymentReceipt: 'receipt-1',
  })
  const createSessionWithReceipt = vi.fn().mockResolvedValue({
    session: { sessionId: 's-2', verificationUrl: 'https://zvg.test/verify/tok2', expiresAt: '2026-08-17T10:00:00+00:00' },
    paymentReceipt: 'receipt-1',
  })
  const getSession = vi.fn().mockResolvedValue({ sessionId: 's-1', status: 'pending', expiresAt: '2026-08-17T09:30:00+00:00' })
  const quoteSession = vi.fn(async () => ({ paymentRequired: false, accepts: [SAMPLE_ACCEPT] }))
  const startSession = vi.fn(async () => ({ kind: 'created', session: FREE_SESSION }))
  const signHexBlob = vi.fn().mockResolvedValue({ signBlob: 'sig-hex', publicKey: 'b001pk' })
  const pay = vi.fn().mockResolvedValue('BASE64PAYMENT')
  const stored: { value: Record<string, unknown> | null } = { value: null }
  const sessionStore = {
    get: vi.fn().mockImplementation(async () => stored.value),
    set: vi.fn().mockImplementation(async (s: Record<string, unknown>) => { stored.value = s }),
    clear: vi.fn().mockImplementation(async () => { stored.value = null }),
  }
  const ssivc = opts.freeQuote
    ? { createSessionChallenge, createSessionSettle, createSessionWithReceipt, getSession, quoteSession, startSession }
    : { createSessionChallenge, createSessionSettle, createSessionWithReceipt, getSession }
  const deps = {
    ssivc,
    signHexBlob,
    messageSigner: vi.fn().mockResolvedValue({ signBlob: 'sig', publicKey: 'b001pk' }),
    mbi: { downloadVcs: vi.fn().mockResolvedValue([]) },
    pay,
    publicKeyHex: 'b001abec8ba07df4359362f9d2337d3dad3a85a1ae060d7d4e2e2c792106d54cc815344f524b',
    address: 'ZTX3F7fCN3zDga7qPxwxfpRRXiVa2pDdGCgxw',
    holderDid: 'did:zid:owner123',
    now: () => new Date('2026-08-17T09:00:00.000Z'),
    sessionStore,
    verifiedTemplateId: 'did:zid:verified-template',
    cache: { get: vi.fn().mockResolvedValue(opts.held ?? null), set: vi.fn(), list: vi.fn() },
    quarantine: {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn(),
      filePathFor: vi.fn((vcId: string) => `/state/${vcId}.json`),
      withLock: vi.fn((_vcId: string, fn: () => Promise<unknown>) => fn()),
    },
  }
  return { deps, createSessionChallenge, createSessionSettle, createSessionWithReceipt, quoteSession, startSession, signHexBlob, pay, stored }
}

const run = (deps: unknown, input: Record<string, unknown>) =>
  requestAiBirthcertVerification(deps as never, input as never) as Promise<Record<string, any>>

/** A call with the price already agreed, so it reaches the payment it is about. */
const runConfirmed = (deps: unknown, input: Record<string, unknown>) => {
  const confirm = quoteOf(orderAccepts([SAMPLE_ACCEPT] as never[], 'sponsored')[0] as never)
  const i = { ...input, confirm }
  return requestAiBirthcertVerification(deps as never, confirmedInput(i, verificationBindingFor(i)) as never) as Promise<Record<string, any>>
}

const bodyOf = (fn: { mock: { calls: unknown[][] } }, call = 0) => fn.mock.calls[call][0] as Record<string, unknown>

describe('ownerType, ownerVerified and evidenceAssuranceLevel are set by SSIVC, never by the agent', () => {
  it.each([
    ['ownerVerified', 'true'],
    ['ownerVerified', 'false'],
    ['evidenceAssuranceLevel', 'high'],
  ])('a call that passes %s=%j is refused, and nothing is quoted, paid or started', async (field, value) => {
    const { deps, createSessionChallenge, pay, signHexBlob } = makeDeps()

    const out = await runConfirmed(deps, { agentName: 'Procurement Assistant', [field]: value })

    expect(out.error).toMatch(new RegExp(field))
    expect(out.error).toMatch(/identity check/)
    expect(out.nextStep).toBe('follow_message')
    expect(createSessionChallenge).not.toHaveBeenCalled()
    expect(signHexBlob).not.toHaveBeenCalled()
    expect(pay).not.toHaveBeenCalled()
  })

  it('is refused on a dry run too, so a price is never read for a request that would be refused', async () => {
    const { deps, quoteSession } = makeDeps({ freeQuote: true })

    const out = await run(deps, { agentName: 'x', dryRun: true, ownerVerified: 'true', evidenceAssuranceLevel: 'high' })

    expect(out.error).toMatch(/ownerVerified/)
    expect(out.error).toMatch(/evidenceAssuranceLevel/)
    expect(quoteSession).not.toHaveBeenCalled()
  })

  // Product owner decision (2026-12-03): the issuer sets ownerType, so the agent may not pass it at all, whatever the value.
  it.each(['Individual', 'Organization', ''])('ownerType=%j is refused, and nothing is quoted, paid or started', async (value) => {
    const { deps, createSessionChallenge, pay, signHexBlob, quoteSession } = makeDeps()

    const out = await runConfirmed(deps, { agentName: 'Procurement Assistant', ownerType: value })

    expect(out.error).toMatch(/^ownerType cannot be set by the agent/)
    expect(out.error).toMatch(/SSIVC/)
    expect(out.error).toMatch(/Nothing was quoted, paid or started/)
    expect(out.error).toMatch(/again without it\./)
    expect(out.nextStep).toBe('follow_message')
    expect(quoteSession).not.toHaveBeenCalled()
    expect(createSessionChallenge).not.toHaveBeenCalled()
    expect(signHexBlob).not.toHaveBeenCalled()
    expect(pay).not.toHaveBeenCalled()
  })

  it('ownerType is refused on a dry run too, and the error names every field passed', async () => {
    const { deps, quoteSession } = makeDeps({ freeQuote: true })

    const out = await run(deps, { agentName: 'x', dryRun: true, ownerType: 'Individual', ownerVerified: 'true' })

    expect(out.error).toMatch(/^ownerType and ownerVerified cannot be set by the agent/)
    expect(out.error).toMatch(/again without them\./)
    expect(out.error).not.toMatch(/evidenceAssuranceLevel cannot/)
    expect(quoteSession).not.toHaveBeenCalled()
  })

  it('the one field the agent may still supply (agentPurpose) is sent and signed, and no owner field is', async () => {
    const { deps, createSessionChallenge, signHexBlob } = makeDeps()

    await runConfirmed(deps, { agentName: 'Procurement Assistant', agentPurpose: 'Settle invoices' })

    const body = bodyOf(createSessionChallenge)
    expect(body).toMatchObject({ agentPurpose: 'Settle invoices' })
    expect(body).not.toHaveProperty('ownerType')
    expect(body).not.toHaveProperty('ownerVerified')
    expect(body).not.toHaveProperty('evidenceAssuranceLevel')
    const { signedData: _s, ...fields } = body
    expect(signHexBlob).toHaveBeenCalledWith(createHash('sha256').update(canonicalizeJson(fields), 'utf8').digest('hex'))
  })

  it('a stored record written before this change never puts them back on a replayed request', async () => {
    const { deps, createSessionWithReceipt, stored, pay } = makeDeps()
    // A settled receipt whose session never started, saved by an older wallet with the fields the agent used to send.
    stored.value = {
      sessionId: '', agentName: 'Procurement Assistant', createdAt: '2026-08-17T08:00:00Z', verificationUrl: '',
      paymentReceipt: 'receipt-old', holderDid: 'did:zid:owner123',
      agentPurpose: 'Settle invoices', ownerType: 'Individual', ownerVerified: 'true', evidenceAssuranceLevel: 'high',
    }

    await checkAiBirthcertVerification(deps as never)

    expect(pay).not.toHaveBeenCalled()
    const body = bodyOf(createSessionWithReceipt)
    expect(body.agentPurpose).toBe('Settle invoices')
    expect(body).not.toHaveProperty('ownerType')
    expect(body).not.toHaveProperty('ownerVerified')
    expect(body).not.toHaveProperty('evidenceAssuranceLevel')
  })
})

describe('a held cert is replaced only after the owner agrees, valid or expired', () => {
  it('a still-valid cert: nothing is paid, and the question names the cert', async () => {
    const { deps, pay, createSessionChallenge } = makeDeps({ held: VALID_HELD })

    const out = await runConfirmed(deps, { agentName: 'Procurement Assistant' })

    expect(pay).not.toHaveBeenCalled()
    expect(createSessionChallenge).not.toHaveBeenCalled()
    expect(out.existingVerifiedVc).toEqual({ vcId: 'did:zid:held-valid', validUntil: '2027-01-01T00:00:00Z' })
    expect(out.nextStep).toBe('ask_user_whether_to_replace')
    expect(out.askUser).toContain('did:zid:held-valid')
    expect(out.askUser).toMatch(/replace it\?$/)
  })

  it('an expired cert: nothing is paid either, and the question names the cert and says it expired', async () => {
    const { deps, pay, createSessionChallenge } = makeDeps({ held: EXPIRED_HELD })

    const out = await runConfirmed(deps, { agentName: 'Procurement Assistant' })

    expect(pay).not.toHaveBeenCalled()
    expect(createSessionChallenge).not.toHaveBeenCalled()
    expect(out.sessionId).toBeUndefined()
    expect(out.existingVerifiedVc).toEqual({ vcId: 'did:zid:held-expired', validUntil: '2026-01-01T00:00:00Z', expired: true })
    expect(out.nextStep).toBe('ask_user_whether_to_replace')
    expect(out.askUser).toContain('did:zid:held-expired')
    expect(out.askUser).toMatch(/expired/)
    expect(out.message).toMatch(/confirmReplaceExistingVc set to exactly "did:zid:held-expired"/)
  })

  it('an expired cert with a mismatched confirmation is still not replaced', async () => {
    const { deps, pay } = makeDeps({ held: EXPIRED_HELD })

    const out = await runConfirmed(deps, { agentName: 'Procurement Assistant', confirmReplaceExistingVc: 'did:zid:other' })

    expect(pay).not.toHaveBeenCalled()
    expect(out.existingVerifiedVc).toMatchObject({ vcId: 'did:zid:held-expired', expired: true })
  })

  it('an expired cert the owner agreed to replace: pays, names the replaced cert, and marks the request as a replacement', async () => {
    const { deps, pay, createSessionChallenge, createSessionSettle } = makeDeps({ held: EXPIRED_HELD })

    const out = await runConfirmed(deps, { agentName: 'Procurement Assistant', confirmReplaceExistingVc: 'did:zid:held-expired' })

    expect(pay).toHaveBeenCalledTimes(1)
    expect(out.sessionId).toBe('s-1')
    expect(out.replacedExpiredVc).toEqual({ vcId: 'did:zid:held-expired', validUntil: '2026-01-01T00:00:00Z' })
    expect(bodyOf(createSessionChallenge).replacing).toBe(true)
    expect(bodyOf(createSessionSettle).replacing).toBe(true)
  })

  it('an issued-but-uncached cert that has expired also asks first', async () => {
    const { deps, pay, stored } = makeDeps()
    stored.value = { sessionId: 's-prior', agentName: 'Old', createdAt: '2026-01-01T00:00:00Z', verificationUrl: 'u', paymentReceipt: 'r', holderDid: 'did:zid:owner123' }
    ;(deps.ssivc.getSession as ReturnType<typeof vi.fn>).mockResolvedValue({ sessionId: 's-prior', status: 'issued', expiresAt: '2026-01-01T00:30:00Z', vcId: 'did:zid:issued-expired' })
    deps.mbi.downloadVcs.mockResolvedValue([{ vc: { id: 'did:zid:issued-expired', credentialSubject: { id: 'did:zid:owner123' }, validUntil: '2026-01-01T00:00:00Z' } }])

    const out = await runConfirmed(deps, { agentName: 'Procurement Assistant' })

    expect(pay).not.toHaveBeenCalled()
    expect(out.existingVerifiedVc).toMatchObject({ vcId: 'did:zid:issued-expired', expired: true })
    expect(out.askUser).toContain('did:zid:issued-expired')
  })
})

describe('a replacement says so: replacing=true on the quote and the session request', () => {
  it('a valid cert the owner agreed to replace: the paid session request carries replacing=true, signed', async () => {
    const { deps, createSessionChallenge, createSessionSettle, signHexBlob } = makeDeps({ held: VALID_HELD })

    const out = await runConfirmed(deps, { agentName: 'Procurement Assistant', confirmReplaceExistingVc: 'did:zid:held-valid' })

    expect(out.sessionId).toBe('s-1')
    const body = bodyOf(createSessionChallenge)
    expect(body.replacing).toBe(true)
    expect(bodyOf(createSessionSettle).replacing).toBe(true)
    const { signedData: _s, ...fields } = body
    expect(signHexBlob).toHaveBeenCalledWith(createHash('sha256').update(canonicalizeJson(fields), 'utf8').digest('hex'))
  })

  it('the price stop before a replacement is read with replacing=true too', async () => {
    const { deps, createSessionChallenge, pay } = makeDeps({ held: VALID_HELD })

    const out = await run(deps, { agentName: 'Procurement Assistant', confirmReplaceExistingVc: 'did:zid:held-valid' })

    expect(out.needsConfirmation).toBe(true)
    expect(pay).not.toHaveBeenCalled()
    expect(bodyOf(createSessionChallenge).replacing).toBe(true)
  })

  it('SSIVC\'s quote and the free session request both carry replacing=true', async () => {
    const { deps, quoteSession, startSession } = makeDeps({ held: VALID_HELD, freeQuote: true })

    const out = await run(deps, { agentName: 'Procurement Assistant', confirmReplaceExistingVc: 'did:zid:held-valid' })

    expect(out.sessionId).toBe('s-free')
    expect(bodyOf(quoteSession as never).replacing).toBe(true)
    expect(bodyOf(startSession as never).replacing).toBe(true)
  })

  it('the replacing flag is kept with the session, so a replayed receipt is still a replacement', async () => {
    const { deps, stored } = makeDeps({ held: VALID_HELD, freeQuote: true })

    await run(deps, { agentName: 'Procurement Assistant', confirmReplaceExistingVc: 'did:zid:held-valid' })

    expect(stored.value?.replacing).toBe(true)
  })

  it('a request that replaces nothing does not carry replacing, even when the agent passes it', async () => {
    const { deps, quoteSession, startSession } = makeDeps({ freeQuote: true })

    await run(deps, { agentName: 'Procurement Assistant', replacing: true })

    expect(bodyOf(quoteSession as never)).not.toHaveProperty('replacing')
    expect(bodyOf(startSession as never)).not.toHaveProperty('replacing')
  })

  it('a dry run for a replacement (preflight with replacing: true) is quoted with replacing=true', async () => {
    const { deps, quoteSession } = makeDeps({ freeQuote: true, held: VALID_HELD })

    await run(deps, { agentName: 'x', dryRun: true, replacing: true })

    const body = bodyOf(quoteSession as never)
    expect(body.replacing).toBe(true)
    expect(Object.keys(body).sort()).toEqual(['address', 'ownerReference', 'publicKey', 'replacing', 'signedData', 'timestamp'])
  })

  // Review round 1 (NIT): a dry run read `replacing` from the agent, so it could price a replacement with nothing held.
  it('a dry run with replacing: true but nothing held is quoted as a fresh issuance', async () => {
    const { deps, quoteSession } = makeDeps({ freeQuote: true })

    await run(deps, { agentName: 'x', dryRun: true, replacing: true })

    expect(bodyOf(quoteSession as never)).not.toHaveProperty('replacing')
  })

  it('a dry run with replacing: true over an expired held cert is quoted as a replacement', async () => {
    const { deps, quoteSession } = makeDeps({ freeQuote: true, held: EXPIRED_HELD })

    await run(deps, { agentName: 'x', dryRun: true, replacing: true })

    expect(bodyOf(quoteSession as never).replacing).toBe(true)
  })

  it('preflight over an expired held cert prices a replacement, without being told to (review round 1)', async () => {
    const quoteVerified = vi.fn().mockResolvedValue({ quote: { asset: 'ZTX', maxAmountRequired: '0', gasModel: 'self', paymentRequired: false } })
    const out = await credentialPreflight(
      {
        findHeld: vi.fn().mockResolvedValue({ label: 'Verified AI Birthcert', vcId: 'did:zid:held-expired', validUntil: '2026-01-01T00:00:00Z', expired: true }),
        quoteVerified,
        quoteTemplate: vi.fn(),
        queryTokenBalance: vi.fn().mockResolvedValue({ token: 'ZTX', balance: '0', decimals: 6, display: '0 ZTX' }),
        caps: undefined,
      } as never,
      { credential: VERIFIED_AI_BIRTHCERT },
    )

    expect(quoteVerified).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true, replacing: true }))
    expect(out.alreadyHeld).toBeUndefined()
    expect(out.replacesExpired).toEqual({ label: 'Verified AI Birthcert', vcId: 'did:zid:held-expired', validUntil: '2026-01-01T00:00:00Z' })
    expect(out.nextStep).not.toBe('tell_user_already_held')
    expect(out.notChecked.join(' ')).toMatch(/did:zid:held-expired/)
  })

  it('preflight with replacing: true over a held cert asks for a replacement price', async () => {
    const quoteVerified = vi.fn().mockResolvedValue({ quote: { asset: 'ZTX', maxAmountRequired: '0', gasModel: 'self', paymentRequired: false } })
    await credentialPreflight(
      {
        findHeld: vi.fn().mockResolvedValue({ label: 'Verified AI Birthcert', vcId: 'did:zid:held-valid', validUntil: '2027-01-01T00:00:00Z' }),
        quoteVerified,
        quoteTemplate: vi.fn(),
        queryTokenBalance: vi.fn().mockResolvedValue({ token: 'ZTX', balance: '0', decimals: 6, display: '0 ZTX' }),
        caps: undefined,
      } as never,
      { credential: VERIFIED_AI_BIRTHCERT, replacing: true },
    )

    expect(quoteVerified).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true, replacing: true }))
  })

  it('preflight with nothing held does not ask for a replacement price', async () => {
    const quoteVerified = vi.fn().mockResolvedValue({ quote: { asset: 'ZTX', maxAmountRequired: '0', gasModel: 'self', paymentRequired: false } })
    await credentialPreflight(
      {
        findHeld: vi.fn().mockResolvedValue(undefined),
        quoteVerified,
        quoteTemplate: vi.fn(),
        queryTokenBalance: vi.fn().mockResolvedValue({ token: 'ZTX', balance: '0', decimals: 6, display: '0 ZTX' }),
        caps: undefined,
      } as never,
      { credential: VERIFIED_AI_BIRTHCERT, replacing: true },
    )

    expect(quoteVerified.mock.calls[0][0]).not.toHaveProperty('replacing')
  })
})

describe('subscribe_and_issue: an expired cached cert is replaced only after the owner agrees', () => {
  const holderDid = 'did:zid:holder-self-1'
  const accept = { payTo: 'ZTXissuer', asset: 'ZTX3jmyrcontract0000000000000000000', maxAmountRequired: '1000000', extra: { paymentId: 'pid-1' } }
  const opts = {
    templateId: 'did:zid:t-1',
    attributes: { agentName: 'Jak Sparrow', purpose: 'x401+x402' },
    confirm: { asset: 'ZTX3jmyrcontract0000000000000000000', maxAmountRequired: '1000000', payTo: 'ZTXissuer', gasModel: 'self' },
  }
  const expiredCached = { templateId: 'did:zid:t-1', vc: { id: 'old' }, vcId: 'did:zid:vc-old', issuedAt: '2020-01-01T00:00:00Z', validUntil: '2020-02-01T00:00:00Z' }
  const subscribe = (deps: unknown, o: Record<string, unknown>) =>
    subscribeAndIssue(deps as never, confirmedInput(o, subscribeBindingFor(o)) as never) as Promise<Record<string, any>>
  const mk = () => {
    const mbi = {
      applyChallenge: vi.fn().mockResolvedValue({ x402Version: 2, accepts: [accept], paymentId: 'pid-1' }),
      applySettle: vi.fn().mockResolvedValue({ vcId: 'did:zid:vc-new', txHash: '0xnew', verifiableCredential: { id: 'fresh-vc' } }),
    }
    const pay = vi.fn().mockResolvedValue('X-PAYMENT-B64')
    const cache = { get: vi.fn().mockResolvedValue(expiredCached), set: vi.fn().mockResolvedValue(undefined), list: vi.fn() }
    const deps = { mbi, sign: vi.fn().mockResolvedValue({ signBlob: 'sig', publicKey: 'pk' }), pay, holderDid, cache }
    return { deps, pay, mbi }
  }

  it.each([
    ['without forceReissue', {}],
    ['with forceReissue alone', { forceReissue: true }],
    ['with a mismatched confirmation', { forceReissue: true, confirmReplaceExistingVc: 'did:zid:other' }],
  ])('%s: nothing is paid, and the question names the expired cert', async (_label, extra) => {
    const { deps, pay, mbi } = mk()

    const out = await subscribe(deps, { ...opts, ...extra })

    expect(pay).not.toHaveBeenCalled()
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    expect(out.issued).toBe(false)
    expect(out.expired).toBe(true)
    expect(out.vcId).toBe('did:zid:vc-old')
    expect(out.nextStep).toBe('ask_user_whether_to_replace')
    expect(out.askUser).toContain('did:zid:vc-old')
    expect(out.askUser).toMatch(/expired/)
    expect(out.reason).toMatch(/confirmReplaceExistingVc set to exactly "did:zid:vc-old"/)
  })

  // Review round 1 (LOW): the valid-cert question did not name the cert; the expired one did.
  it('a still-valid cached cert: the question names the cert too', async () => {
    const { deps, pay } = mk()
    deps.cache.get.mockResolvedValue({ ...expiredCached, validUntil: '2999-01-01T00:00:00Z' })

    const out = await subscribe(deps, { ...opts, forceReissue: true })

    expect(pay).not.toHaveBeenCalled()
    expect(out.nextStep).toBe('ask_user_whether_to_replace')
    expect(out.askUser).toContain('did:zid:vc-old')
    expect(out.askUser).toMatch(/still valid/)
  })

  it('with forceReissue and the exact id: pays and issues fresh', async () => {
    const { deps, pay } = mk()

    const out = await subscribe(deps, { ...opts, forceReissue: true, confirmReplaceExistingVc: 'did:zid:vc-old' })

    expect(pay).toHaveBeenCalled()
    expect(out).toMatchObject({ issued: true, vc: { id: 'fresh-vc' } })
  })
})
