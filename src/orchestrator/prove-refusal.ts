/**
 * Why `prove_identity` declined to present. The CallTool handler surfaces a thrown error's `.code` as
 * `CODE: message`, so the agent can branch on the code and read the message for what to do next.
 */
export type ProveRefusalCode =
  | 'CREDENTIAL_NOT_HELD'
  | 'CREDENTIAL_EXPIRED'
  | 'CREDENTIAL_REVOKED'
  | 'UNTRUSTED_VERIFIER'
  | 'INVALID_PROOF_REQUEST'
  /** The service's request names no claims, and the credential has no default claims to share instead. Nothing was built. */
  | 'NO_DEFAULT_CLAIMS'
  /** The owner said no to sharing the personal claims the service asked for. Nothing was built; pass the code on to the service. */
  | 'DISCLOSURE_DECLINED'
  /** The verifier says the proof request is past its life (5 minutes at the gateway). Ask the service for a new one. */
  | 'PROOF_REQUEST_EXPIRED'
  /** The service asked for the owner's ID number, but the credential holds no ID type to share beside it. Nothing was built. */
  | 'OWNER_ID_TYPE_MISSING'
  /** The credential passed, or the only Verified one held, is an old AI Birthcert, which is no longer accepted. Nothing was built. */
  | 'AI_BIRTHCERT_RETIRED'
  // x401 version 2 (orchestrator/prove-service.ts). Nothing was sent for any of these, except where it says the service answered.
  /** The wallet was not told which call the challenge is for. */
  | 'MISSING_CALL_DETAILS'
  | 'INVALID_CALL_DETAILS'
  | 'REGISTRY_UNAVAILABLE'
  /** The service is not active in the Registry, or its card does not list the tool. */
  | 'SERVICE_NOT_LISTED'
  /** The challenge asks for more than the service's card allows. */
  | 'CLAIMS_OVER_CEILING'
  | 'PROOF_ENDPOINT_NOT_VERIFIED'
  /** The service has no Service Cert, it is revoked, or it could not be checked. Nothing is shared with or paid to it. */
  | 'SERVICE_CERT_INVALID'
  /** The URL is not on the service's list of verified endpoints. Nothing is sent to it. */
  | 'ENDPOINT_NOT_VERIFIED'
  /**
   * pay_and_fetch: the URL (or a redirect) is not https, carries a user name or password, or leads to this machine or a
   * private, link-local or otherwise non-public address (fetch-guard.ts). That request is not sent.
   */
  | 'DESTINATION_NOT_ALLOWED'
  | 'ID_ISSUER_NOT_ACCEPTED'
  | 'IDENTITY_VC_NOT_HELD'
  | 'POLICY_VC_NOT_HELD'
  | 'CLAIMS_NOT_HELD'
  | 'CREDENTIAL_UNREADABLE'
  | 'AGE_CHECK_NOT_SUPPORTED'
  | 'CHALLENGE_EXPIRED'
  | 'CHALLENGE_ALREADY_ANSWERED'
  | 'VP_BUILD_FAILED'
  | 'SIGN_FAILED'
  // What the owner's PolicyVC must allow before the wallet signs (orchestrator/pre-sign-checks.ts).
  /** The service's card has no tool permissions, or they cannot be read. */
  | 'SERVICE_POLICY_MISSING'
  | 'SERVICE_POLICY_UNREADABLE'
  | 'POLICY_VC_EXPIRED'
  /** The owner's PolicyVC does not enable the called tool. */
  | 'TOOL_NOT_ENABLED'
  /** The tool is enabled, but a setting the card gives it has no valid value in the PolicyVC. */
  | 'OWNER_SETTINGS_MISSING'
  /** The service changed the tool since the PolicyVC was issued; it stays off until the owner reviews. */
  | 'POLICY_REVIEW_NEEDED'
  /** The owner said no to a Tier 4 call. */
  | 'CALL_DECLINED'
  /** The service answered: it refused the proof. */
  | 'PROOF_DENIED'
  /** The proof was sent, but the service could not be reached or could not decide. */
  | 'PROOF_POST_FAILED'

/** What the agent does after a version 2 refusal: the same three steps the x401 client uses. */
export type ProveNextStep = 'stop' | 'new-challenge' | 'retry-later'

export class ProveRefusal extends Error {
  readonly code: ProveRefusalCode
  readonly next?: ProveNextStep

  constructor(code: ProveRefusalCode, message: string, next?: ProveNextStep) {
    // Only the message reaches the agent, so the step is said there too.
    super(next === undefined ? message : `${message} (next: ${next})`)
    if (next !== undefined) this.next = next
    this.name = 'ProveRefusal'
    this.code = code
  }
}
