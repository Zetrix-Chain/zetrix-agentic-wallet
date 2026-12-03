/**
 * prove_identity's trust step: the AVG a proof request names is accepted only when it is the AVG on the service's
 * registry card. Driven through the real wiring (createTools, the AVG presentation client, the x401 wallet factory and the real
 * x401 client) against two stand-in gateways and a stand-in registry; only HTTP and MBI are fakes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTools, type ToolDeps } from '../mcp-tools.js'
import { createAvgPresentationClient } from '../clients/avg-presentation-client.js'
import { REGISTRY_TIMEOUT_MS } from '../clients/registry-client.js'
import { createX401WalletFactory } from '../x401-wallet-factory.js'
import type { PresentedNonceStore } from '../clients/presented-nonce-store.js'
import { buildQuery, presentationDefinition, signedResultPayload, submitResult } from '../../scripts/dummy-avg-responses.mjs'
import { fakeRegistry, type FakeCard } from './helpers/fake-registry.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

const AVG_A = 'https://avg-a.test'
const AVG_B = 'https://avg-b.test'
const SERVICE_DID = 'did:zid:acme-service'
const VERIFIED_TPL = 'tpl-verified'
const vc = {
  id: 'did:zid:vc-1',
  validUntil: '2099-01-01T00:00:00Z',
  credentialSubject: { id: 'did:zid:h', verifiedAgentCert: { agentName: 'Bot', ownerName: 'Ali', ownerVerified: 'true' } },
}

/** A PROOF-REQUEST naming `avg` for request `id`, as the service's x401 library writes it. */
function header(avg: string, id = 'req-1', vdAvg = avg) {
  return Buffer.from(
    JSON.stringify({
      request_id: id,
      request_uri: `${avg}/v1/presentation/${id}`,
      verification_data: { requestUri: `${vdAvg}/v1/presentation/${id}`, nonce: `nonce-${id}`, expiresAt: '2099-01-01' },
      credential_requirements: { type: 'AgentIdentity' },
      nonce: `nonce-${id}`,
    }),
    'utf8',
  ).toString('base64url')
}

interface AvgOpts {
  claims?: string[]
  service?: Record<string, unknown>
  responseUri?: string
}

/** Stand-in gateways, one per base, in the real gateway's shapes. Every URL asked is recorded. */
function gateways(per: Record<string, AvgOpts> = {}) {
  const calls: string[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    const method = (init?.method ?? 'GET').toUpperCase()
    calls.push(`${method} ${url}`)
    const base = [AVG_A, AVG_B].find((b) => url.startsWith(`${b}/`))
    if (!base) throw new Error(`no such host: ${url}`)
    const opts = per[base] ?? {}
    const json = (body: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } })
    const get = url.match(/\/v1\/presentation\/([^/]+)$/)
    if (method === 'GET' && get) {
      const id = decodeURIComponent(get[1]!)
      const def = presentationDefinition({
        baseUrl: base,
        presentationId: id,
        nonce: `nonce-${id}`,
        templateId: VERIFIED_TPL,
        service: (opts.service ?? { name: 'Name the AVG holds', did: SERVICE_DID }) as never,
      }) as { object: Record<string, unknown> }
      def.object.credential_query = buildQuery(VERIFIED_TPL, opts.claims ?? ['agentName', 'ownerVerified'])
      if (opts.responseUri) def.object.response_uri = opts.responseUri
      return json(def)
    }
    if (method === 'POST' && url === `${base}/v1/presentation/submit`) {
      const id = String((JSON.parse(String(init?.body ?? '{}')) as { presentation_id?: string }).presentation_id ?? 'req-1')
      return json(submitResult({ presentationId: id, payload: signedResultPayload({ presentationId: id }), timestamp: '1764000000' }), {
        'X-Callback-Signature': `sig-from-${new URL(base).host}`,
        'X-Callback-Timestamp': '1764000000',
      })
    }
    if (method === 'POST' && url === `${base}/v1/presentation/abort`) return json({ success: true })
    throw new Error(`stand-in gateway: unexpected ${method} ${url}`)
  }) as typeof fetch
  return { fetchImpl, calls }
}

function setup(opts: { card?: FakeCard; avgs?: Record<string, AvgOpts>; pin?: string; now?: () => number; registryTimeoutMs?: number; noRegistry?: boolean; network?: string } = {}) {
  const avg = gateways(opts.avgs)
  // The x401 client fetches with the global fetch: the same stand-in gateways.
  vi.stubGlobal('fetch', avg.fetchImpl)
  const reg = fakeRegistry({ [SERVICE_DID]: opts.card ?? { name: 'Acme Shop', avgUrl: AVG_A } })
  const mbi = {
    createVp: vi.fn().mockResolvedValue({ blobId: 'b1', blob: 'deadbeef' }),
    submitVp: vi.fn().mockResolvedValue({ id: 'v2-ref-1', vp: { id: 'vp-1' } }),
  }
  const claimed = new Set<string>()
  const answered: PresentedNonceStore = { claim: async (n) => (claimed.has(n) ? false : (claimed.add(n), true)), release: async (n) => void claimed.delete(n) }
  const factory = createX401WalletFactory({
    // The wallet's own configured verifier is B: what the proof request and the card say must win over it.
    config: { network: 'zetrix:testnet', oid4vpBaseUrl: AVG_B, bindPresentation: true },
    mbi: mbi as never,
    signer: { sign: vi.fn().mockResolvedValue({ signBlob: 'hb', publicKey: 'b001holder' }) } as never,
    signHexBlob: vi.fn().mockResolvedValue({ signBlob: 'sig', publicKey: 'edpk' }),
    signMessage: vi.fn().mockResolvedValue({ signBlob: 'as', publicKey: 'apk' }),
    resolveIssuerKeys: vi.fn().mockResolvedValue({ bbsPublicKey: 'bbs', ed25519PublicKey: 'ed' }),
    answered,
  })
  const makeWallet = vi.fn(factory)
  const credentialStatus = vi.fn().mockResolvedValue({ state: 'active' })
  const avgPresentationFor = vi.fn((base: string) => createAvgPresentationClient({ baseUrl: base, fetchImpl: avg.fetchImpl }))
  const deps = {
    config: { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network: opts.network ?? 'zetrix:testnet', aiBirthcertVerifiedTemplateId: VERIFIED_TPL, verifierPin: opts.pin },
    cache: { get: vi.fn(async () => ({ templateId: VERIFIED_TPL, vc, issuedAt: '2026-01-01T00:00:00Z', validUntil: '2099-01-01T00:00:00Z' })), set: vi.fn(), list: vi.fn(async () => []) },
    makeWallet,
    avgPresentationFor,
    credentialStatus,
    registry: opts.noRegistry ? undefined : reg.dep({ now: opts.now, timeoutMs: opts.registryTimeoutMs }),
  } as unknown as ToolDeps
  return { tools: createTools(deps), avg, reg, mbi, makeWallet, credentialStatus, avgPresentationFor }
}

const refusal = async (p: Promise<unknown>) => p.then(() => ({ code: undefined, message: '' }), (err: { code?: string; message: string }) => ({ code: err.code, message: err.message }))

describe('prove_identity: the AVG must be the one on the service\'s registry card', () => {
  it('presents to the AVG the request names when the card names it, even though the wallet\'s own config names another', async () => {
    const { tools, avg, mbi, makeWallet, reg } = setup()
    const out = (await tools.prove_identity({ proofRequest: header(AVG_A) })) as { proofResponseHeader: string; verified: boolean }

    expect(out.verified).toBe(true)
    // the signed result came back from A
    expect(JSON.parse(Buffer.from(out.proofResponseHeader, 'base64url').toString('utf8')).signature).toBe('sig-from-avg-a.test')
    for (const call of avg.calls) expect(call).toMatch(/ https:\/\/avg-a\.test\//)
    expect(avg.calls).toContain(`POST ${AVG_A}/v1/presentation/submit`)
    // the VP audience is A
    expect(mbi.createVp.mock.calls[0]![0]).toMatchObject({ audience: AVG_A, nonce: 'nonce-req-1' })
    expect(makeWallet.mock.calls[0]![1]).toBe(AVG_A)
    // the service was looked up by the did:zid AVG returned, at the configured registry
    expect(reg.calls).toEqual([`https://registry.test/v1/entries/by-did/${encodeURIComponent(SERVICE_DID)}/agent-card.json`])
  })

  it('UNTRUSTED_VERIFIER when the request names an AVG other than the card\'s: before consent, revocation check or any VP', async () => {
    const { tools, avg, mbi, makeWallet, credentialStatus } = setup({ card: { avgUrl: AVG_A }, avgs: { [AVG_B]: { claims: ['agentName', 'ownerName'] } } })
    const r = await refusal(tools.prove_identity({ proofRequest: header(AVG_B) }))

    expect(r.code).toBe('UNTRUSTED_VERIFIER')
    expect(r.message).toMatch(/avg-b\.test/)
    expect(r.message).toMatch(/Nothing was presented/)
    expect(makeWallet).not.toHaveBeenCalled()
    expect(mbi.createVp).not.toHaveBeenCalled()
    expect(credentialStatus).not.toHaveBeenCalled()
    // only the read-only definition fetch went to B; nothing was submitted or cancelled there
    expect(avg.calls).toEqual([`GET ${AVG_B}/v1/presentation/req-1`])
  })

  it.each([
    ['not in the registry', undefined],
    ['suspended (active false)', { active: false } as FakeCard],
    ['not Listed', { active: true, listingState: 'Pending' } as FakeCard],
    ['whose card names no AVG', { avgUrl: null } as FakeCard],
  ])('SERVICE_NOT_LISTED for a service %s; nothing is presented', async (_label, card) => {
    const s = setup()
    s.reg.setCard(SERVICE_DID, card)
    const r = await refusal(s.tools.prove_identity({ proofRequest: header(AVG_A) }))
    expect(r.code).toBe('SERVICE_NOT_LISTED')
    expect(r.message).toMatch(/Nothing was presented/)
    expect(s.makeWallet).not.toHaveBeenCalled()
    expect(s.credentialStatus).not.toHaveBeenCalled()
  })

  it('SERVICE_NOT_LISTED when the AVG does not say which service asked (no did:zid in its answer)', async () => {
    const { tools, makeWallet } = setup({ avgs: { [AVG_A]: { service: { name: 'Acme Shop' } } } })
    expect((await refusal(tools.prove_identity({ proofRequest: header(AVG_A) }))).code).toBe('SERVICE_NOT_LISTED')
    expect(makeWallet).not.toHaveBeenCalled()
  })

  it('REGISTRY_UNAVAILABLE when the registry does not answer in time: nothing presented, no address guessed', async () => {
    expect(REGISTRY_TIMEOUT_MS).toBe(5_000)
    const s = setup({ registryTimeoutMs: 50 })
    s.reg.goDown('timeout')
    const r = await refusal(s.tools.prove_identity({ proofRequest: header(AVG_A) }))
    expect(r.code).toBe('REGISTRY_UNAVAILABLE')
    expect(r.message).toMatch(/Nothing was presented/)
    expect(s.makeWallet).not.toHaveBeenCalled()
    expect(s.avg.calls).toEqual([`GET ${AVG_A}/v1/presentation/req-1`])
  })

  it('REGISTRY_UNAVAILABLE when the registry is unreachable, or not configured at all', async () => {
    const s = setup()
    s.reg.goDown('error')
    expect((await refusal(s.tools.prove_identity({ proofRequest: header(AVG_A) }))).code).toBe('REGISTRY_UNAVAILABLE')
    const none = setup({ noRegistry: true })
    expect((await refusal(none.tools.prove_identity({ proofRequest: header(AVG_A) }))).code).toBe('REGISTRY_UNAVAILABLE')
    expect(none.makeWallet).not.toHaveBeenCalled()
  })

  it('the consent question names the service as the registry card names it, not as the AVG does', async () => {
    const { tools, makeWallet } = setup({ card: { name: 'Acme Shop (registry)', avgUrl: AVG_A }, avgs: { [AVG_A]: { claims: ['agentName', 'ownerName'] } } })
    const ask = (await tools.prove_identity({ proofRequest: header(AVG_A) })) as { status: string; service: string; question: string }
    expect(ask.status).toBe('OWNER_CONSENT_REQUIRED')
    expect(ask.service).toBe('Acme Shop (registry)')
    expect(ask.question).toContain('Acme Shop (registry)')
    expect(ask.question).not.toContain('Name the AVG holds')
    expect(makeWallet).not.toHaveBeenCalled()
  })

  it('a no cancels the request at the AVG the request named', async () => {
    const { tools, avg } = setup({ avgs: { [AVG_A]: { claims: ['agentName', 'ownerName'] } } })
    const r = await refusal(tools.prove_identity({ proofRequest: header(AVG_A), ownerConsent: { consentId: 'x', approved: false } }))
    expect(r.code).toBe('DISCLOSURE_DECLINED')
    expect(avg.calls).toContain(`POST ${AVG_A}/v1/presentation/abort`)
  })

  it.each([
    ['request_uri missing', Buffer.from(JSON.stringify({ request_id: 'req-1', verification_data: { requestUri: `${AVG_A}/v1/presentation/req-1` } })).toString('base64url')],
    ['the two addresses disagree', header(AVG_A, 'req-1', AVG_B)],
    [
      'a wrong path',
      Buffer.from(
        JSON.stringify({ request_id: 'req-1', request_uri: `${AVG_A}/v1/presentation/other`, verification_data: { requestUri: `${AVG_A}/v1/presentation/other` } }),
      ).toString('base64url'),
    ],
    ['plain http', header('http://avg-a.test')],
    ['a user name in the URL', header('https://user@avg-a.test')],
  ])('INVALID_PROOF_REQUEST for a malformed header (%s), before anything is fetched', async (_label, proofRequest) => {
    const { tools, avg, reg, makeWallet } = setup()
    expect((await refusal(tools.prove_identity({ proofRequest }))).code).toBe('INVALID_PROOF_REQUEST')
    expect(avg.calls).toEqual([])
    expect(reg.calls).toEqual([])
    expect(makeWallet).not.toHaveBeenCalled()
  })

  // Found in review: the definition GET runs before the registry check, so the header's address is refused first when it
  // points at the owner's machine on mainnet or at a private network anywhere.
  it.each([
    ['zetrix:mainnet', 'http://localhost:4000'],
    ['zetrix:mainnet', 'https://127.0.0.1'],
    ['zetrix:testnet', 'https://169.254.169.254'],
    ['zetrix:testnet', 'https://10.0.0.1'],
    ['zetrix:testnet', 'https://192.168.1.10:8443'],
    ['zetrix:testnet', 'https://[fd00::1]'],
    ['zetrix:testnet', 'https://[::ffff:172.16.0.1]'],
  ])('on %s, INVALID_PROOF_REQUEST for an AVG at %s, and the AVG is never read', async (network, base) => {
    const { tools, avg, reg, avgPresentationFor, makeWallet } = setup({ network })
    expect((await refusal(tools.prove_identity({ proofRequest: header(base) }))).code).toBe('INVALID_PROOF_REQUEST')
    expect(avgPresentationFor).not.toHaveBeenCalled()
    expect(avg.calls).toEqual([])
    expect(reg.calls).toEqual([])
    expect(makeWallet).not.toHaveBeenCalled()
  })

  it('off mainnet a loopback AVG over plain http still gets as far as the definition read', async () => {
    const { tools, avgPresentationFor } = setup({ network: 'zetrix:testnet' })
    const r = await refusal(tools.prove_identity({ proofRequest: header('http://localhost:4000') }))
    expect(r.code).not.toBe('INVALID_PROOF_REQUEST')
    expect(avgPresentationFor).toHaveBeenCalledWith('http://localhost:4000')
  })

  it('SUBMIT_FAILED, as before, when the definition\'s responseUri is on another origin than the AVG', async () => {
    const { tools, avg } = setup({ avgs: { [AVG_A]: { responseUri: `${AVG_B}/v1/presentation/submit` } } })
    const r = await refusal(tools.prove_identity({ proofRequest: header(AVG_A) }))
    expect(r.code).toBe('SUBMIT_FAILED')
    expect(avg.calls.some((c) => c.startsWith(`POST ${AVG_B}`))).toBe(false)
  })

  it('a card change between two proofs: the cached card is reused for a minute, then the new AVG is the only one accepted', async () => {
    let t = 1_000_000
    const s = setup({ now: () => t })
    await s.tools.prove_identity({ proofRequest: header(AVG_A, 'req-1') })
    expect(s.makeWallet.mock.calls[0]![1]).toBe(AVG_A)

    // Zetrix moves the service to AVG B.
    s.reg.setCard(SERVICE_DID, { name: 'Acme Shop', avgUrl: AVG_B })
    t += SIXTY_ONE_SECONDS
    const stale = await refusal(s.tools.prove_identity({ proofRequest: header(AVG_A, 'req-2') }))
    expect(stale.code).toBe('UNTRUSTED_VERIFIER')

    await s.tools.prove_identity({ proofRequest: header(AVG_B, 'req-3') })
    expect(s.makeWallet.mock.calls.at(-1)![1]).toBe(AVG_B)
    expect(s.mbi.createVp.mock.calls.at(-1)![0]).toMatchObject({ audience: AVG_B })
    expect(s.reg.calls).toHaveLength(2)
  })
})

const SIXTY_ONE_SECONDS = 61_000

describe('prove_identity: AVG_BASE_URL / OID4VP_BASE_URL as an optional pin', () => {
  it('with a pin, a request naming another AVG is refused before anything is fetched, even if its card names it', async () => {
    const { tools, avg, reg } = setup({ pin: AVG_A, card: { avgUrl: AVG_B } })
    expect((await refusal(tools.prove_identity({ proofRequest: header(AVG_B) }))).code).toBe('UNTRUSTED_VERIFIER')
    expect(avg.calls).toEqual([])
    expect(reg.calls).toEqual([])
  })

  it('the pin does not skip the registry: the pinned AVG is still refused when the card names another', async () => {
    const { tools, makeWallet } = setup({ pin: AVG_A, card: { avgUrl: AVG_B } })
    expect((await refusal(tools.prove_identity({ proofRequest: header(AVG_A) }))).code).toBe('UNTRUSTED_VERIFIER')
    expect(makeWallet).not.toHaveBeenCalled()
  })

  it('pin, request and card agreeing: presented', async () => {
    const { tools, makeWallet } = setup({ pin: `${AVG_A}/`, card: { avgUrl: AVG_A } })
    expect(await tools.prove_identity({ proofRequest: header(AVG_A) })).toMatchObject({ verified: true })
    expect(makeWallet.mock.calls[0]![1]).toBe(AVG_A)
  })
})
