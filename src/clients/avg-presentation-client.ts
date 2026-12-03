/**
 * Reads what a proof request asks for, and cancels one, at the verification gateway (AVG) the proof request names.
 *
 * prove_identity needs the claims and the service BEFORE any proof is built: the service's did:zid to look its card up in the
 * registry, and its name and the claims to ask the owner first. The x401 client fetches the same definition
 * inside `respondToChallenge` but keeps neither the service nor a way to stop in between, so the wallet reads it once on its own.
 * The gateway's GET has no side effects, so reading it twice is safe.
 *
 * The AVG here is named by the service's header and not yet checked when `preview` runs, so the read is kept harmless: a GET with
 * no credentials and no wallet headers, no redirects followed, a time limit and a size limit that holds while the body is read
 * (bounded-body.ts). The caller has already refused anything that is not https, and any private or link-local IP literal
 * (plain http and loopback only off mainnet; see avg-host.ts).
 *
 * The cancel is used when the owner says no: the request is closed at once instead of being left open until it expires.
 */
import { ProveRefusal } from '../orchestrator/prove-refusal.js'
import { BodyTooLargeError, readBoundedText } from './bounded-body.js'

export interface PresentationPreview {
  credentialQuery: unknown
  /** The service's name as the gateway serves it; undefined when the verifier sends none. */
  serviceName?: string
  /** The service's did:zid as the gateway serves it; undefined when the verifier sends none. */
  serviceDid?: string
  /** The correlation value the gateway wants back on a cancel. */
  state?: string
}

export interface AvgPresentationClient {
  preview(requestId: string): Promise<PresentationPreview>
  /** True when the gateway closed the request. Never throws: a failed cancel only leaves the request to expire. */
  abort(requestId: string, state: string | undefined): Promise<boolean>
}

const EXPIRED = 'The proof request has expired, so nothing was presented. Ask the service for a new one and try again.'

/** Longest definition read, in bytes; the read stops there. A real one is a few kilobytes. */
export const MAX_DEFINITION_CHARS = 256 * 1024

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)

export function createAvgPresentationClient(opts: {
  baseUrl: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  now?: () => number
}): AvgPresentationClient {
  const base = opts.baseUrl.replace(/\/+$/, '')
  const timeoutMs = opts.timeoutMs ?? 10_000
  const doFetch = opts.fetchImpl ?? ((input, init) => fetch(input, init))
  const now = opts.now ?? Date.now

  return {
    async preview(requestId) {
      let res: Response
      try {
        res = await doFetch(`${base}/v1/presentation/${encodeURIComponent(requestId)}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          credentials: 'omit',
          // A redirect would read the request from somewhere the proof request did not name.
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (cause) {
        throw new Error(`The verifier could not be reached to read the proof request (${(cause as Error).message}). Nothing was presented.`)
      }
      if (res.status === 410) throw new ProveRefusal('PROOF_REQUEST_EXPIRED', EXPIRED)
      if (!res.ok) throw new Error(`The verifier returned ${res.status} for the proof request. Nothing was presented.`)
      const tooLarge = () => new Error('The verifier returned a proof request larger than any real one. Nothing was presented.')
      // Fast path: a declared size over the limit is refused before any of the body is read.
      const declared = Number(res.headers?.get('content-length'))
      if (Number.isFinite(declared) && declared > MAX_DEFINITION_CHARS) {
        await res.body?.cancel().catch(() => undefined)
        throw tooLarge()
      }
      // Counted while it is read, so a body with no content-length (or a false one) is cut off at the limit, not buffered whole.
      let raw: string
      try {
        raw = await readBoundedText(res.body, MAX_DEFINITION_CHARS)
      } catch (err) {
        if (err instanceof BodyTooLargeError) throw tooLarge()
        raw = ''
      }
      let body: unknown
      try {
        body = JSON.parse(raw)
      } catch {
        body = undefined
      }
      const obj = isRecord(body) && isRecord(body.object) ? body.object : undefined
      if (obj === undefined || obj.credential_query === undefined) {
        throw new Error('The verifier returned a proof request this wallet cannot read. Nothing was presented.')
      }
      // The x401 client makes the same check on its own fetch; made here too, so the owner is never asked about another request.
      if (obj.presentation_id !== requestId) {
        throw new Error('The verifier returned a different proof request than the one asked for. Nothing was presented.')
      }
      const expiresAt = text(obj.expires_at)
      if (expiresAt !== undefined && Date.parse(expiresAt) <= now()) throw new ProveRefusal('PROOF_REQUEST_EXPIRED', EXPIRED)
      const service = isRecord(obj.service) ? obj.service : undefined
      return {
        credentialQuery: obj.credential_query,
        serviceName: text(service?.name),
        serviceDid: text(service?.did),
        state: text(obj.state),
      }
    },

    async abort(requestId, state) {
      try {
        const res = await doFetch(`${base}/v1/presentation/abort`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // `reason` is ignored by the gateway; an OID4VP verifier set by OID4VP_BASE_URL may require it.
          body: JSON.stringify({ presentation_id: requestId, ...(state !== undefined ? { state } : {}), reason: 'DISCLOSURE_DECLINED' }),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        })
        return res.ok
      } catch {
        return false
      }
    },
  }
}

/** True when an error from the x401 client is the verifier saying the request expired (410 on fetch or submit). */
export function isExpiredRequestError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : ''
  return /returned 410\b/.test(message) || message.includes('PROOF_REQUEST_EXPIRED')
}

export const PROOF_REQUEST_EXPIRED_MESSAGE = EXPIRED

/**
 * The client for the AVG a proof request names (its base, as read by `proofRequestTarget`). Built per request, since each
 * service's requests may name a different AVG; prove_identity checks that AVG against the registry before anything is presented.
 */
export function avgPresentationClientAt(baseUrl: string): AvgPresentationClient {
  return createAvgPresentationClient({ baseUrl })
}
