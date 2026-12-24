/**
 * The audience a presentation is made for: the origin of the verifier THIS WALLET PRESENTS TO.
 *
 * The verifier checks that a presentation names it as its audience, so a presentation made for one verifier is not accepted by another. The
 * audience is taken from the wallet's own configuration, the same verifier address the x401 client resolves and submits to, and NOT from
 * the challenge: the `request_uri` in a PROOF-REQUEST is whatever the resource server wrote. A hostile (or merely differently-hosted)
 * resource server could otherwise make the wallet sign an audience that no verifier it uses will accept, after which the challenge is spent.
 *
 * It is an origin: `scheme://host[:port]`, lower case, the default port dropped, no path. That is the form the verifier compares with the
 * origin of its own response address, so a bare host or a full URL would never match.
 */
import { defineConfig } from 'x401-zetrix-client'
import type { ZetrixNetwork } from 'x401-zetrix-client'
import { ProveRefusal } from './orchestrator/prove-refusal.js'

/** `scheme://host[:port]` of an http(s) URL, lower case, default port dropped; undefined when it is not one. */
export function originOf(url: string): string | undefined {
  try {
    const u = new URL(url.trim())
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined
    // URL.host already lower-cases the host and drops a default port for its own scheme.
    return `${u.protocol}//${u.host}`
  } catch {
    return undefined
  }
}

/**
 * The origin of the verifier the x401 client will present to: an explicit `OID4VP_BASE_URL` when one is set, otherwise the one the client
 * derives from the network. Resolved by the client's own `defineConfig`, so the two can never disagree. Undefined when neither gives a usable
 * address, in which case the presentation is simply not bound to an audience.
 */
export function verifierOrigin(config: { oid4vpBaseUrl?: string; network: string }): string | undefined {
  try {
    const resolved = defineConfig({ oid4vpBaseUrl: config.oid4vpBaseUrl, network: config.network as ZetrixNetwork })
    return originOf(resolved.oid4vpBaseUrl)
  } catch {
    return undefined
  }
}

/**
 * Refuses a challenge that is not aimed at the verifier in this wallet's own configuration. The client fetches and submits to
 * the configured verifier whatever the challenge says, so this is a second line: it stops a challenge naming another host
 * before any credential work or nonce use, and tells the agent plainly why. A challenge that names no address passes.
 */
export function assertChallengeTargetsVerifier(proofRequestHeader: string, verifierOriginValue: string): void {
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(proofRequestHeader.trim(), 'base64url').toString('utf8'))
  } catch {
    throw new ProveRefusal('INVALID_PROOF_REQUEST', 'The PROOF-REQUEST is not valid base64url JSON. Pass the header exactly as the service sent it.')
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    throw new ProveRefusal('INVALID_PROOF_REQUEST', 'The PROOF-REQUEST is not a JSON object. Pass the header exactly as the service sent it.')
  }
  const req = decoded as Record<string, unknown>
  if (typeof req.request_id !== 'string' || req.request_id.trim() === '') {
    throw new ProveRefusal('INVALID_PROOF_REQUEST', 'The PROOF-REQUEST has no request_id. Pass the header exactly as the service sent it.')
  }

  const vd = req.verification_data
  const named = [req.request_uri, typeof vd === 'object' && vd !== null ? (vd as Record<string, unknown>).requestUri : undefined]
  for (const address of named) {
    if (address === undefined) continue
    const origin = typeof address === 'string' ? originOf(address) : undefined
    if (origin !== verifierOriginValue) {
      const shown = origin ?? (typeof address === 'string' ? address.slice(0, 80) : 'a non-text value')
      throw new ProveRefusal(
        'UNTRUSTED_VERIFIER',
        `This challenge asks for a proof to be sent to ${shown}, which is not the verifier this wallet is configured to use. Nothing was presented.`,
      )
    }
  }
}

/** The `request_id` of a PROOF-REQUEST header. Call after {@link assertChallengeTargetsVerifier}, which has already checked it is there. */
export function challengeRequestId(proofRequestHeader: string): string {
  try {
    const decoded = JSON.parse(Buffer.from(proofRequestHeader.trim(), 'base64url').toString('utf8')) as Record<string, unknown>
    if (typeof decoded.request_id === 'string' && decoded.request_id.trim() !== '') return decoded.request_id
  } catch {
    // fall through to the refusal below
  }
  throw new ProveRefusal('INVALID_PROOF_REQUEST', 'The PROOF-REQUEST has no request_id. Pass the header exactly as the service sent it.')
}

/** The base URL of the verifier the x401 client presents to, resolved by the client's own `defineConfig`; undefined when there is none. */
export function verifierBaseUrl(config: { oid4vpBaseUrl?: string; network: string }): string | undefined {
  try {
    return defineConfig({ oid4vpBaseUrl: config.oid4vpBaseUrl, network: config.network as ZetrixNetwork }).oid4vpBaseUrl
  } catch {
    return undefined
  }
}
