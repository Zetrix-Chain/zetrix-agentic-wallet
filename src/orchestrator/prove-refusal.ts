/**
 * Why `prove_identity` declined to present. The CallTool handler surfaces a thrown error's `.code` as
 * `CODE: message`, so the agent can branch on the code and read the message for what to do next.
 */
export type ProveRefusalCode =
  | 'CREDENTIAL_NOT_HELD'
  | 'CREDENTIAL_EXPIRED'
  | 'CREDENTIAL_REVOKED'
  /** The AVG the proof request names is not the AVG on the service's registry card (or not the pinned one). */
  | 'UNTRUSTED_VERIFIER'
  | 'INVALID_PROOF_REQUEST'
  /** The service is not in the registry, not Listed, suspended, or its card names no AVG. */
  | 'SERVICE_NOT_LISTED'
  /** The registry could not be read in time, so the AVG could not be checked. Nothing is guessed. */
  | 'REGISTRY_UNAVAILABLE'
  /** The service's request names no claims, and the credential has no default claims to share instead. Nothing was built. */
  | 'NO_DEFAULT_CLAIMS'
  /** The owner said no to sharing the personal claims the service asked for. Nothing was built; pass the code on to the service. */
  | 'DISCLOSURE_DECLINED'
  /** The verifier says the proof request is past its life (5 minutes at the gateway). Ask the service for a new one. */
  | 'PROOF_REQUEST_EXPIRED'
  /** The service asked for the owner's ID number, but the credential holds no ID type to share beside it. Nothing was built. */
  | 'OWNER_ID_TYPE_MISSING'

export class ProveRefusal extends Error {
  readonly code: ProveRefusalCode

  constructor(code: ProveRefusalCode, message: string) {
    super(message)
    this.name = 'ProveRefusal'
    this.code = code
  }
}
