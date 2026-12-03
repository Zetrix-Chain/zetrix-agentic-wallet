/**
 * Which verifier a presentation is made for, and how the AVG a proof request names is read.
 *
 * The verifier checks that a presentation names it as its audience, so a presentation made for one verifier is not accepted by
 * another. Now the verifier is the AVG the PROOF-REQUEST names, accepted only after prove_identity has found that same
 * AVG on the service's registry card (see mcp-tools.ts); the audience is that AVG's origin. Here only the form of the header is
 * checked ({@link proofRequestTarget}); nothing in this file trusts it.
 *
 * An audience is an origin: `scheme://host[:port]`, lower case, the default port dropped, no path. That is the form the verifier
 * compares with the origin of its own response address, so a bare host or a full URL would never match.
 */
import { defineConfig } from 'x401-zetrix-client'
import type { ZetrixNetwork } from 'x401-zetrix-client'
import { ProveRefusal } from './orchestrator/prove-refusal.js'
import { avgUrlProblem } from './avg-host.js'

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
 * The origin of the verifier the x401 client would present to from the wallet's configuration alone: an explicit
 * `oid4vpBaseUrl`, otherwise the one the client derives from the network. Only a fallback now, for a wallet built
 * without a per-request verifier. Undefined when neither gives a usable address.
 */
export function verifierOrigin(config: { oid4vpBaseUrl?: string; network: string }): string | undefined {
  try {
    const resolved = defineConfig({ oid4vpBaseUrl: config.oid4vpBaseUrl, network: config.network as ZetrixNetwork })
    return originOf(resolved.oid4vpBaseUrl)
  } catch {
    return undefined
  }
}

/** The AVG a proof request names, as read from its header. */
export interface ProofRequestTarget {
  requestId: string
  /** What the x401 client fetches `/v1/presentation/{id}` from and submits beside: the address before that path. */
  avgBaseUrl: string
  /** `scheme://host[:port]` of the AVG: compared with the registry card, and the audience the presentation is bound to. */
  avgOrigin: string
}

const invalid = (why: string) => new ProveRefusal('INVALID_PROOF_REQUEST', `${why} Pass the header exactly as the service sent it. Nothing was presented.`)

/**
 * Reads the AVG out of a PROOF-REQUEST header, or refuses with INVALID_PROOF_REQUEST. `request_uri` and
 * `verification_data.requestUri` must both be there and be the same address, an https URL with no user name, password, query or
 * fragment, whose path ends in `/v1/presentation/{request_id}`. Its host must pass {@link avgUrlProblem} for `network`: never a
 * private, link-local or otherwise non-public IP literal, and a loopback host (plain http allowed) only off mainnet. Host names
 * are not resolved, so this is a check of the literal only.
 *
 * The header is written by the service, so passing here proves nothing about the AVG: it is only well formed. Whether that
 * AVG may be presented to is the registry check in prove_identity.
 */
export function proofRequestTarget(proofRequestHeader: string, network: string): ProofRequestTarget {
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(proofRequestHeader.trim(), 'base64url').toString('utf8'))
  } catch {
    throw invalid('The PROOF-REQUEST is not valid base64url JSON.')
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) throw invalid('The PROOF-REQUEST is not a JSON object.')
  const req = decoded as Record<string, unknown>
  if (typeof req.request_id !== 'string' || req.request_id.trim() === '') throw invalid('The PROOF-REQUEST has no request_id.')
  const requestId = req.request_id

  const vd = req.verification_data
  const vdUri = typeof vd === 'object' && vd !== null ? (vd as Record<string, unknown>).requestUri : undefined
  if (typeof req.request_uri !== 'string' || typeof vdUri !== 'string') {
    throw invalid('The PROOF-REQUEST must carry both request_uri and verification_data.requestUri.')
  }
  if (req.request_uri !== vdUri) throw invalid('The PROOF-REQUEST names two different verifier addresses (request_uri and verification_data.requestUri).')

  let url: URL
  try {
    url = new URL(req.request_uri)
  } catch {
    throw invalid('The PROOF-REQUEST request_uri is not a URL.')
  }
  // Before any network call: the definition is read from this address before the registry has vouched for it.
  const hostProblem = avgUrlProblem(url, network)
  if (hostProblem !== undefined) {
    throw new ProveRefusal('INVALID_PROOF_REQUEST', `The PROOF-REQUEST request_uri ${hostProblem}. Nothing was presented. Tell the user; do not retry.`)
  }
  if (url.username !== '' || url.password !== '') throw invalid('The PROOF-REQUEST request_uri carries a user name or password.')
  if (url.search !== '' || url.hash !== '') throw invalid('The PROOF-REQUEST request_uri carries a query or fragment.')
  // The x401 client fetches `${base}/v1/presentation/${encodeURIComponent(id)}`: the address must be exactly that.
  const tail = `/v1/presentation/${encodeURIComponent(requestId)}`
  if (!url.pathname.endsWith(tail)) throw invalid('The PROOF-REQUEST request_uri is not the address of its own request (/v1/presentation/{request_id}).')

  const avgOrigin = `${url.protocol}//${url.host}`
  return { requestId, avgBaseUrl: `${avgOrigin}${url.pathname.slice(0, -tail.length)}`, avgOrigin }
}
