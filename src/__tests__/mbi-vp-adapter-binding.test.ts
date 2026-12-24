import { describe, it, expect, vi, type Mock } from 'vitest'
import { MbiVpAdapter } from '../clients/mbi-vp-adapter'
import { MbiError } from '../clients/mbi-client'
import type { PresentedNonceStore } from '../clients/presented-nonce-store'

/**
 * the presentation is made for the verifier's session. The nonce and the verifier's origin go to MBI (which has them written
 * into what the holder signs), and a challenge is answered once.
 */

const AUDIENCE = 'https://zid-oid4vp-sandbox.zetrix.com'

function makeMbi() {
  return {
    createVp: vi.fn().mockResolvedValue({ blobId: 'b1', blob: 'deadbeef' }),
    submitVp: vi.fn().mockResolvedValue({ id: 'v2-ref-1', vp: { id: 'vp-1' } }),
  }
}

/** In-memory stand-in for the nonce store, recording what was claimed and released. */
function makeStore(): PresentedNonceStore & { claimed: Set<string>; released: string[] } {
  const claimed = new Set<string>()
  const released: string[] = []
  return {
    claimed,
    released,
    claim: async (n) => (claimed.has(n) ? false : (claimed.add(n), true)),
    release: async (n) => {
      released.push(n)
      claimed.delete(n)
    },
  }
}

function adapter(opts: { mbi?: ReturnType<typeof makeMbi>; present?: Record<string, unknown>; store?: PresentedNonceStore; signHexBlob?: Mock } = {}) {
  const mbi = opts.mbi ?? makeMbi()
  const signHexBlob = opts.signHexBlob ?? vi.fn().mockResolvedValue({ signBlob: 'sig', publicKey: 'edpk' })
  const signMessage = vi.fn().mockResolvedValue({ signBlob: 'as', publicKey: 'apk' })
  const resolveIssuerKeys = vi.fn().mockResolvedValue({ bbsPublicKey: 'bbs', ed25519PublicKey: 'ed' })
  const a = new MbiVpAdapter(mbi as never, signHexBlob, signMessage, resolveIssuerKeys, { vc: { id: 'vc-1' }, revealAttribute: ['agentName'], ...(opts.present ?? {}) }, opts.store)
  return { a, mbi, signHexBlob, resolveIssuerKeys }
}

const input = (nonce: string) => ({ credentialQuery: {}, nonce, holderDid: 'did:zid:h' })

describe('MbiVpAdapter binds the presentation to the verifier session', () => {
  it('sends the nonce and the audience to MBI create', async () => {
    const { a, mbi } = adapter({ present: { audience: AUDIENCE } })

    await a.createVp(input('session-nonce-1'))

    expect(mbi.createVp.mock.calls[0][0]).toEqual({ vc: { id: 'vc-1' }, revealAttributes: ['agentName'], nonce: 'session-nonce-1', audience: AUDIENCE })
  })

  it('sends the nonce alone when the challenge named no usable verifier', async () => {
    const { a, mbi } = adapter()

    await a.createVp(input('session-nonce-1'))

    const body = mbi.createVp.mock.calls[0][0]
    expect(body.nonce).toBe('session-nonce-1')
    expect('audience' in body).toBe(false)
  })

  it('sends neither when there is no nonce and no audience (the body is what it always was)', async () => {
    const { a, mbi } = adapter()

    await a.createVp(input(''))

    expect(mbi.createVp.mock.calls[0][0]).toEqual({ vc: { id: 'vc-1' }, revealAttributes: ['agentName'] })
  })

  it('still returns the finished VP and the issuer keys, as before', async () => {
    const { a } = adapter({ present: { audience: AUDIENCE } })

    const out = await a.createVp(input('n'))

    expect(out.vp).toEqual({ id: 'vp-1' })
    expect(out.bbsPublicKey).toBe('bbs')
    expect(out.ed25519PublicKey).toBe('ed')
  })
})

describe('a challenge is answered once', () => {
  it('refuses a second answer to the same nonce, without calling MBI again', async () => {
    const store = makeStore()
    const { a, mbi } = adapter({ store })

    await a.createVp(input('nonce-1'))
    await expect(a.createVp(input('nonce-1'))).rejects.toThrow(/already been answered/)

    expect(mbi.createVp).toHaveBeenCalledTimes(1)
    expect(mbi.submitVp).toHaveBeenCalledTimes(1)
  })

  it('answers different nonces independently', async () => {
    const { a, mbi } = adapter({ store: makeStore() })

    await a.createVp(input('nonce-1'))
    await a.createVp(input('nonce-2'))

    expect(mbi.createVp).toHaveBeenCalledTimes(2)
  })

  it('lets exactly one of two simultaneous answers to the same nonce through', async () => {
    const { a, mbi } = adapter({ store: makeStore() })

    const results = await Promise.allSettled([a.createVp(input('nonce-1')), a.createVp(input('nonce-1'))])

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(mbi.createVp).toHaveBeenCalledTimes(1)
  })

  it('gives the claim back when MBI create fails, so the challenge can still be answered', async () => {
    const store = makeStore()
    const mbi = makeMbi()
    mbi.createVp.mockRejectedValueOnce(new Error('MBI is down'))
    const { a } = adapter({ store, mbi })

    await expect(a.createVp(input('nonce-1'))).rejects.toThrow('MBI is down')
    expect(store.released).toEqual(['nonce-1'])
    await expect(a.createVp(input('nonce-1'))).resolves.toBeDefined()
  })

  it('keeps the claim when the signing call itself fails: the signing service may have signed before it failed', async () => {
    const store = makeStore()
    const signHexBlob = vi.fn().mockRejectedValueOnce(new Error('HSM timed out')).mockResolvedValue({ signBlob: 'sig', publicKey: 'edpk' })
    const { a, mbi } = adapter({ store, signHexBlob })

    await expect(a.createVp(input('nonce-1'))).rejects.toThrow('HSM timed out')
    expect(store.released).toEqual([])
    await expect(a.createVp(input('nonce-1'))).rejects.toThrow(/already been answered/)
    expect(mbi.createVp).toHaveBeenCalledTimes(1)
  })

  it('does not claim an empty nonce at all (there is nothing to answer once)', async () => {
    const store = makeStore()
    const { a, mbi } = adapter({ store })

    await a.createVp(input(''))
    await a.createVp(input(''))

    expect(store.claimed.size).toBe(0)
    expect(mbi.createVp).toHaveBeenCalledTimes(2)
  })

  it('keeps the claim once the holder has signed, even if a later step fails', async () => {
    const store = makeStore()
    const mbi = makeMbi()
    mbi.submitVp.mockRejectedValueOnce(new Error('submit failed'))
    const { a } = adapter({ store, mbi })

    await expect(a.createVp(input('nonce-1'))).rejects.toThrow('submit failed')
    expect(store.released).toEqual([])
    await expect(a.createVp(input('nonce-1'))).rejects.toThrow(/already been answered/)
    expect(mbi.createVp).toHaveBeenCalledTimes(1)
  })

  it('does not call MBI when the record cannot be trusted: it fails closed', async () => {
    const mbi = makeMbi()
    const broken: PresentedNonceStore = { claim: async () => { throw new Error('record is corrupt') }, release: async () => undefined }
    const { a } = adapter({ store: broken, mbi })

    await expect(a.createVp(input('nonce-1'))).rejects.toThrow('record is corrupt')
    expect(mbi.createVp).not.toHaveBeenCalled()
  })

  it('reports the original failure even when giving the claim back fails too', async () => {
    const mbi = makeMbi()
    mbi.createVp.mockRejectedValueOnce(new Error('MBI is down'))
    const flaky: PresentedNonceStore = { claim: async () => true, release: async () => { throw new Error('disk full') } }
    const { a } = adapter({ store: flaky, mbi })

    await expect(a.createVp(input('nonce-1'))).rejects.toThrow('MBI is down')
  })

  it('with binding off: no nonce, no audience, nothing claimed, and the same challenge can be answered again', async () => {
    const store = makeStore()
    const { a, mbi } = adapter({ store, present: { audience: AUDIENCE, bindSession: false } })

    await a.createVp(input('nonce-1'))
    await a.createVp(input('nonce-1'))

    for (const call of mbi.createVp.mock.calls) expect(call[0]).toEqual({ vc: { id: 'vc-1' }, revealAttributes: ['agentName'] })
    expect(store.claimed.size).toBe(0)
  })

  it('binding is on unless it is explicitly off', async () => {
    const store = makeStore()
    const { a } = adapter({ store, present: { bindSession: true } })
    await a.createVp(input('nonce-1'))
    expect(store.claimed.has('nonce-1')).toBe(true)
  })

  it('behaves as it always did when no store is given: the same nonce can be answered again', async () => {
    const { a, mbi } = adapter()

    await a.createVp(input('nonce-1'))
    await a.createVp(input('nonce-1'))

    expect(mbi.createVp).toHaveBeenCalledTimes(2)
  })
})

/** several credentials in one VP go through MBI's `credentials[]` create form; one credential keeps today's body. */
describe('MbiVpAdapter single credential body is unchanged', () => {
  const VC = { id: 'vc-1', credentialSubject: { id: 'did:zid:s', a: 1, b: 2 } }

  it('sends the old body with rangeProof, nonce and audience', async () => {
    const { a, mbi } = adapter({ present: { vc: VC, revealAttribute: ['a', 'b'], rangeProof: { p: 1 }, audience: AUDIENCE } })
    await a.createVp(input('n1'))
    expect(mbi.createVp.mock.calls[0][0]).toEqual({ vc: VC, revealAttributes: ['a', 'b'], rangeProof: { p: 1 }, nonce: 'n1', audience: AUDIENCE })
  })

  it('sends the old body with X401_BIND_PRESENTATION=false (no nonce, no audience)', async () => {
    const { a, mbi } = adapter({ present: { vc: VC, revealAttribute: ['a'], audience: AUDIENCE, bindSession: false } })
    await a.createVp(input('n1'))
    expect(mbi.createVp.mock.calls[0][0]).toEqual({ vc: VC, revealAttributes: ['a'] })
  })

  it('treats a one-entry credentials list as single', async () => {
    const { a, mbi } = adapter({ present: { vc: VC, revealAttribute: ['a'], credentials: [{ queryId: 'q1', vc: { id: 'other' }, revealAttribute: ['x'] }] } })
    await a.createVp(input('n1'))
    expect(mbi.createVp.mock.calls[0][0]).toEqual({ vc: VC, revealAttributes: ['a'], nonce: 'n1' })
  })
})

describe('MbiVpAdapter multi credential form', () => {
  const VC1 = { id: 'vc-1', credentialSubject: { id: 's', x: 1, y: 2 } }
  const VC2 = { id: 'vc-2', credentialSubject: { id: 's', p: 1, q: 2 } }
  const creds = [
    { queryId: 'q1', vc: VC1, revealAttribute: ['y', 'x'] },
    { queryId: 'q2', vc: VC2, revealAttribute: ['q'] },
  ]
  const multi = (present: Record<string, unknown> = {}, store?: PresentedNonceStore) =>
    adapter({ present: { audience: AUDIENCE, credentials: creds, ...present }, store })

  it('sends credentials[] with nonce and audience, no top-level revealAttributes or rangeProof', async () => {
    const { a, mbi, resolveIssuerKeys } = multi({ rangeProof: { p: 1 } })
    mbi.createVp.mockResolvedValue({ blobId: 'b1', blob: 'deadbeef', credentialCount: 2 })
    await a.createVp(input('n1'))
    expect(resolveIssuerKeys).toHaveBeenCalledTimes(1)
    expect(resolveIssuerKeys.mock.calls[0][0]).toBe(VC1)
    expect(mbi.createVp.mock.calls[0][0]).toEqual({
      credentials: [
        { queryId: 'q1', vc: VC1, revealAttributes: ['x', 'y'] },
        { queryId: 'q2', vc: VC2, revealAttributes: ['q'] },
      ],
      nonce: 'n1',
      audience: AUDIENCE,
    })
  })

  it.each([
    ['bindSession false', { bindSession: false }, 'n1', /bound to the verifier's session/],
    ['empty nonce', {}, '', /bound to the verifier's session/],
    ['unset audience', { audience: undefined }, 'n1', /bound to the verifier's session/],
  ])('%s throws before claiming the nonce, nothing sent', async (_n, present, nonce, msg) => {
    const store = makeStore()
    const { a, mbi } = multi(present, store)
    await expect(a.createVp(input(nonce))).rejects.toThrow(msg)
    expect(store.claimed.size).toBe(0)
    expect(store.released).toEqual([])
    expect(mbi.createVp).not.toHaveBeenCalled()
  })

  it('an empty reveal list on one credential throws before claiming', async () => {
    const store = makeStore()
    const { a, mbi } = multi({ credentials: [creds[0], { queryId: 'q2', vc: VC2, revealAttribute: [] }] }, store)
    await expect(a.createVp(input('n1'))).rejects.toThrow(/reveal list for credential "q2" is empty/)
    expect(store.claimed.size).toBe(0)
    expect(mbi.createVp).not.toHaveBeenCalled()
  })

  it('a credentialCount that differs from the number sent throws, before signing', async () => {
    const store = makeStore()
    const { a, mbi, signHexBlob } = multi({}, store)
    mbi.createVp.mockResolvedValue({ blobId: 'b1', blob: 'deadbeef', credentialCount: 1 })
    await expect(a.createVp(input('n1'))).rejects.toThrow(/does not match/)
    expect(signHexBlob).not.toHaveBeenCalled()
    expect(store.released).toEqual(['n1'])
  })

  it('a 1002 error names each failing queryId and code', async () => {
    const { a, mbi } = multi()
    mbi.createVp.mockRejectedValue(
      Object.assign(new MbiError('MBI vp/ext/create failed', 400, 1002), {
        details: [
          { queryId: 'q1', vcId: 'v1', code: 'VC_REVOKED', message: 'revoked' },
          { queryId: 'q2', vcId: 'v2', code: 'VC_EXPIRED', message: 'expired' },
        ],
      }),
    )
    const err = await a.createVp(input('n1')).catch((e: Error) => e)
    expect((err as Error).message).toContain('q1: VC_REVOKED (revoked)')
    expect((err as Error).message).toContain('q2: VC_EXPIRED (expired)')
  })

  it('a 1002 error keeps the original error as its cause and prints no "undefined" for fields MBI left out', async () => {
    const { a, mbi } = multi()
    const original = Object.assign(new MbiError('MBI vp/ext/create failed', 400, 1002), { details: [{ queryId: 'q1', code: 'VC_REVOKED' }, { vcId: 'v2' }] })
    mbi.createVp.mockRejectedValue(original)
    const err = (await a.createVp(input('n1')).catch((e: Error) => e)) as Error
    expect(err.cause).toBe(original)
    expect(err.message).not.toContain('undefined')
    expect(err.message).toContain('q1: VC_REVOKED')
  })
})
