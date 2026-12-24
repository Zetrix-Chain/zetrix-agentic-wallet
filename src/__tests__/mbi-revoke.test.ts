/** MbiClient.revoke — the holder-authenticated MBI revoke call (POST /v1/vc/ext/revoke). */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { MbiClient, MbiError } from '../clients/mbi-client'

afterEach(() => {
  vi.unstubAllGlobals()
})

const sign = () => vi.fn().mockResolvedValue({ signBlob: 'sig-hex', publicKey: 'b001pk' })
const resp = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) })
const mbi = new MbiClient('https://mbi.test/')

describe('MbiClient.revoke', () => {
  it('posts vcId and reason to /v1/vc/ext/revoke with signed headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(resp(200, { code: 0, data: { eventId: 'ev-1' } }))
    vi.stubGlobal('fetch', fetchMock)
    const signer = sign()

    await mbi.revoke('did:zid:vc-1', 'PolicyVC replaced', signer)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://mbi.test/v1/vc/ext/revoke')
    expect(init.method).toBe('POST')
    expect(init.body).toBe('{"vcId":"did:zid:vc-1","reason":"PolicyVC replaced"}')
    expect(init.headers.signedData).toBe('sig-hex')
    expect(init.headers.publicKey).toBe('b001pk')
    expect(signer).toHaveBeenCalledTimes(1)
    expect(signer).toHaveBeenCalledWith(expect.stringMatching(/^POST\|\/v1\/vc\/ext\/revoke\|[0-9a-f]{64}\|/))
  })

  it('returns the eventId', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(resp(200, { code: 0, data: { eventId: 'ev-1' } })))
    await expect(mbi.revoke('vc-1', 'r', sign())).resolves.toEqual({ eventId: 'ev-1' })
  })

  it('maps 404 to not found or not ours', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(resp(404, { status: 404, message: 'VC not found' })))
    const e = await mbi.revoke('vc-1', 'r', sign()).catch((err) => err)
    expect(e).toBeInstanceOf(MbiError)
    expect(e.httpStatus).toBe(404)
    expect(String(e.message)).toMatch(/not found or not ours/)
  })

  it('throws on other non-2xx', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(resp(500, { status: 500, message: 'boom' })))
    const e = await mbi.revoke('vc-1', 'r', sign()).catch((err) => err)
    expect(e).toBeInstanceOf(MbiError)
    expect(e.httpStatus).toBe(500)
  })
})

describe('MbiClient.revokeStatus: telling "MBI did not answer" from an MBI answer', () => {
  it('marks a request that got no HTTP response as unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')))
    const e = await mbi.revokeStatus('vc-1', sign()).catch((err) => err)
    expect(e).toBeInstanceOf(MbiError)
    expect(e.unreachable).toBe(true)
  })

  it('does not mark an MBI error answer as unreachable (MBI answers 500 for "VC not found")', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(resp(500, { status: 500, message: 'VC not found: vc-1' })))
    const e = await mbi.revokeStatus('vc-1', sign()).catch((err) => err)
    expect(e).toBeInstanceOf(MbiError)
    expect(e.unreachable).toBeFalsy()
  })
})
