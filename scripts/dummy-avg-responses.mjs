// DEV-ONLY. Not shipped in the npm package.
//
// The response bodies of a stand-in verification gateway, in the shapes the real gateway returns
// (agent-verification-gateway, hosted mode). Pure functions, shared by the in-test fake
// (src/__tests__/helpers/fake-avg.ts) and the runnable dummy (scripts/dummy-avg.mjs), so the two
// cannot drift apart.

/** The claims asked of a Verified Agent Cert, under the credential's `(azw)VerifiedAgentCert` root, as the gateway reads it. */
export const DUMMY_CLAIMS = ['agentName', 'ownerVerified']

/** The testnet Verified Agent Cert template id. */
export const TESTNET_VERIFIED_TEMPLATE_ID = 'did:zid:e5632efa730f2ab9e9939c4f45d5a9fa7f401c9e5782510bc6435e1224b9b526'

export const okCompat = (object) => ({ success: true, object })
export const failCompat = (code, message) => ({ success: false, messages: [{ type: 'ERROR', code, message }] })

export function buildQuery(templateId, claims = DUMMY_CLAIMS) {
  return { credentials: [{ id: templateId, format: 'ldp_vc', claims: claims.map((c) => ({ path: ['(azw)VerifiedAgentCert', c] })) }] }
}

/** `GET /v1/presentation/{id}` */
export function presentationDefinition({ baseUrl, presentationId, nonce, templateId, state = 'state-1', service = { name: 'dummy', did: 'did:zid:dummy-service' }, claims = DUMMY_CLAIMS }) {
  return okCompat({
    presentation_id: presentationId,
    credential_query: buildQuery(templateId, claims),
    nonce,
    response_uri: `${baseUrl}/v1/presentation/submit`,
    response_mode: 'direct_post',
    state,
    abort_uri: `${baseUrl}/v1/presentation/abort`,
    service,
  })
}

/**
 * The signed-result payload string, built in the same key order as the real gateway, so an HMAC over it is what a
 * resource server recomputes. `reasonCode` is present only on a rejection.
 */
export function signedResultPayload({ presentationId, verified = true, claims = { agentName: 'agent', ownerVerified: 'true' }, reasonCode }) {
  const status = verified ? 'VERIFIED' : 'REJECTED'
  const claimsJson = verified ? JSON.stringify(claims) : '{}'
  return `{"presentationId":${JSON.stringify(presentationId)},"status":"${status}","verified":${verified},"verifiedClaims":${claimsJson}${reasonCode ? `,"reasonCode":"${reasonCode}"` : ''}}`
}

/** `POST /v1/presentation/submit` body; the signature and timestamp travel as X-Callback-Signature / X-Callback-Timestamp. */
export function submitResult({ presentationId, payload, timestamp, reasonCode }) {
  const verified = !reasonCode
  return okCompat({
    verified,
    status: verified ? 'VERIFIED' : 'REJECTED',
    presentation_id: presentationId,
    message: verified ? 'Verification successful.' : `Rejected: ${reasonCode}`,
    ...(reasonCode ? { error: { code: reasonCode, message: `Rejected: ${reasonCode}` } } : {}),
    timestamp,
    signed_result: payload,
  })
}
