/**
 * Revoking a credential SSIVC issued: one `POST /v2/revoke` per VC id, as the wallet that holds it.
 *
 * `/v2/revoke` takes a user access token, not a signed body. The token comes from SSIVC's wallet login:
 *   1. `POST /preauth` {wallet_address, chainId} returns a `signMessage` text with a fresh blob in it.
 *   2. The wallet signs that whole text as UTF-8 (the HSM's sign-message, the same bytes a browser wallet signs).
 *   3. `POST /login` {signBlob, chainId, publicKey, blob: the whole text, address} returns the token. It lasts 3 days.
 * Then `POST /v2/revoke` {vc_id, remark} with `Authorization: Bearer <token>`. Every body is multipart/form-data.
 *
 * The token is kept in memory only, reused until it nears its end, and dropped on a 401: the next call logs in again,
 * once. Two revokes at the same time share one login.
 */

import { SsivcError } from './ssivc-client.js'

export const SSIVC_REVOKE_PATH = '/v2/revoke'
export const SSIVC_PREAUTH_PATH = '/preauth'
export const SSIVC_LOGIN_PATH = '/login'

/** SSIVC's token lasts 3 days. Log in again well before that, so a token never expires between two calls of a pair. */
export const SSIVC_TOKEN_REUSE_MS = 2 * 24 * 60 * 60 * 1000

/** The remark SSIVC stores with a revoke the owner asked for. */
export const SSIVC_REVOKE_REMARK = 'Revoked by the owner from the agent wallet'

/** A refused or failed revoke call, naming the VC id it was for. */
export class SsivcRevokeError extends SsivcError {
  constructor(message: string, readonly vcId: string, httpStatus?: number, statusCode?: string) {
    super(message, httpStatus, statusCode)
    this.name = 'SsivcRevokeError'
  }
}

/** SSIVC's `chainId`: 1 for the main network, 2 for the test network. */
export function ssivcChainId(network: string): 1 | 2 {
  return network.includes('testnet') ? 2 : 1
}

export interface SsivcLoginSigner {
  /** The holder wallet's address: the account SSIVC issued the credentials to. */
  address: string
  chainId: 1 | 2
  now: () => Date
  /** Signs a UTF-8 message with the holder key: Wallet BE sign-message. */
  signMessage: (message: string) => Promise<{ signBlob: string; publicKey: string }>
}

/** Revokes one VC at SSIVC. Resolves only on a 2xx; anything else throws an SsivcRevokeError naming the HTTP status. */
export type SsivcRevokeVc = (vcId: string) => Promise<void>

type FetchFn = (url: string, init: RequestInit) => Promise<Response>

interface Answer {
  status: number
  ok: boolean
  json?: { status_code?: string; message?: string; error?: string; errors?: string[] | string; data?: unknown }
  text: string
}

function formOf(fields: Record<string, string>): FormData {
  const fd = new FormData()
  for (const [k, v] of Object.entries(fields)) fd.append(k, v)
  return fd
}

function messageOf(a: Answer): string {
  const j = a.json
  if (!j) return a.text
  if (Array.isArray(j.errors) && j.errors.length) return j.errors.join('; ')
  if (typeof j.errors === 'string') return j.errors
  return j.message ?? j.error ?? a.text
}

/** The token from a login answer. The docs show `data: [token]`; UAT answers `data: "token"`. Both are read. */
function tokenOf(data: unknown): string | undefined {
  const t = Array.isArray(data) ? data[0] : data
  return typeof t === 'string' && t.length > 0 ? t : undefined
}

export function createSsivcRevoker(baseUrl: string, signer: SsivcLoginSigner, fetchFn: FetchFn = (url, init) => fetch(url, init)): SsivcRevokeVc {
  const base = baseUrl.replace(/\/+$/, '')
  let token: { value: string; at: number } | undefined
  let loggingIn: Promise<string> | undefined

  async function post(path: string, fields: Record<string, string>, bearer?: string): Promise<Answer> {
    const res = await fetchFn(`${base}${path}`, {
      method: 'POST',
      headers: { Accept: 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: formOf(fields),
    })
    const text = await res.text().catch(() => '')
    let json: Answer['json']
    try {
      json = JSON.parse(text) as Answer['json']
    } catch {
      /* not JSON: keep the raw text */
    }
    return { status: res.status, ok: res.ok, json, text }
  }

  async function login(vcId: string): Promise<string> {
    const step = async (path: string, fields: Record<string, string>): Promise<Answer> => {
      let a: Answer
      try {
        a = await post(path, fields)
      } catch (err) {
        throw new SsivcRevokeError(`SSIVC ${path} request failed: ${(err as Error).message}`, vcId)
      }
      if (!a.ok || a.json?.status_code !== '00') {
        throw new SsivcRevokeError(`SSIVC login failed at ${path} — HTTP ${a.status}: ${messageOf(a).slice(0, 300)}`, vcId, a.status, a.json?.status_code)
      }
      return a
    }
    const chainId = String(signer.chainId)
    const pre = await step(SSIVC_PREAUTH_PATH, { wallet_address: signer.address, chainId })
    const signMessage = (pre.json?.data as { signMessage?: unknown } | undefined)?.signMessage
    if (typeof signMessage !== 'string' || !signMessage) {
      throw new SsivcRevokeError(`SSIVC ${SSIVC_PREAUTH_PATH} answered without a message to sign`, vcId, pre.status)
    }
    const { signBlob, publicKey } = await signer.signMessage(signMessage)
    const done = await step(SSIVC_LOGIN_PATH, { signBlob, chainId, publicKey, blob: signMessage, address: signer.address })
    const value = tokenOf(done.json?.data)
    if (!value) throw new SsivcRevokeError(`SSIVC ${SSIVC_LOGIN_PATH} answered without a token`, vcId, done.status)
    token = { value, at: signer.now().getTime() }
    return value
  }

  function currentToken(vcId: string): Promise<string> {
    if (token && signer.now().getTime() - token.at < SSIVC_TOKEN_REUSE_MS) return Promise.resolve(token.value)
    loggingIn ??= login(vcId).finally(() => {
      loggingIn = undefined
    })
    return loggingIn
  }

  async function revokeOnce(vcId: string, bearer: string): Promise<Answer> {
    try {
      return await post(SSIVC_REVOKE_PATH, { vc_id: vcId, remark: SSIVC_REVOKE_REMARK }, bearer)
    } catch (err) {
      throw new SsivcRevokeError(`SSIVC ${SSIVC_REVOKE_PATH} request failed: ${(err as Error).message}`, vcId)
    }
  }

  return async (vcId) => {
    let bearer = await currentToken(vcId)
    let a = await revokeOnce(vcId, bearer)
    if (a.status === 401) {
      // The token was refused (expired or replaced by another login): log in again, once.
      if (token?.value === bearer) token = undefined
      bearer = await currentToken(vcId)
      a = await revokeOnce(vcId, bearer)
    }
    if (a.ok) return
    throw new SsivcRevokeError(`SSIVC revoke failed — HTTP ${a.status}: ${messageOf(a).slice(0, 300)}`, vcId, a.status, a.json?.status_code)
  }
}
