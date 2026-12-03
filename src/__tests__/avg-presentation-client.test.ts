import { describe, expect, it, vi } from 'vitest'
import { avgPresentationClientAt, createAvgPresentationClient, isExpiredRequestError, MAX_DEFINITION_CHARS } from '../clients/avg-presentation-client.js'
import { endlessStream } from './helpers/endless-stream.js'

const BASE = 'https://avg.test'
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const definition = (over: Record<string, unknown> = {}) => ({
  success: true,
  object: {
    presentation_id: 'req-1',
    credential_query: { credentials: [{ id: 'tpl', claims: [{ path: ['verifiedAgentCert', 'agentName'] }] }] },
    nonce: 'n1',
    response_uri: `${BASE}/v1/presentation/submit`,
    state: 'st-1',
    service: { name: 'Acme Shop', did: 'did:zid:acme' },
    ...over,
  },
})
const codeOf = async (p: Promise<unknown>) => p.then(() => undefined, (err: { code?: string }) => err.code)

describe('AVG presentation client', () => {
  it('reads the claims, the service name and the state from the gateway, by request id', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, definition()))
    const out = await createAvgPresentationClient({ baseUrl: `${BASE}/`, fetchImpl }).preview('req-1')
    expect(fetchImpl).toHaveBeenCalledWith(`${BASE}/v1/presentation/req-1`, expect.objectContaining({ method: 'GET' }))
    expect(out).toEqual({ credentialQuery: definition().object.credential_query, serviceName: 'Acme Shop', serviceDid: 'did:zid:acme', state: 'st-1' })
  })

  // The AVG is named by the service's header and not yet checked when the definition is read, so the read is harmless.
  it('reads with no credentials, follows no redirect, and has a time limit', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, definition()))
    await createAvgPresentationClient({ baseUrl: BASE, fetchImpl }).preview('req-1')
    const init = fetchImpl.mock.calls[0]![1] as RequestInit
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.stringify(init.headers ?? {})).not.toMatch(/Authorization|X-Wallet/i)
  })

  it('refuses a definition larger than the size limit, declared or actual', async () => {
    const big = 'x'.repeat(MAX_DEFINITION_CHARS + 1)
    const declared = vi.fn().mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Length': String(MAX_DEFINITION_CHARS + 1) } }))
    await expect(createAvgPresentationClient({ baseUrl: BASE, fetchImpl: declared }).preview('req-1')).rejects.toThrow(/larger than any real one/)
    const actual = vi.fn().mockResolvedValue(json(200, definition({ padding: big })))
    await expect(createAvgPresentationClient({ baseUrl: BASE, fetchImpl: actual }).preview('req-1')).rejects.toThrow(/larger than any real one/)
  })

  // Found in review: the limit was checked only after the whole reply was buffered, and not at all without a content-length.
  it('stops reading an endless definition with no content-length just past the limit, and cancels the stream', async () => {
    const { stream, state } = endlessStream(64 * 1024)
    const fetchImpl = vi.fn().mockResolvedValue(new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } }))
    await expect(createAvgPresentationClient({ baseUrl: BASE, fetchImpl }).preview('req-1')).rejects.toThrow(/larger than any real one\. Nothing was presented/)
    expect(state.pulled).toBeLessThanOrEqual(MAX_DEFINITION_CHARS / (64 * 1024) + 2)
    expect(state.cancelled).toBe(true)
  })

  it('a 200 with no body is a definition it cannot read', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
    await expect(createAvgPresentationClient({ baseUrl: BASE, fetchImpl }).preview('req-1')).rejects.toThrow(/cannot read/)
  })

  it('a service without a did:zid comes back without one, for the caller to refuse', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, definition({ service: { name: 'Acme Shop' } })))
    expect((await createAvgPresentationClient({ baseUrl: BASE, fetchImpl }).preview('req-1')).serviceDid).toBeUndefined()
  })

  it('PROOF_REQUEST_EXPIRED on the gateway\'s 410', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(410, { success: false, messages: [{ code: 'PROOF_REQUEST_EXPIRED' }] }))
    expect(await codeOf(createAvgPresentationClient({ baseUrl: BASE, fetchImpl }).preview('req-1'))).toBe('PROOF_REQUEST_EXPIRED')
  })

  it('PROOF_REQUEST_EXPIRED when the definition carries an expiry already past', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, definition({ expires_at: '2026-01-01T00:00:00Z' })))
    const client = createAvgPresentationClient({ baseUrl: BASE, fetchImpl, now: () => Date.parse('2026-06-01T00:00:00Z') })
    expect(await codeOf(client.preview('req-1'))).toBe('PROOF_REQUEST_EXPIRED')
  })

  it('a plain error, saying nothing was presented, for another failure or an unreadable body', async () => {
    await expect(createAvgPresentationClient({ baseUrl: BASE, fetchImpl: vi.fn().mockResolvedValue(json(404, {})) }).preview('x')).rejects.toThrow(/404.*Nothing was presented/)
    await expect(createAvgPresentationClient({ baseUrl: BASE, fetchImpl: vi.fn().mockResolvedValue(json(200, { object: {} })) }).preview('x')).rejects.toThrow(/cannot read/)
    await expect(createAvgPresentationClient({ baseUrl: BASE, fetchImpl: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) }).preview('x')).rejects.toThrow(/could not be reached/)
  })

  it('refuses a definition for another request id, so the owner is never asked about it', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, definition({ presentation_id: 'req-2' })))
    await expect(createAvgPresentationClient({ baseUrl: BASE, fetchImpl }).preview('req-1')).rejects.toThrow(/different proof request.*Nothing was presented/)
  })

  it('encodes the request id in the path', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, definition({ presentation_id: 'req 1' })))
    await createAvgPresentationClient({ baseUrl: BASE, fetchImpl }).preview('req 1')
    expect(fetchImpl).toHaveBeenCalledWith(`${BASE}/v1/presentation/req%201`, expect.anything())
  })

  it('no service name when the verifier sends none', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, definition({ service: undefined })))
    expect((await createAvgPresentationClient({ baseUrl: BASE, fetchImpl }).preview('req-1')).serviceName).toBeUndefined()
  })

  it('cancels with the request id and state, and reports a failure as false instead of throwing', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, { success: true }))
    expect(await createAvgPresentationClient({ baseUrl: BASE, fetchImpl }).abort('req-1', 'st-1')).toBe(true)
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${BASE}/v1/presentation/abort`)
    expect(JSON.parse(init.body as string)).toEqual({ presentation_id: 'req-1', state: 'st-1', reason: 'DISCLOSURE_DECLINED' })

    expect(await createAvgPresentationClient({ baseUrl: BASE, fetchImpl: vi.fn().mockResolvedValue(json(422, {})) }).abort('req-1', 'st-1')).toBe(false)
    expect(await createAvgPresentationClient({ baseUrl: BASE, fetchImpl: vi.fn().mockRejectedValue(new Error('down')) }).abort('req-1', undefined)).toBe(false)
  })
})

describe('isExpiredRequestError', () => {
  it('spots the x401 client\'s 410 on fetch or submit, and nothing else', () => {
    expect(isExpiredRequestError(new Error('OID4VP backend returned 410'))).toBe(true)
    expect(isExpiredRequestError(new Error('OID4VP backend returned 400: {"code":"PROOF_REQUEST_EXPIRED"}'))).toBe(true)
    expect(isExpiredRequestError(new Error('OID4VP backend returned 4100'))).toBe(false)
    expect(isExpiredRequestError(new Error('OID4VP backend returned 422'))).toBe(false)
    expect(isExpiredRequestError('410')).toBe(false)
  })
})

describe('avgPresentationClientAt (the wiring in main)', () => {
  it('reads from the AVG at the base the proof request named', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(200, definition()))
    try {
      await avgPresentationClientAt('https://avg-other.example/gw').preview('req-1')
      expect(String(fetchSpy.mock.calls[0]![0])).toBe('https://avg-other.example/gw/v1/presentation/req-1')
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
