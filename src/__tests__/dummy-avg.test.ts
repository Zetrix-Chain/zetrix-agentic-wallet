import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createHmac } from 'node:crypto'
import { startDummyAvg, type DummyAvg } from '../../scripts/dummy-avg.mjs'

/**
 * The runnable stand-in gateway used for local integration while the real one is being built. It must speak the real
 * gateway's wire contract closely enough that switching to the real one changes only the base URL.
 */

const SECRET = 'dev-secret'
// did:zid: + the 32-byte key; the key is b001 + key hex + an 8-hex checksum (not checked here).
const KEY_HEX = 'a'.repeat(64)
const HOLDER_DID = `did:zid:${KEY_HEX}`
const HOLDER_KEY = `b001${KEY_HEX}deadbeef`

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url')
const jws = (payload: unknown) => `${b64url({ alg: 'EdDSA' })}.${b64url(payload)}.sig`

async function call(url: string, init: { method?: string; body?: unknown; auth?: boolean } = {}) {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { 'Content-Type': 'application/json', ...(init.auth ? { Authorization: 'Bearer dev' } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, any> }
}

describe('dummy gateway', () => {
  let avg: DummyAvg
  beforeAll(async () => {
    avg = await startDummyAvg({ port: 0, secret: SECRET })
  })
  afterAll(async () => {
    await avg.close()
  })

  async function open() {
    const r = await call(`${avg.url}/v1/verification/request`, { method: 'POST', body: { callbackUrl: null }, auth: true })
    expect(r.status).toBe(200)
    return r.body.object as { presentationId: string; nonce: string; expiresAt: string; status: string }
  }

  const submitBody = (id: string, nonce: string, over: Record<string, unknown> = {}, signed: Record<string, unknown> = {}) => ({
    presentation_id: id,
    vp_token: { holder: HOLDER_DID, proof: { jws: jws({ challenge: nonce, domain: avg.url, holder: HOLDER_DID, ...signed }) } },
    holder_binding: { signBlob: 'sig', publicKey: HOLDER_KEY },
    ...over,
  })

  it('walks request → definition → submit, and the result verifies with the HMAC secret', async () => {
    const req = await open()
    expect(req.status).toBe('PENDING')

    const def = await call(`${avg.url}/v1/presentation/${req.presentationId}`)
    expect(def.status).toBe(200)
    expect(def.body.object).toMatchObject({
      presentation_id: req.presentationId,
      nonce: req.nonce,
      response_uri: `${avg.url}/v1/presentation/submit`,
      response_mode: 'direct_post',
      credential_query: { credentials: [{ format: 'ldp_vc', claims: [{ path: ['(azw)VerifiedAgentCert', 'agentName'] }, { path: ['(azw)VerifiedAgentCert', 'ownerVerified'] }] }] },
    })

    const sub = await call(`${avg.url}/v1/presentation/submit`, { method: 'POST', body: submitBody(req.presentationId, req.nonce) })
    expect(sub.status).toBe(200)
    const signature = sub.headers.get('X-Callback-Signature')
    const timestamp = sub.headers.get('X-Callback-Timestamp')
    const payload = sub.body.object.signed_result as string
    expect(createHmac('sha256', SECRET).update(`${timestamp}.${payload}`, 'utf8').digest('base64')).toBe(signature)
    expect(JSON.parse(payload)).toMatchObject({ presentationId: req.presentationId, status: 'VERIFIED', verified: true })
  })

  it('refuses the service call without a bearer key', async () => {
    const r = await call(`${avg.url}/v1/verification/request`, { method: 'POST', body: {} })
    expect(r.status).toBe(401)
  })

  it('404 PROOF_REQUEST_NOT_FOUND for an unknown id', async () => {
    const r = await call(`${avg.url}/v1/presentation/nope`)
    expect(r.status).toBe(404)
    expect(r.body.messages[0].code).toBe('PROOF_REQUEST_NOT_FOUND')
  })

  it('400 INVALID_REQUEST when no holder public key is sent', async () => {
    const req = await open()
    const body = submitBody(req.presentationId, req.nonce, { holder_binding: undefined })
    const r = await call(`${avg.url}/v1/presentation/submit`, { method: 'POST', body })
    expect(r.status).toBe(400)
    expect(r.body.messages[0].code).toBe('INVALID_REQUEST')
  })

  it('400 HOLDER_KEY_MISMATCH when the key does not belong to the presentation holder', async () => {
    const req = await open()
    const body = submitBody(req.presentationId, req.nonce, { holder_public_key: `b001${'b'.repeat(64)}deadbeef` })
    const r = await call(`${avg.url}/v1/presentation/submit`, { method: 'POST', body })
    expect(r.status).toBe(400)
    expect(r.body.messages[0].code).toBe('HOLDER_KEY_MISMATCH')
  })

  it('400 CHALLENGE_MISMATCH when the signed domain is another verifier', async () => {
    const req = await open()
    const body = submitBody(req.presentationId, req.nonce, {}, { domain: 'https://attacker.example' })
    const r = await call(`${avg.url}/v1/presentation/submit`, { method: 'POST', body })
    expect(r.status).toBe(400)
    expect(r.body.messages[0].code).toBe('CHALLENGE_MISMATCH')
  })

  it('400 CHALLENGE_MISMATCH when the signed challenge is not the nonce', async () => {
    const req = await open()
    const body = submitBody(req.presentationId, req.nonce, {}, { challenge: 'other-nonce' })
    const r = await call(`${avg.url}/v1/presentation/submit`, { method: 'POST', body })
    expect(r.status).toBe(400)
    expect(r.body.messages[0].code).toBe('CHALLENGE_MISMATCH')
  })

  it('422 PROOF_REQUEST_ALREADY_USED on a second submit', async () => {
    const req = await open()
    const first = await call(`${avg.url}/v1/presentation/submit`, { method: 'POST', body: submitBody(req.presentationId, req.nonce) })
    expect(first.status).toBe(200)
    const again = await call(`${avg.url}/v1/presentation/submit`, { method: 'POST', body: submitBody(req.presentationId, req.nonce) })
    expect(again.status).toBe(422)
    expect(again.body.messages[0].code).toBe('PROOF_REQUEST_ALREADY_USED')
  })
})

describe('dummy gateway told to reject', () => {
  it('returns a signed REJECTED result with the real gateway\'s reason code', async () => {
    const avg = await startDummyAvg({ port: 0, secret: SECRET, reject: 'revoked' })
    try {
      const req = (await call(`${avg.url}/v1/verification/request`, { method: 'POST', body: {}, auth: true })).body.object
      const body = {
        presentation_id: req.presentationId,
        vp_token: { holder: HOLDER_DID, proof: { jws: jws({ challenge: req.nonce, domain: avg.url }) } },
        holder_public_key: HOLDER_KEY,
      }
      const r = await call(`${avg.url}/v1/presentation/submit`, { method: 'POST', body })
      expect(r.status).toBe(200)
      expect(JSON.parse(r.body.object.signed_result)).toMatchObject({ status: 'REJECTED', verified: false, reasonCode: 'CREDENTIAL_REVOKED' })
    } finally {
      await avg.close()
    }
  })
})
