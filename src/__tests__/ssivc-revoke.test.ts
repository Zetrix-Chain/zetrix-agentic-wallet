import { describe, it, expect } from 'vitest'
import { SsivcError } from '../clients/ssivc-client'
import {
  SSIVC_REVOKE_PATH,
  SSIVC_REVOKE_REMARK,
  SSIVC_TOKEN_REUSE_MS,
  createSsivcRevoker,
  ssivcChainId,
  type SsivcLoginSigner,
} from '../clients/ssivc-revoke'

const SIGN_MESSAGE = 'Click "Sign" to sign in.\nWalletAddress:\nZTXagent\nblob:\nabc123'

interface Call {
  path: string
  fields: Record<string, string>
  auth?: string
}

/** A fake SSIVC: answers preauth, login and revoke, and records every call with its form fields. */
function fakeSsivc(opts: { tokens?: string[]; loginData?: (t: string) => unknown; revoke?: (c: Call, n: number) => Response } = {}) {
  const calls: Call[] = []
  const tokens = [...(opts.tokens ?? ['tok-1', 'tok-2', 'tok-3'])]
  let revokes = 0
  const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname.replace(/^\/api/, '')
    const fields: Record<string, string> = {}
    for (const [k, v] of (init.body as FormData).entries()) fields[k] = String(v)
    const auth = (init.headers as Record<string, string>).Authorization
    const call = { path, fields, auth }
    calls.push(call)
    if (path === '/preauth') return Response.json({ status_code: '00', data: { signMessage: SIGN_MESSAGE } })
    if (path === '/login') {
      const t = tokens.shift() as string
      return Response.json({ status_code: '00', data: opts.loginData ? opts.loginData(t) : t })
    }
    if (path === SSIVC_REVOKE_PATH) {
      revokes += 1
      return opts.revoke ? opts.revoke(call, revokes) : Response.json({ status_code: '00', message: 'Action successful.' })
    }
    return new Response('not found', { status: 404 })
  }
  return { calls, fetchFn }
}

function signerAt(clock: { t: number }, signed: string[] = []): SsivcLoginSigner {
  return {
    address: 'ZTXagent',
    chainId: 2,
    now: () => new Date(clock.t),
    signMessage: async (m) => {
      signed.push(m)
      return { signBlob: `sig(${m.length})`, publicKey: 'b001abc' }
    },
  }
}

describe('SSIVC revoke: login, then revoke with the token', () => {
  it('logs in with the whole signed message, then posts vc_id and remark with the bearer token', async () => {
    const signed: string[] = []
    const { calls, fetchFn } = fakeSsivc()
    const revoke = createSsivcRevoker('https://ssivc.example/api/', signerAt({ t: 0 }, signed), fetchFn)
    await revoke('did:zid:vc-1')

    expect(calls.map((c) => c.path)).toEqual(['/preauth', '/login', '/v2/revoke'])
    expect(calls[0].fields).toEqual({ wallet_address: 'ZTXagent', chainId: '2' })
    expect(signed).toEqual([SIGN_MESSAGE])
    expect(calls[1].fields).toEqual({ signBlob: `sig(${SIGN_MESSAGE.length})`, chainId: '2', publicKey: 'b001abc', blob: SIGN_MESSAGE, address: 'ZTXagent' })
    expect(calls[2].auth).toBe('Bearer tok-1')
    expect(calls[2].fields).toEqual({ vc_id: 'did:zid:vc-1', remark: SSIVC_REVOKE_REMARK })
  })

  it('reads the token whether login answers data: "token" or data: ["token"]', async () => {
    const { calls, fetchFn } = fakeSsivc({ loginData: (t) => [t] })
    await createSsivcRevoker('https://ssivc.example/api', signerAt({ t: 0 }), fetchFn)('did:zid:vc-1')
    expect(calls[2].auth).toBe('Bearer tok-1')
  })

  it('reuses one token for both VCs of a pair, and logs in again once it is old', async () => {
    const clock = { t: 0 }
    const { calls, fetchFn } = fakeSsivc()
    const revoke = createSsivcRevoker('https://ssivc.example/api', signerAt(clock), fetchFn)
    await revoke('did:zid:cert')
    await revoke('did:zid:identity')
    expect(calls.filter((c) => c.path === '/login')).toHaveLength(1)
    clock.t = SSIVC_TOKEN_REUSE_MS
    await revoke('did:zid:other')
    expect(calls.filter((c) => c.path === '/login')).toHaveLength(2)
    expect(calls.at(-1)?.auth).toBe('Bearer tok-2')
  })

  it('shares one login between two revokes sent at the same time', async () => {
    const { calls, fetchFn } = fakeSsivc()
    const revoke = createSsivcRevoker('https://ssivc.example/api', signerAt({ t: 0 }), fetchFn)
    await Promise.all([revoke('did:zid:a'), revoke('did:zid:b')])
    expect(calls.filter((c) => c.path === '/login')).toHaveLength(1)
  })

  it('on a 401 drops the token, logs in again and retries once', async () => {
    const { calls, fetchFn } = fakeSsivc({
      revoke: (_c, n) => (n === 1 ? Response.json({ status_code: '21', errors: ['Unauthenticated.'] }, { status: 401 }) : Response.json({ status_code: '00' })),
    })
    await createSsivcRevoker('https://ssivc.example/api', signerAt({ t: 0 }), fetchFn)('did:zid:vc-1')
    const revokes = calls.filter((c) => c.path === SSIVC_REVOKE_PATH)
    expect(revokes.map((c) => c.auth)).toEqual(['Bearer tok-1', 'Bearer tok-2'])
  })

  it('a second 401 is a failure, not a loop', async () => {
    const { calls, fetchFn } = fakeSsivc({ revoke: () => Response.json({ status_code: '21', errors: ['Unauthenticated.'] }, { status: 401 }) })
    const err = await createSsivcRevoker('https://ssivc.example/api', signerAt({ t: 0 }), fetchFn)('did:zid:vc-1').catch((e) => e)
    expect(err.httpStatus).toBe(401)
    expect(calls.filter((c) => c.path === SSIVC_REVOKE_PATH)).toHaveLength(2)
  })

  it('throws an SsivcError with the HTTP status, SSIVC code and message on a refusal', async () => {
    const { fetchFn } = fakeSsivc({ revoke: () => Response.json({ status_code: '25', errors: ['No record found.'] }, { status: 400 }) })
    const err = await createSsivcRevoker('https://ssivc.example/api', signerAt({ t: 0 }), fetchFn)('did:zid:vc-1').catch((e) => e)
    expect(err).toBeInstanceOf(SsivcError)
    expect(err.httpStatus).toBe(400)
    expect(err.statusCode).toBe('25')
    expect(err.vcId).toBe('did:zid:vc-1')
    expect(err.message).toMatch(/HTTP 400: No record found\./)
  })

  it('a refused login sends no revoke and names the step', async () => {
    const calls: string[] = []
    const fetchFn = async (url: string): Promise<Response> => {
      const path = new URL(url).pathname.replace(/^\/api/, '')
      calls.push(path)
      if (path === '/preauth') return Response.json({ status_code: '00', data: { signMessage: SIGN_MESSAGE } })
      return Response.json({ status_code: '50', errors: ['Signature Verification failed.'] }, { status: 400 })
    }
    const err = await createSsivcRevoker('https://ssivc.example/api', signerAt({ t: 0 }), fetchFn)('did:zid:vc-1').catch((e) => e)
    expect(err.message).toMatch(/login failed at \/login .*Signature Verification failed/)
    expect(err.statusCode).toBe('50')
    expect(calls).not.toContain(SSIVC_REVOKE_PATH)
  })

  it('throws an SsivcError when the request cannot be sent', async () => {
    const revoke = createSsivcRevoker('https://ssivc.example/api', signerAt({ t: 0 }), async () => {
      throw new Error('ECONNRESET')
    })
    await expect(revoke('did:zid:vc-1')).rejects.toThrow(/ECONNRESET/)
  })

  it('maps the network to SSIVC chainId', () => {
    expect(ssivcChainId('zetrix:mainnet')).toBe(1)
    expect(ssivcChainId('zetrix:testnet')).toBe(2)
  })
})
