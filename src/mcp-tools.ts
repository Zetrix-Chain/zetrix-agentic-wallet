/**
 * createTools — the 28 agent-facing tools.
 *
 * Pure wiring: each tool composes an orchestrator + config. The concrete deps
 * (X401Wallet, x402 payer, MBI + Wallet-BE sign/pay) are built in index.ts
 * and injected here, so the tools unit-test without live services.
 *
 *   wallet_status                       — holder DID/address/network, owner DID + client-supplied held VCs
 *   prove_identity                      — x401 PROOF-REQUEST → PROOF-RESPONSE, version 1 (verifier) and 2 (service)
 *   prepare_service_call                — free: the action id, and any Tier 0 proof still held, for a call to a listed service
 *   pay_and_fetch                       — x402 pay-per-use
 *   subscribe_and_issue                 — MBI VC issuance (pay → settle → VC)
 *   create_holder_account               — HSM onboarding: create the account if it doesn't exist yet
 *   get_template_schema                 — free read of a template's declared attribute schema
 *   query_contract                      — read-only contract/account query
 *   request_agent_cert_verification   — start a myid SSIVC Verified Agent Cert session
 *   check_agent_cert_verification     — poll that session; advances a queued settlement; caches the VC once issued
 *   clear_stuck_payment_receipt         — last-resort, confirmation-gated discard of a stuck payment receipt
 *   credential_preflight                — free readiness/price check before a paid issuance
 *   get_policy_template_schema          — free read of a POLICY template's declared vocabulary
 *   get_my_policy                       — free read of the owner's deployed on-chain policies
 *   policy_preflight                    — free validation and plain-words reading of a draft policy
 *   check_policy_decision               — would this spend be permitted right now? (asks the PDP)
 *   write_policy                        — deploy a policy on chain, paying the fee over x402
 *   update_policy                       — replace a deployed policy's attributes and validity, paying the update fee
 *   remove_policy                       — remove a deployed policy (free; lifts its limits; needs confirm)
 *   check_policy_write                  — resume a paid-for policy write or update from its receipt
 *   transfer_token                      — send native ZTX or any ZTP20 token to an address
 *   search_registry                     — free keyword search of the Zetrix Registry's listed services
 *   get_registry_entry                  — free read of one listed registry entry and its agent card
 *   get_service_policy                  — free read of a listed service's tool permissions and the owner's current choices
 *   set_service_policy                  — owner-confirmed change of those choices; issues a PolicyVC, free (two-step: summary, then confirmId)
 *   get_agent_profile                   — the owner's local description of this agent (role, purpose, autonomy, ...)
 *   set_agent_profile                   — owner-requested partial update of that profile; local only, never a credential
 */

import { agentCertChoice } from './orchestrator/agent-cert-choice.js'
import type { CardPolicySnapshotStore } from './clients/card-policy-cache.js'
import { access } from 'node:fs/promises'
import type { X401Wallet } from 'x401-zetrix-client'
import type { PresentedCredential, VcPresentInput } from './clients/mbi-vp-adapter.js'
import { chosenAlternative, requiredEntries, singleEntryQuery, type DcqlEntry } from './orchestrator/dcql-select.js'
import { proveIdentity } from './orchestrator/prove.js'
import { selectPresentableCredential, selectPresentableCredentials } from './orchestrator/present-credential.js'
import { ProveRefusal } from './orchestrator/prove-refusal.js'
import { isServiceProofRequest, prepareServiceCall, proveToService, readService, type PrepareServiceCallInput, type ServiceCallInput } from './orchestrator/prove-service.js'
import { checkEndpoint, checkServiceCert } from './orchestrator/service-trust.js'
import { createRegistryHosts } from './orchestrator/registry-hosts.js'
import type { ServiceProofClient } from './service-proof-client.js'
import { assertChallengeTargetsVerifier, challengeRequestId, verifierOrigin } from './x401-audience.js'
import { isExpiredRequestError, PROOF_REQUEST_EXPIRED_MESSAGE, type AvgPresentationClient } from './clients/avg-presentation-client.js'
import { consentIdFor, consentQuestion, disclosedClaims, displayServiceName, personalClaims, revealSetFor, withOwnerIdType } from './orchestrator/disclosure-consent.js'
import { proofRevealList } from './orchestrator/default-claims.js'
import {
  credentialId,
  describeCredentialStatus,
  statusForResult,
  withCachedCredentialStatus,
  type CredentialStatusChecker,
} from './orchestrator/credential-status.js'
import { payAndFetch, type PayFetch, type PayRequest } from './orchestrator/pay.js'
import {
  checkSearchInput,
  describeRegistryUnavailable,
  readRegistryEntry,
  searchRegistry,
  type HttpGet as RegistryHttpGet,
} from './clients/registry-client.js'
import { PolicyVcStoreError, revokeOldVcIds, type PendingPolicyVcOp, type PolicyVcStore } from './clients/policy-vc-store.js'
import { issuePolicyVc, runPendingPolicyVc, settleFailedRevokeOld, withServiceLock, type PolicyVcDeps, type PolicyVcOutcome, type PolicyVcRetryScheduler, policyVcExpiry } from './orchestrator/policy-vc.js'
import { buildPolicyVcSubject, checkPolicyChoices, reviewPolicyVc, sameTerms, type CardPolicy, type ChoiceProblem, type HeldPolicyVc, type PolicyTier, type ToolChoice } from './card-policy.js'
import { policyConfirmId, summarizePolicyChoices } from './orchestrator/policy-vc-summary.js'

const SERVICE_POLICY_UNAVAILABLE_ERROR = 'Service policies are not available in this wallet.'

/**
 * The listed service whose card carries no readable tool permissions, so get_service_policy and set_service_policy say so
 * rather than hand back the bare registry entry (which an agent could take as a successful change). A card policy that
 * could not be read keeps its policyProblem.
 */
function servicePolicyNone(read: Record<string, unknown>): { found: true; id: string; name: string; serviceDid: string; policyProblem?: string } {
  const entry = read.entry as { id: string; name: string; didZid: string }
  return {
    found: true,
    id: entry.id,
    name: entry.name,
    serviceDid: entry.didZid,
    ...(typeof read.policyProblem === 'string' ? { policyProblem: read.policyProblem } : {}),
  }
}

/** What an owner is told about a PolicyVC change still waiting to be applied. */
function describePendingPolicyVc(op: PendingPolicyVcOp): { op: PendingPolicyVcOp['op']; stage?: string; nextAt?: string; failed?: true; message: string } {
  const stage = op.op === 'replace' ? { stage: op.stage } : {}
  if (op.failed) {
    let message: string
    if (op.op === 'revoke_old') {
      message = 'The new PolicyVC is in place. The old one could not be confirmed revoked after several tries and the wallet has stopped retrying.'
    } else if (op.stage === 'revoking') {
      message = 'The change was not applied, ask the owner to confirm again. The old PolicyVC could not be revoked, so it still applies.'
    } else {
      message = `${op.oldVcId ? 'The old PolicyVC was already revoked and' : 'The'} new PolicyVC could not be issued, so no PolicyVC is in force now. Ask the owner to confirm the settings again.`
    }
    return { op: op.op, ...stage, failed: true, message }
  }
  const message =
    op.op === 'revoke_old'
      ? 'The new PolicyVC is in place. The old one is still being revoked and the wallet will keep retrying.'
      : op.stage === 'revoking'
        ? 'The old PolicyVC is being revoked before the new one is issued. It still applies until then; the wallet will keep retrying.'
        : 'The new PolicyVC has not been issued yet. The wallet will keep retrying.'
  return { op: op.op, ...stage, nextAt: op.nextAt, message }
}

/** What the owner is told about the result of issuing a PolicyVC, in plain words, one per outcome. */
/** `old`: whether a PolicyVC was held when issuing began, and whether it had been revoked by the time it stopped. */
function policyVcOutcomeMessage(outcome: PolicyVcOutcome, old: { held: boolean; revoked: boolean }): string {
  switch (outcome.status) {
    case 'issued':
      return outcome.revokedVcId
        ? 'The new PolicyVC is issued and the old one is revoked. The service uses the new choices now.'
        : 'The PolicyVC is issued. The service uses these choices now.'
    case 'revoke_pending':
      return 'The old PolicyVC could not be revoked yet, so it still applies and nothing new was issued. The wallet will keep retrying.'
    case 'issue_pending':
      return 'The old PolicyVC is revoked, but the new one is not issued yet, so the service cannot be used until the new one is issued. The wallet will keep retrying.'
    case 'revoked':
      return 'The old PolicyVC is revoked.'
    case 'failed':
      return outcome.stage === 'revoking'
        ? 'The old PolicyVC could not be revoked, so it still applies and nothing was changed. Ask the owner to confirm again.'
        : 'The new PolicyVC could not be issued. Ask the owner to confirm again.'
    case 'refused_paid':
      if (old.revoked) return 'The new PolicyVC would have cost money, so nothing was paid. The old PolicyVC was already revoked, so no PolicyVC is held now.'
      return old.held
        ? 'The new PolicyVC would have cost money, so nothing was paid and nothing was changed. The old PolicyVC still applies.'
        : 'The new PolicyVC would have cost money, so nothing was paid and none was issued.'
  }
}

function describeChoiceProblem(p: ChoiceProblem): string {
  switch (p.kind) {
    case 'unknown_tool':
      return `${p.tool} is not a tool of this service.`
    case 'recovery_tool':
      return `${p.tool} is an owner-only recovery tool and cannot be set.`
    case 'duplicate_tool':
      return `${p.tool} is listed more than once.`
    case 'missing_setting':
      return `${p.tool} is enabled but these settings are missing: ${p.keys.join(', ')}.`
    case 'extra_setting':
      return `${p.tool} has settings the service does not define: ${p.keys.join(', ')}.`
    case 'invalid_value':
      return `${p.tool}: the value for ${p.key} is not acceptable.`
  }
}

const REGISTRY_NOT_CONFIGURED_ERROR = 'The Zetrix Registry is not configured for this wallet, so services cannot be searched.'

export interface SearchRegistryInput {
  keyword?: string
  type?: string
  limit?: number
}
import { subscribeAndIssue, type SubscribeDeps, type SubscribeOpts, type SubscribeResult } from './orchestrator/subscribe.js'
import type { TokenBalanceResult } from './clients/token-balance-client.js'
import { createHolderAccount, type CreateAccount, type CreateHolderAccountInput, type ExistingAccount } from './orchestrator/onboard.js'
import type { CheckActivationStatus } from './orchestrator/wait-for-activation.js'
import { IdentityPairStoreError, type IdentityPairStore } from './clients/identity-pair-store.js'
import { type VcCacheStore, isVcValid } from './clients/vc-cache.js'
import {
  resolveTemplateAlias,
  deriveTemplateAttributes,
  validateTemplateAttributes,
  derivedAttributeKeys,
  resolvePassDesignId,
  isVerifiedAgentCertName,
  agentCertKindOfName,
} from './template-aliases.js'

/**
 * A name that mixes Basic and Verified wording ("Verified Agent Cert, not the basic one"). Guessing either
 * kind could issue the wrong credential, so it is asked about, with nothing priced, signed or paid.
 */
function unclearAgentCertKind(name: string): string {
  return (
    `"${name}" does not say clearly which Agent Cert it means: it has both Basic and Verified wording. Ask the user ` +
    `whether they want the Basic (self-declared) one or the Verified (owner identity checked) one, then use "Agent Cert" or ` +
    `"verified_agent_cert".`
  )
}

/** subscribe_and_issue's answer to an unclear name: nothing priced, signed or paid. */
function unclearAgentCertIssue(name: string): SubscribeResult {
  return { issued: false, reason: `${unclearAgentCertKind(name)} Nothing was paid.`, nextStep: 'follow_message' }
}

/** credential_preflight's answer to a missing or non-string `credential`: a blocker, nothing priced. */
function invalidPreflightInput(credential: unknown, blocker: string): PreflightResult {
  return {
    credential: typeof credential === 'string' ? credential : '',
    ready: false,
    balances: [],
    blockers: [blocker],
    notChecked: [],
    nextStep: 'resolve_blockers',
  }
}

/** credential_preflight's answer to an unclear name: a blocker, nothing priced. */
function unclearAgentCertPreflight(name: string): PreflightResult {
  return { credential: name, ready: false, balances: [], blockers: [unclearAgentCertKind(name)], notChecked: [], nextStep: 'resolve_blockers' }
}
import type { ContractQueryInput, ContractQueryResult } from './clients/contract-query-client.js'
import type {
  RequestAgentCertVerificationInput,
  RequestVerificationResult,
  CheckVerificationResult,
  ClearStuckPaymentReceiptInput,
  ClearStuckPaymentReceiptResult,
} from './orchestrator/verify-agent-cert.js'
import { missingNameInput, PREFLIGHT_CREDENTIAL_ACCEPTS, TEMPLATE_ID_ACCEPTS } from './required-input.js'
import { credentialPreflight, isVerifiedAgentCertCredential, VERIFIED_AGENT_CERT, type PreflightInput, type PreflightResult } from './orchestrator/preflight.js'
import { isSponsored } from './accept-selection.js'
import type { ContractQuery } from './clients/token-info-client.js'
import {
  declaredVocabulary,
  getTemplateById,
  getTemplateViaRegistry,
  readOwnerPolicies,
} from './clients/policy-read-client.js'
import { policyPreflight, unavailableResult, type DraftPolicy, type PolicyPreflightDeps } from './orchestrator/policy-preflight.js'
import { confirmTemplateId, deriveTemplateId, discoverTemplates } from './clients/policy-template-discovery.js'
import { checkPolicyDecision } from './orchestrator/policy-decision.js'
import type { DecisionRequest, PolicyDecisionClient } from './clients/policy-decision-client.js'
import type { VocabularyRead } from './clients/policy-vocabulary-client.js'
import { attachAttributeMeanings } from './orchestrator/policy-attribute-meanings.js'
import {
  writePolicy,
  updatePolicy,
  removePolicy,
  checkPolicyWrite,
  type CheckPolicyWriteInput,
  type RemovePolicyInput,
  type UpdatePolicyInput,
  type WritePolicyDeps,
  type WritePolicyInput,
} from './orchestrator/write-policy.js'
import { transferToken, type TransferDeps, type TransferOpts } from './orchestrator/transfer.js'
import { describeAttributes, type VerificationLinkInput, type VerificationLinkResult } from './orchestrator/verification-qr.js'
import { defaultRevealFor, type VerifiableCredentialKind } from './default-reveal.js'
import { AI_BIRTHCERT_RETIRED, isLegacyAiBirthcert, legacyIssuanceRefusal } from './agent-cert-templates.js'
import { findHeldAiBirthcert } from './retired-ai-birthcert.js'
import { revealablePaths, unresolvedRevealPaths } from './clients/mbi-vp-adapter.js'
import { applyProfileUpdate, type AgentProfileStore, type AgentProfileUpdate } from './clients/agent-profile-store.js'
import { revokeCredentialTool, type RevokeCredentialInput } from './orchestrator/revoke-credential.js'
import type { PolicyVcCascade } from './orchestrator/policy-vc-cascade.js'

const AGENT_PROFILE_UNAVAILABLE_ERROR = 'The agent profile is not available in this wallet.'

/** The most credentials wallet_status asks MBI about in one call; a longer client-supplied list is not checked past this. */
const MAX_STATUS_CHECKS = 10

export interface ToolDeps {
  config: {
    holderDid: string
    zetrixAddress: string
    network: string
    /** This wallet's own public key in Zetrix's encoded form (`b001...`), for wallet_status. Absent when unknown. */
    publicKey?: string
    /** The DID of the owner this agent acts for, for wallet_status. Absent when its stored file cannot be read. */
    ownerDid?: string
    /** Why there is no ownerDid, when its stored file cannot be read. */
    ownerDidUnavailable?: string
    /** Policy Registry address; undefined where the policy contracts are not deployed. */
    policyRegistryAddress?: string
    /** Policy Template address, for the id-only lookup the Registry does not proxy. */
    policyTemplateAddress?: string
    /** The publisher whose templates are offered when the caller names none; see Config. */
    policyTemplatePublisher?: string
    /** The Verified Agent Cert's templateId; undefined on a network where it is not confirmed. create_verification_qr prefers a credential of this template. */
    agentCertVerifiedTemplateId?: string
    /** The verifier prove_identity presents to (the verification gateway when configured); unset means the network default. */
    oid4vpBaseUrl?: string
  }
  /** Builds a per-request X401Wallet bound to the client-supplied VC. */
  makeWallet: (present: VcPresentInput) => X401Wallet
  /** Template ids prove_identity may present when a verifier's query requires them; defaults to the Verified Agent Cert alone. */
  presentableTemplateIds?: readonly string[]
  /**
   * Reads what a proof request asks for (claims, service name) before any proof is built, and cancels one the owner refused.
   * Wired in production whenever the verifier address resolves; without it prove_identity cannot ask the owner and presents as before.
   */
  avgPresentation?: AvgPresentationClient
  /** Answers x401 version 2 challenges and keeps the Tier 0 proofs. One per process. Absent: version 2 is refused. */
  serviceProof?: ServiceProofClient
  /** The cert and Identity VC of each owner check, read for version 2. */
  identityPairs?: IdentityPairStore
  /**
   * The expiry reminders due now that were not given before (see expiry-reminders.ts), returned by wallet_status. Each call
   * records what it returns as given. Absent: wallet_status gives none.
   */
  expiryReminders?: () => Promise<import('./expiry-reminders.js').ExpiryReminder[]>
  /** revoke_credential: revokes one VC id at its issuer (SSIVC). Absent: the tool says revoking is not available here. */
  revokeVc?: (vcId: string) => Promise<void>
  /** revoke_credential: the issuer's revoke status (MBI), asked only after a revoke call failed. */
  vcRevoked?: (vcId: string) => Promise<boolean>
  /** revoke_credential: PolicyVCs follow a revoked Verified Agent Cert. Absent: the daily check catches it later. */
  policyVcCascade?: Pick<PolicyVcCascade, 'afterCredentialRevoked'>
  payer: PayFetch
  subscribeDeps: SubscribeDeps
  /** Optional chain-balance reader (e.g. via the connected zetrix-testnet MCP). */
  getBalances?: () => Promise<unknown>
  /**
   * Resolves a token symbol to its balance for the active network — backs wallet_status({ token }).
   * `balance` is in the asset's raw base units; `decimals` (null when unreadable) is what the
   * caller needs to render it, e.g. 473999900 with decimals 6 is 473.9999.
   */
  queryTokenBalance?: (token: string) => Promise<TokenBalanceResult>
  /** The configured MAX_PAYMENT_AMOUNT map, so preflight can report cap headroom without attempting a payment. */
  paymentCaps?: Record<string, string>
  /** True when the owner's spending policy governs an asset, so the default cap is not applied. */
  policyGoverns?: (asset: string) => Promise<boolean>
  /**
   * The RAW read-only contract seam, as distinct from `queryContract` below, which is the
   * higher-level wrapper. The policy client needs the raw form because it interprets the
   * query_rets envelope itself — specifically it reads the LAST entry, which the wrapper does not.
   */
  chainQuery: ContractQuery
  /** Read-only contract/account query, backing the query_contract tool. */
  queryContract: (input: ContractQueryInput) => Promise<ContractQueryResult>
  /** This wallet's agent profile (role, purpose, autonomy, ...), backing get_agent_profile and set_agent_profile. Absent: both report it is unavailable. */
  agentProfile?: AgentProfileStore
  /** The Zetrix Registry, backing search_registry and get_registry_entry. Absent: both report it is not configured. */
  registry?: { baseUrl: string; get: RegistryHttpGet; timeoutMs?: number }
  /** Each service card policy get_registry_entry reads, kept per version for the PolicyVC review (BR-17). Absent: not kept. */
  cardPolicySnapshots?: CardPolicySnapshotStore
  /** The owner's PolicyVC for a service: its record store, the issue/revoke dependencies, and the retry scheduler. Absent: get_service_policy reports it is not available. */
  policyVc?: { store: PolicyVcStore; ops: PolicyVcDeps; scheduler: PolicyVcRetryScheduler }
  /**
   * Deps for the transfer_token tool. Optional: omit to leave the server unable to move funds at
   * all, which is the safe default for a deployment that only needs identity + x402.
   */
  transferDeps?: TransferDeps
  /**
   * Checksum validator for `policy_preflight`, built by `buildAddressValidator`.
   *
   * NOT shared with `transfer_token`, despite several earlier comments in this repo saying it
   * was — including one in the round that set out to remove them, which miscounted the sites.
   * transfer_token takes `deps.transferDeps` and uses `TransferDeps.isValidAddress`, wired
   * separately from `buildTransferSafetyWiring` — a different object with its own identical-bodied
   * default. Setting this field to `() => true` would not touch transfer_token's gate at all.
   *
   * Two defaults, same body, each pinned by its own test. Worth consolidating one day; worth not
   * believing they already are.
   */
  isValidAddress?: (address: string) => boolean
  /**
   * The registered tokens and the decimals reader `policy_preflight` uses to name a token address and
   * state an amount in whole tokens. Built by `buildPreflightTokenDeps` — the same builder the
   * pre-payment check inside `write_policy` uses. Optional: without it those hints are absent.
   */
  preflightTokenDeps?: Pick<PolicyPreflightDeps, 'knownTokens' | 'describeUnit' | 'readVocabulary'>
  /**
   * The service's attribute vocabulary, which `get_policy_template_schema` attaches to what a template
   * declares. Optional: without it the schema is the chain's name and type only, as before.
   */
  readPolicyVocabulary?: () => Promise<VocabularyRead>
  /**
   * The Policy Decision Point client. Absent when no decision service is configured, which is the
   * normal state today — see `Config.policyDecisionUrl`. Its absence produces an `undetermined`
   * answer, never a permitted one.
   */
  policyDecisionClient?: PolicyDecisionClient
  /**
   * Everything `write_policy` and `check_policy_write` need, assembled in index.ts.
   *
   * Absent when no policy write service is configured for this network — its `client` field is
   * what carries that, so the tools still answer rather than disappearing from the tool list on
   * one network and not another.
   */
  policyWriteDeps?: WritePolicyDeps
  createAccount: CreateAccount
  /**
   * Persists a freshly created account locally so create_holder_account survives a restart.
   * The session's HSM password is added by the wiring in index.ts, not passed through here —
   * no credential crosses the tool boundary.
   */
  saveAccount: (account: ExistingAccount & { label?: string; purpose?: string }) => Promise<void>
  /** Ground-truth on-chain activation check — backs the polling create_holder_account does after minting a new account. */
  checkActivationStatus: CheckActivationStatus
  sleep: (ms: number) => Promise<void>
  /**
   * Local cache of previously-issued VCs (same store subscribe_and_issue writes to).
   * Optional — when omitted, wallet_status/prove_identity require the caller to pass
   * credentials explicitly, matching the original client-held-only behaviour.
   */
  cache?: VcCacheStore
  /**
   * Whether this wallet already holds a valid copy of a credential, answered locally (see held-credential.ts). Lets
   * credential_preflight say "you already have one" before anything is collected. Optional: without it nothing is checked.
   */
  findHeldCredential?: (credential: string) => Promise<import('./orchestrator/preflight.js').HeldCredential | undefined>
  /**
   * Drives myid's SSIVC Agent Cert session API. Optional in this type only so tests can omit
   * it — index.ts always wires it in practice; there is no config gate. Session creation is
   * x402-payment-gated (self-pay, capped by MAX_PAYMENT_AMOUNT), not bearer-token-gated.
   */
  /**
   * Backs create_verification_qr: presents a VC to MBI and builds MyID's link and QR for the reference id.
   * Optional in this type only so tests can omit it — index.ts always wires it; whether a link template is
   * configured is decided inside it, which is why an unconfigured wallet answers `created: false` with the reason.
   */
  createVerificationLink?: (input: VerificationLinkInput) => Promise<VerificationLinkResult>
  /**
   * Asks MBI whether a credential has been revoked (gap G8). Optional so tests can omit it; index.ts always wires it. It only
   * ever warns: it never throws and a failed check is `unknown`, so a presentation is never blocked by it.
   */
  credentialStatus?: CredentialStatusChecker
  verifyAgentCert?: {
    request: (input: RequestAgentCertVerificationInput) => Promise<RequestVerificationResult>
    check: () => Promise<CheckVerificationResult>
    clearStuckReceipt: (input: ClearStuckPaymentReceiptInput) => Promise<ClearStuckPaymentReceiptResult>
    /** An earlier payment the next request would reuse, for credential_preflight. Optional so tests can omit it. */
    findUnusedPayment?: () => Promise<{ agentName: string; linkOpen: boolean } | undefined>
  }
}

export interface WalletStatusInput {
  /** Client-held VCs to report. Omit to report whatever's in the local cache instead. */
  heldCredentials?: unknown[]
  /** Optional token symbol (e.g. "ZTX", "JMYR") or ZTP20 contract address to check its balance for the active network. */
  token?: string
  /**
   * Several tokens in one call, reported as `tokenBalances` in the order asked.
   *
   * Affordability almost always needs the fee token AND native gas together, and asking one at a
   * time is how "you hold the token but no gas" gets discovered as a second, separate dead end after
   * the first was already resolved. A failure for one token does not suppress the others — each
   * entry carries its own result or error.
   */
  tokens?: string[]
}

/** `service`, `tool`, `actionId`, `amount` and `destination` (ServiceCallInput) describe the call, and are read for version 2 only. */
export interface ProveIdentityInput extends ServiceCallInput {
  proofRequest: string
  /** Client-held VC to present. Omit to use the single valid cached VC, if there is exactly one. */
  vc?: unknown
  /** Dotted disclosure paths; omit to reveal what the verifier's query names, or the credential's default claims when it names none. */
  revealAttribute?: string[]
  /**
   * Optional issuer BBS+/Ed25519 keys, to bypass the ZID resolver when it's unreachable
   * (e.g. Cloudflare-gated). When set, the wallet skips resolution and uses these verbatim.
   */
  issuerKeys?: { bbsPublicKey: string; ed25519PublicKey: string }
  /**
   * The owner's answer to the question an earlier call returned (status OWNER_CONSENT_REQUIRED), with that call's consentId.
   * A yes counts only for the same request, service and claims; a no always stops the flow with DISCLOSURE_DECLINED.
   */
  ownerConsent?: { consentId: string; approved: boolean }
}

/** prove_identity's answer when the owner must be asked first. Nothing was built or sent. */
export interface OwnerConsentRequired {
  status: 'OWNER_CONSENT_REQUIRED'
  service: string
  question: string
  consentId: string
  personalClaims: string[]
  sharedWithoutAsking: string[]
  next: string
}

/** Cached VCs that are still within their validity window, if a cache is configured. */
async function loadValidCachedCredentials(cache?: VcCacheStore) {
  if (!cache) return []
  const all = await cache.list()
  return all.filter((entry) => isVcValid(entry))
}

/** Shared by both Agent Cert verification tools when verifyAgentCert isn't wired (see ToolDeps) — the live wallet (index.ts) wires it whenever SSIVC_BASE_URL resolves, which is always: both networks have a built-in default. */
const AGENT_CERT_NOT_CONFIGURED_ERROR =
  'Agent Cert verification is not configured on this wallet: verifyAgentCert was not wired at all, ' +
  'which the live wallet never does (both networks have a built-in SSIVC host).'

export function createTools(deps: ToolDeps) {
  const serviceProofDeps = {
    config: deps.config,
    registry: deps.registry,
    serviceProof: deps.serviceProof,
    identityPairs: deps.identityPairs,
    cache: deps.cache,
    policyVcs: deps.policyVc?.store,
    credentialStatus: deps.credentialStatus,
  }
  // The hosts of the Registry services read so far, so pay_and_fetch can refuse one of them without `service`.
  const registryHosts = createRegistryHosts()
  // Named rather than returned inline so credential_preflight can reuse get_template_schema's
  // template resolution and chain read rather than re-implementing them.
  const tools = {
    async wallet_status(input: WalletStatusInput = {}) {
      const balances = deps.getBalances ? await deps.getBalances() : undefined
      const tokenBalance = input.token && deps.queryTokenBalance ? await deps.queryTokenBalance(input.token) : undefined
      // Sequential, not Promise.all: each lookup is one or two chain reads, and a burst of them
      // against the node buys nothing on a list this short while making rate-limit behaviour harder
      // to reason about.
      let tokenBalances: TokenBalanceResult[] | undefined
      if (input.tokens?.length && deps.queryTokenBalance) {
        tokenBalances = []
        for (const t of input.tokens) tokenBalances.push(await deps.queryTokenBalance(t))
      }
      const credentials = input.heldCredentials ?? (await loadValidCachedCredentials(deps.cache)).map((entry) => entry.vc)
      // Whether the issuer has revoked each one. Alongside the credentials, never inside them: a credential is signed and must be
      // passed on byte for byte. At most MAX_STATUS_CHECKS are asked about, concurrently; each check is bounded in time and never
      // throws, so this cannot fail wallet_status.
      const credentialStatus = deps.credentialStatus
        ? await Promise.all(
            credentials.slice(0, MAX_STATUS_CHECKS).map(async (vc) => ({ id: credentialId(vc), ...statusForResult(await deps.credentialStatus!(vc), false) })),
          )
        : undefined
      // Never throws (see expiry-reminders.ts), so this cannot fail wallet_status either.
      const expiryReminders = deps.expiryReminders ? await deps.expiryReminders() : []
      return {
        holderDid: deps.config.holderDid,
        zetrixAddress: deps.config.zetrixAddress,
        network: deps.config.network,
        ...(deps.config.publicKey ? { publicKey: deps.config.publicKey } : {}),
        ...(deps.config.ownerDid ? { ownerDid: deps.config.ownerDid } : {}),
        ...(deps.config.ownerDidUnavailable ? { ownerDidUnavailable: deps.config.ownerDidUnavailable } : {}),
        credentials,
        ...(credentialStatus !== undefined && credentialStatus.length > 0 ? { credentialStatus } : {}),
        ...(expiryReminders.length > 0 ? { expiryReminders } : {}),
        ...(balances !== undefined ? { balances } : {}),
        ...(tokenBalance !== undefined ? { tokenBalance } : {}),
        ...(tokenBalances !== undefined ? { tokenBalances } : {}),
      }
    },

    async prove_identity(input: ProveIdentityInput) {
      // The header says which version it is. Version 2 is answered at the service, so nothing below applies to it.
      if (isServiceProofRequest(input.proofRequest)) return proveToService(serviceProofDeps, input)

      // 1. The challenge must be aimed at the verifier in this wallet's own config. The origin is always resolvable once the
      //    client derives its network default; if it ever is not, the client's own same-origin submit check still applies.
      const origin = verifierOrigin(deps.config)
      if (origin !== undefined) assertChallengeTargetsVerifier(input.proofRequest, origin)

      // 2. Only credentials this wallet may present are used (today the Verified Agent Cert), from the cache or as passed; never
      //    a Basic one, never an expired one. The verifier's request is read first, since its query says which are required.
      //    Fail closed: without a way to read the request first, nothing is presented.
      const verifiedTemplateId = deps.config.agentCertVerifiedTemplateId
      if (input.vc === undefined && verifiedTemplateId === undefined) {
        throw new ProveRefusal('CREDENTIAL_NOT_HELD', 'No Verified Agent Cert template is configured for this network, so no credential can be presented.')
      }
      if (!deps.avgPresentation) {
        throw new Error('prove_identity cannot read the proof request at the verifier, so it cannot ask the owner first. Nothing was presented.')
      }
      const requestId = challengeRequestId(input.proofRequest)
      const preview = await deps.avgPresentation.preview(requestId)
      const service = displayServiceName(preview.serviceName)
      // No cache configured: nothing is held, so only an explicitly passed credential can be presented.
      const cache = deps.cache ?? { get: async () => null, set: async () => {}, list: async () => [], remove: async () => {} }
      // DCQL ids are verifier-chosen, so a query requiring at most one entry is answered exactly as before (the Verified credential,
      // entry id ignored). Only when two or more are required are ids matched strictly against the templates this wallet may present.
      const requiredCount = requiredEntries(preview.credentialQuery, () => true)
      const required = 'entries' in requiredCount ? requiredCount.entries.length : 0
      const selected: Array<{ queryId?: string; entry?: DcqlEntry; vc: unknown }> =
        required > 1
          ? await selectPresentableCredentials({
              cache,
              verifiedTemplateId: verifiedTemplateId ?? '',
              // The Verified template is always presentable; the host's list is added to it.
              presentableTemplateIds: [
                ...new Set([verifiedTemplateId, ...(deps.presentableTemplateIds ?? [])].filter((id): id is string => !!id)),
              ],
              credentialQuery: preview.credentialQuery,
              explicitVc: input.vc,
            })
          : await (async () => {
              const { vc } = await selectPresentableCredential({ cache, verifiedTemplateId: verifiedTemplateId ?? '', explicitVc: input.vc })
              // "Either A or B": only the alternative presented is revealed, never the claims of the others.
              const entry = chosenAlternative(preview.credentialQuery, vc, verifiedTemplateId ? [verifiedTemplateId] : [])
              return [{ vc, ...(entry ? { entry } : {}) }]
            })()
      const several = selected.length > 1
      if (several && input.revealAttribute !== undefined) {
        throw new ProveRefusal('INVALID_PROOF_REQUEST', `revealAttribute names the claims of one credential; this request asks for ${selected.length}. Nothing was presented.`)
      }

      // 3. Revocation is checked for every credential before presenting: a revoked one is refused. An unknown answer (MBI slow or
      //    down) is a warning and the proof is still made, since the verifier checks revocation on chain itself and refuses if unsure.
      const statuses = []
      for (const c of selected) {
        const st = deps.credentialStatus ? await deps.credentialStatus(c.vc) : undefined
        if (st?.state === 'revoked') {
          throw new ProveRefusal(
            'CREDENTIAL_REVOKED',
            `The issuer has revoked ${several ? `the credential for template ${c.queryId}` : 'this Verified Agent Cert'}, so it was not presented. Tell the owner; a new one must be issued with subscribe_and_issue.`,
          )
        }
        statuses.push(st)
      }
      // One credential's status is returned as today; with several, the first non-active one (else the first).
      const status = statuses.find((st) => st !== undefined && st.state !== 'active') ?? statuses[0]

      // 4. The owner is asked before any personal claim is shared, once for the whole request. The default claims go without
      //    asking, anything else waits for a yes bound to this request. A no stops here. With several credentials each claim is
      //    shown and bound as "<queryId>: <path>", so the same claim in two credentials is asked about twice.
      const presented: PresentedCredential[] = []
      const disclosed: string[] = []
      const personal: string[] = []
      for (const c of selected) {
        // Each credential with an entry (several, or the chosen one of "either A or B") is reduced to that entry so the
        // per-credential helpers below stay unchanged; one credential with no alternatives keeps the verifier's query.
        const credentialQuery = c.entry ? singleEntryQuery(c.entry) : preview.credentialQuery
        // Never an empty list, which MBI reads as "reveal all": a query naming no claims gets the credential's default claims.
        const revealOpts = {
          credentialQuery,
          vc: c.vc,
          revealAttribute: proofRevealList({ credentialQuery, vc: c.vc, revealAttribute: input.revealAttribute, network: deps.config.network }),
          network: deps.config.network,
        }
        // Built from this preview and passed to the wallet as is, so the proof reveals exactly what the owner was asked about
        // even if the x401 client's own fetch of the request were to come back different.
        presented.push({ queryId: c.queryId ?? '', vc: c.vc, revealAttribute: revealSetFor(revealOpts) })
        const d = disclosedClaims(revealOpts)
        const p = personalClaims(d)
        const label = (path: string) => (several ? `${c.queryId}: ${path}` : path)
        disclosed.push(...d.filter((path) => !p.includes(path)).map(label))
        personal.push(...p.map(label))
      }

      if (input.ownerConsent?.approved === false) {
        const cancelled = await deps.avgPresentation.abort(requestId, preview.state)
        throw new ProveRefusal(
          'DISCLOSURE_DECLINED',
          `The owner declined to share these details with ${service}, so no proof was made. ` +
            (cancelled ? 'The request was cancelled at the verifier. ' : 'The verifier could not be told; the request will expire on its own. ') +
            'Tell the service DISCLOSURE_DECLINED.',
        )
      }

      if (personal.length > 0) {
        const consentId = consentIdFor(requestId, service, personal)
        if (input.ownerConsent?.approved !== true || input.ownerConsent.consentId !== consentId) {
          const result: OwnerConsentRequired = {
            status: 'OWNER_CONSENT_REQUIRED',
            service,
            question: consentQuestion(service, personal),
            consentId,
            personalClaims: personal,
            sharedWithoutAsking: disclosed,
            next:
              'Nothing was shared. Ask the owner the question above in chat, word for word, and wait for their answer; do not answer for them. ' +
              'Then call prove_identity again with the same proofRequest and ownerConsent {consentId, approved: true or false}. ' +
              'The request expires a few minutes after the service sent it.',
          }
          return result
        }
      }

      // 5. Present.
      const wallet = deps.makeWallet(
        several
          ? { vc: presented[0].vc, credentials: presented, issuerKeys: input.issuerKeys }
          : { vc: presented[0].vc, revealAttribute: presented[0].revealAttribute, issuerKeys: input.issuerKeys },
      )
      let proof
      try {
        proof = await proveIdentity(wallet, input.proofRequest, deps.config.holderDid)
      } catch (err) {
        if (isExpiredRequestError(err)) throw new ProveRefusal('PROOF_REQUEST_EXPIRED', PROOF_REQUEST_EXPIRED_MESSAGE)
        throw err
      }
      return status === undefined ? proof : { ...proof, credentialStatus: statusForResult(status) }
    },

    /** The headers a call to a listed service starts with. Free; only the Registry is read. */
    prepare_service_call: (input: PrepareServiceCallInput = {}) => prepareServiceCall(serviceProofDeps, input),

    /**
     * A link and QR that open this wallet's credential in the MyID wallet. The credential is chosen the way prove_identity
     * chooses it, but a choice that cannot be made is an ordinary answer (`created: false` plus the reason) rather
     * than a thrown error, so the agent reads one result shape whether or not a link came back.
     */
    async create_verification_qr(input: { vc?: unknown; credential?: string; revealAttribute?: string[]; revealAll?: boolean; expiryMinutes?: number } = {}): Promise<VerificationLinkResult> {
      if (!deps.createVerificationLink) {
        return { created: false, reason: 'create_verification_qr is not configured on this wallet.' }
      }
      // Which kind to present, when the caller says. Anything else is refused rather than guessed: a wrong kind would show the
      // wrong credential to a person who is about to rely on it (QA saw the Verified credential presented for a request for the Basic one).
      const wanted = input.credential
      if (wanted !== undefined && wanted !== 'verified' && wanted !== 'basic') {
        return { created: false, reason: `credential must be "verified" or "basic", not ${JSON.stringify(wanted)}. Nothing was presented.` }
      }
      if (wanted !== undefined && input.vc !== undefined) {
        return { created: false, reason: 'pass either vc (the credential itself) or credential (which kind to present), not both. Nothing was presented.' }
      }
      // Read by claim root, so it is refused whatever the caller asks to reveal, and before anything is sent.
      if (isLegacyAiBirthcert(input.vc)) {
        return {
          created: false,
          reason:
            `${AI_BIRTHCERT_RETIRED}: this credential was issued under the old template, which is no longer accepted. Nothing was presented. ` +
            'Get an Agent Cert instead: request_agent_cert_verification for the Verified one, subscribe_and_issue for the Basic one.',
        }
      }
      let vc = input.vc
      let credentialUsed = 'the credential you supplied'
      let kind: VerifiableCredentialKind | undefined
      // The pass-design image(s) saved when the credential was issued, if the wallet holds it: the QR is not the only
      // picture a person may want in the chat.
      let savedPassImages: string[] | undefined
      // Nothing named and no revealAll: the wallet's standard minimal set applies (see default-reveal.ts).
      const wantsDefault = (input.revealAttribute === undefined || input.revealAttribute.length === 0) && input.revealAll !== true
      const verifiedId = deps.config.agentCertVerifiedTemplateId
      const basicId = resolveTemplateAlias('agent cert', deps.config.network)
      if (vc === undefined) {
        // Only the two credentials this wallet supports for human verification, in this order of preference. Any
        // other credential held (an older kind, say) is never picked for the caller; naming it means passing it.
        // An old AI Birthcert stored under either template (one collected before the template changed) is no longer accepted.
        const held = (await loadValidCachedCredentials(deps.cache)).filter((entry) => !isLegacyAiBirthcert(entry.vc))
        const heldUnder = (id: string | undefined) => (id ? held.find((entry) => entry.templateId === id) : undefined)
        const verified = heldUnder(verifiedId)
        const basic = heldUnder(basicId)
        const chosen = wanted === 'basic' ? basic : wanted === 'verified' ? verified : (verified ?? basic)
        // Nothing to present, and what the wallet still has of that kind is an old AI Birthcert: say so, not "none held".
        const retired = chosen ? undefined : await findHeldAiBirthcert(deps.cache, wanted === 'basic' ? 'basic' : 'verified')
        if (retired) {
          const label = retired.kind === 'verified' ? 'Verified' : 'Basic'
          const none = wanted === undefined ? 'neither a Verified Agent Cert nor a Basic Agent Cert' : `no valid ${label} Agent Cert`
          return {
            created: false,
            reason:
              `${AI_BIRTHCERT_RETIRED}: the wallet holds ${none}, only an old ${label} AI Birthcert, which is no longer accepted, so nothing was presented. ` +
              'Tell the user, and get an Agent Cert instead (a first issuance, not a renewal of the old one): ' +
              (retired.kind === 'verified' ? 'request_agent_cert_verification for the Verified one.' : 'subscribe_and_issue for the Basic one.'),
          }
        }
        if (!chosen && wanted === 'basic') {
          return {
            created: false,
            reason:
              'the wallet holds no valid Basic Agent Cert, so there is nothing to present as one. Nothing was presented in its place. ' +
              'subscribe_and_issue gets the Basic Agent Cert. Tell the user, and ask whether to present the Verified one instead.',
          }
        }
        if (!chosen && wanted === 'verified') {
          return {
            created: false,
            reason:
              'the wallet holds no valid Verified Agent Cert, so it cannot show proof that the owner was verified. Nothing was presented in its place. ' +
              'request_agent_cert_verification (then check_agent_cert_verification) gets one. Tell the user, and do not offer the Basic one as proof of verification.',
          }
        }
        if (!chosen) {
          return {
            created: false,
            reason:
              'the wallet holds neither a Verified Agent Cert nor a Basic Agent Cert, so there is nothing to present. ' +
              'Create one first: request_agent_cert_verification (then check_agent_cert_verification) gets the Verified Agent ' +
              'Cert, which is preferred, or subscribe_and_issue gets the Basic Agent Cert. Then call create_verification_qr again.',
          }
        }
        vc = chosen.vc
        savedPassImages = chosen.vcPassImagePaths
        const presentedVerified = chosen === verified
        credentialUsed = presentedVerified ? 'Verified Agent Cert' : 'Basic Agent Cert'
        kind = presentedVerified ? 'verified' : 'basic'
      } else if (wantsDefault && typeof vc === 'object' && vc !== null && !Array.isArray(vc)) {
        // A credential passed in gets the standard set only when it is one the wallet holds and recognises; for any
        // other the wallet has no standard set, so the caller has to say what to reveal.
        const id = (vc as { id?: unknown }).id
        const match = typeof id === 'string' ? (await loadValidCachedCredentials(deps.cache)).find((e) => (e.vc as { id?: unknown } | null)?.id === id) : undefined
        savedPassImages = match?.vcPassImagePaths
        if (match && match.templateId === verifiedId) kind = 'verified'
        else if (match && match.templateId === basicId) kind = 'basic'
      }
      // The holder check and the reveal check below both read the credential's fields, and a value that is not an
      // object (a JSON string is a common slip for a model) would skip them. Refuse it rather than let it through.
      if (typeof vc !== 'object' || vc === null || Array.isArray(vc)) {
        return { created: false, reason: 'vc must be the credential object itself, not a string, an array or null.' }
      }
      // MBI refuses a credential whose subject is not the signed-in holder, but the wallet need not spend a round
      // trip (and three signatures) to learn that a credential issued to someone else is not its own to present.
      const subject = (vc as { credentialSubject?: { id?: unknown } } | null)?.credentialSubject?.id
      if (typeof subject === 'string' && subject !== deps.config.holderDid) {
        return {
          created: false,
          reason: `the credential's subject is ${subject}, not this wallet (${deps.config.holderDid}) — a credential issued to someone else cannot be presented from here.`,
        }
      }
      let revealAttribute = input.revealAttribute
      let revealedByDefault = false
      if (wantsDefault && kind) {
        // Only the standard attributes the credential actually has; with its attributes out of view (nothing to
        // check against) the set goes on unfiltered and the orchestrator decides.
        // The set of the credential's own claim root.
        const standard = defaultRevealFor(kind, vc)
        const available = revealablePaths(vc)
        const chosenPaths = available.length === 0 ? standard : standard.filter((path) => available.includes(path))
        if (chosenPaths.length === 0) {
          return {
            created: false,
            reason:
              `none of the standard set (${standard.join(', ')}) is in this credential, so there is nothing to reveal by default. ` +
              'Name the attributes to reveal. ' +
              describeAttributes(vc),
          }
        }
        revealAttribute = chosenPaths
        revealedByDefault = true
      }
      // The owner's ID number never goes without its ID type, here as in prove_identity. Only a list of
      // full attribute paths is paired: anything else (a bare name, a parent, a credential that cannot be read) is passed on
      // unchanged for createVerificationLink to refuse, so pairing never turns a refused path into an accepted one.
      if (Array.isArray(revealAttribute) && revealAttribute.length > 0 && revealAttribute.every((p) => typeof p === 'string')) {
        const unresolved = unresolvedRevealPaths(revealAttribute, vc)
        if (unresolved !== null && unresolved.length === 0) {
          try {
            revealAttribute = withOwnerIdType(revealAttribute, vc)
          } catch (e) {
            if (e instanceof ProveRefusal) return { created: false, reason: `${e.code}: ${e.message}` }
            throw e
          }
        }
      }
      // Asked at the same time as the link is made; it only warns and never delays or blocks the link.
      const status = deps.credentialStatus ? deps.credentialStatus(vc) : undefined
      const result = await deps.createVerificationLink({
        vc,
        revealAttribute,
        revealAll: input.revealAll,
        expiryMinutes: input.expiryMinutes,
      })
      if (!result.created) return result
      const credentialStatus = status === undefined ? undefined : statusForResult(await status)
      const statusNote = credentialStatus === undefined ? undefined : describeCredentialStatus(credentialStatus)
      const passImages = savedPassImages ? await existingFiles(savedPassImages) : []
      // Say which credential was presented and what was revealed: the agent did not choose either, and the user
      // should be told. A Basic credential must not be passed off as an owner-verified one.
      const basicNote =
        kind === 'basic'
          ? " This is a Basic Agent Cert: it shows the agent's registered username only and does not mean the owner was verified, so do not describe the agent as owner-verified."
          : ''
      // The pass design is a picture of the credential, not of the QR code: say so, because an agent with both in hand
      // has been seen captioning the wrong one.
      const passNote =
        passImages.length > 0
          ? " The credential's pass design image is also returned (vcPassImagePaths): if the user wants to see it, send it as its own picture, captioned as the credential's pass design. It is not the QR code."
          : ''
      // The reply that answers the user carries the QR and the link together. QA saw the first answer to "what is the proof you are
      // verified?" go out with neither, and the link and the QR arrive only after a second and a third request.
      const sameReplyNote =
        ' Put the QR code and the link in the reply that answers the user now, with the QR code as its own picture; do not wait to be asked for them.'
      const extra = sameReplyNote + basicNote + passNote + (statusNote ? ` ${statusNote}` : '')
      return {
        ...result,
        credentialUsed,
        ...(kind !== undefined ? { credentialKind: kind } : {}),
        ...(credentialStatus !== undefined ? { credentialStatus } : {}),
        ...(revealedByDefault ? { revealedByDefault: true } : {}),
        ...(passImages.length > 0 ? { vcPassImagePaths: passImages } : {}),
        ...(extra ? { message: result.message + extra } : {}),
      }
    },

    /**
     * With `service`, the URL must be on that Registry service's verified list and its Service Cert good, before anything is
     * fetched, and no redirect is followed. Without it, a URL on the host of a Registry service the wallet has read is refused.
     */
    async pay_and_fetch(input: PayRequest & { service?: unknown }) {
      if (input.service === undefined || input.service === null) {
        const listed = registryHosts.serviceFor(input.url)
        if (listed) {
          throw new ProveRefusal(
            'MISSING_CALL_DETAILS',
            `This URL is on the domain of ${displayServiceName(listed.name)}, a service from the Zetrix Registry. Pass its entry id ${listed.id} as \`service\`, so the wallet can check the URL and the Service Cert first. Nothing was paid.`,
            'stop',
          )
        }
        return payAndFetch(deps.payer, input)
      }
      const { service, ...req } = input
      const { entry, agentCard } = await readService(serviceProofDeps, typeof service === 'string' ? service.trim() : '')
      registryHosts.note(entry, agentCard.verifiedEndpoints)
      checkEndpoint(entry, req.url, agentCard.verifiedEndpoints)
      await checkServiceCert(entry, deps.credentialStatus)
      return payAndFetch(deps.payer, req, { noRedirects: true })
    },

    async subscribe_and_issue(input: SubscribeOpts) {
      const badTemplateId = missingNameInput('templateId', input.templateId, TEMPLATE_ID_ACCEPTS)
      if (badTemplateId) return { issued: false, reason: `${badTemplateId} Nothing was paid.`, nextStep: 'follow_message' } satisfies SubscribeResult
      if (agentCertKindOfName(input.templateId) === 'unclear') return unclearAgentCertIssue(input.templateId)
      const resolved = resolveTemplateAlias(input.templateId, deps.config.network)
      const templateId = resolved ?? input.templateId
      // Never issued from a template, and never quietly downgraded to the Basic one. Checked by its id as well
      // as by name: a raw template id would otherwise carry owner fields the agent made up to MBI, and
      // the result would be cached where prove_identity looks for the Verified one.
      // Compared trimmed and case-folded (review round 2), so neither case nor stray whitespace gets a raw id past it.
      const sameId = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
      const verifiedTemplateId = deps.config.agentCertVerifiedTemplateId
      if (isVerifiedAgentCertName(input.templateId) || (verifiedTemplateId !== undefined && sameId(templateId, verifiedTemplateId))) {
        return {
          issued: false,
          reason:
            `"${input.templateId}" is the Verified Agent Cert, which this tool cannot issue: nothing was paid. Use ` +
            'request_agent_cert_verification for it. For the self-declared Basic Agent Cert, use the name "Agent Cert".',
        }
      }
      // A legacy Agent Cert template (replaced, no longer issued) is refused before anything is derived, priced, signed,
      // paid or sent.
      const retired = legacyIssuanceRefusal(templateId, deps.config.network)
      if (retired) return { issued: false, reason: retired, nextStep: 'follow_message' } satisfies SubscribeResult
      const attributes = deriveTemplateAttributes(templateId, deps.config.network, input.attributes ?? {})
      const errors = validateTemplateAttributes(templateId, deps.config.network, attributes)
      if (errors.length > 0) {
        return { issued: false, reason: errors.join('; ') }
      }
      // passDesignId is per-template (only the Basic Agent Cert has one configured so far — see
      // template-aliases.ts), never a wallet-wide default: resolved fresh per call so an unrelated
      // template's issuance never carries along a mismatched pass-design id. Explicitly setting the
      // key to undefined (rather than a conditional spread) matters if deps.subscribeDeps ever
      // carries an inherited value of its own — a spread can only add the key, never clear it —
      // which would otherwise let a stale id leak into the signed data payload.
      const passDesignId = resolvePassDesignId(templateId, deps.config.network)
      // Named in the price question, so the user's yes is to the kind they meant.
      const basicId = resolveTemplateAlias('agent cert', deps.config.network)
      const credentialLabel = basicId !== undefined && templateId === basicId ? 'Basic Agent Cert (self-declared, not identity-verified)' : undefined
      // A credential handed back from the cache was issued earlier: say whether it has since been revoked (a warning only).
      const result = await withCachedCredentialStatus(
        await subscribeAndIssue(
          { ...deps.subscribeDeps, passDesignId, ...(credentialLabel ? { credentialLabel } : {}) },
          { ...input, templateId, attributes },
        ),
        deps.credentialStatus,
      )
      if (!result.schema) return result
      // The caller never needs to know about a key the wallet fills in for them — agentDid is
      // always auto-filled from the wallet's own holderDid when a template declares it, and a
      // named alias (e.g. "id" derived from "agentUsername" for the legacy Agent Cert) may auto-derive
      // others. Hide both from the schema surfaced back to the caller/user.
      const hidden = new Set(['agentDid', ...derivedAttributeKeys(templateId, deps.config.network)])
      return {
        ...result,
        schema: {
          required: result.schema.required.filter((k) => !hidden.has(k)),
          optional: result.schema.optional.filter((k) => !hidden.has(k)),
        },
      }
    },

    /**
     * Free schema lookup. Previously the only way to ask "what does this template need?" was
     * subscribe_and_issue({ dryRun: true }) — a tool whose name reads as "this charges money", so
     * an agent reasoning about required fields had no obvious reason to reach for it. Reported
     * live: an agent discovered a newly-required attribute only by failing an issuance first.
     */
    async get_template_schema(input: { templateId: string }) {
      const badTemplateId = missingNameInput('templateId', input.templateId, TEMPLATE_ID_ACCEPTS)
      if (badTemplateId) return { templateId: input.templateId, error: badTemplateId }
      const resolved = resolveTemplateAlias(input.templateId, deps.config.network)
      const templateId = resolved ?? input.templateId
      if (!/^did:zid:/.test(templateId)) {
        return {
          templateId,
          error:
            `templateId must be a did:zid:... credential-definition id or a known template name, ` +
            `got "${input.templateId}"`,
        }
      }
      const fields = deps.subscribeDeps.resolveTemplateFields
        ? await deps.subscribeDeps.resolveTemplateFields(templateId)
        : null
      if (!fields) {
        // Distinguish "no attributes" from "couldn't look it up" — an empty schema would read as
        // "this template needs nothing", which would send the caller on to pay for a doomed issue.
        return {
          templateId,
          error: `template schema could not be read from chain for ${templateId} (unknown/inactive template, or node unavailable)`,
        }
      }
      const hidden = new Set(['agentDid', ...derivedAttributeKeys(templateId, deps.config.network)])
      return {
        templateId,
        schema: {
          required: fields.required.filter((k) => !hidden.has(k)),
          optional: fields.allKeys.filter((k) => !fields.required.includes(k) && !hidden.has(k)),
        },
      }
    },

    query_contract(input: ContractQueryInput) {
      return deps.queryContract(input)
    },

    create_holder_account(input: CreateHolderAccountInput) {
      return createHolderAccount(
        {
          create: deps.createAccount,
          getExistingAccount: () =>
            Promise.resolve(deps.config.zetrixAddress ? { zetrixAddress: deps.config.zetrixAddress, holderDid: deps.config.holderDid } : null),
          saveAccount: deps.saveAccount,
          checkActivationStatus: deps.checkActivationStatus,
          sleep: deps.sleep,
        },
        input,
      )
    },

    request_agent_cert_verification(input: RequestAgentCertVerificationInput) {
      if (!deps.verifyAgentCert) {
        return { error: AGENT_CERT_NOT_CONFIGURED_ERROR }
      }
      return deps.verifyAgentCert.request(input)
    },

    /**
     * One read-only answer to "can this wallet buy this, and what does it cost?", before any
     * application field is collected. Composes the free pieces that already exist — a phase-1 quote,
     * balances, the spending cap — into a single verdict, so the balance and the cap stop being two
     * sequential dead ends.
     */
    async credential_preflight(rawInput: PreflightInput) {
      const badCredential = missingNameInput('credential', rawInput.credential, PREFLIGHT_CREDENTIAL_ACCEPTS)
      if (badCredential) return invalidPreflightInput(rawInput.credential, badCredential)
      if (agentCertKindOfName(rawInput.credential) === 'unclear') return unclearAgentCertPreflight(rawInput.credential)
      // a loose name for the Verified one ("Verified Agent Cert") is the Verified one, never the Basic template.
      const input =
        isVerifiedAgentCertCredential(rawInput.credential) || isVerifiedAgentCertName(rawInput.credential)
          ? { ...rawInput, credential: VERIFIED_AGENT_CERT }
          : rawInput
      if (input.credential === VERIFIED_AGENT_CERT && !deps.verifyAgentCert) {
        // Not available here (mainnet, say): the agent must offer the Basic one only, not the Verified one it cannot issue.
        return {
          credential: input.credential,
          ready: false,
          balances: [],
          blockers: [AGENT_CERT_NOT_CONFIGURED_ERROR],
          notChecked: [],
          choice: agentCertChoice('verified', { unavailable: true }),
        }
      }
      if (!deps.queryTokenBalance) {
        return {
          credential: input.credential,
          ready: false,
          balances: [],
          blockers: ['This wallet cannot read balances, so readiness cannot be confirmed.'],
          notChecked: [],
        }
      }
      const basicId = resolveTemplateAlias('agent cert', deps.config.network)
      const isBasicAgentCert = (credential: string) =>
        basicId !== undefined && (credential === basicId || resolveTemplateAlias(credential, deps.config.network) === basicId)
      return credentialPreflight(
        {
          isBasicAgentCert,
          quoteVerified: (q) => deps.verifyAgentCert!.request(q as RequestAgentCertVerificationInput) as Promise<Record<string, unknown>>,
          quoteTemplate: async (templateId) => {
            const resolved = resolveTemplateAlias(templateId, deps.config.network) ?? templateId
            return priceTemplate(deps, tools, resolved)
          },
          queryTokenBalance: deps.queryTokenBalance,
          caps: deps.paymentCaps,
          policyGoverns: deps.policyGoverns,
          ...(deps.findHeldCredential ? { findHeld: deps.findHeldCredential } : {}),
          ...(deps.cache ? { findRetiredHeld: (kind: 'basic' | 'verified') => findHeldAiBirthcert(deps.cache, kind) } : {}),
          ...(deps.verifyAgentCert?.findUnusedPayment ? { findUnusedPayment: deps.verifyAgentCert.findUnusedPayment } : {}),
          // A legacy Agent Cert template: the refusal, not a quote (and nothing asked of MBI).
          issuanceRefusal: (credential) =>
            isVerifiedAgentCertCredential(credential)
              ? undefined
              : legacyIssuanceRefusal(resolveTemplateAlias(credential, deps.config.network) ?? credential, deps.config.network),
        },
        input,
      )
    },

    /**
     * Free vocabulary lookup. Prefers the Registry proxy when given publisher+policyKey, because
     * the Registry holds the Template address it trusts and the proxied reply also carries
     * templateAttributeIds. Falls back to a direct Template call for an id-only lookup, which the
     * Registry does not proxy.
     */
    async get_policy_template_schema(input: { templateId?: string; publisher?: string; policyKey?: string } = {}) {
      const registry = deps.config.policyRegistryAddress
      const templateContract = deps.config.policyTemplateAddress
      const defaultPublisher = deps.config.policyTemplatePublisher

      if (!registry && !templateContract) {
        return { error: `Policy contracts are not deployed on ${deps.config.network}.` }
      }

      // An explicit templateId wins, exactly as before. Nothing below changes that route.
      if (input.templateId) {
        if (!templateContract) {
          return {
            error: `A templateId lookup needs the policy template contract, which is not configured on ${deps.config.network}.`,
          }
        }
        const read = await getTemplateById(input.templateId, templateContract, deps.chainQuery)
        // A failed read stays a failure. Reporting it as found:false would tell the user their
        // template does not exist, which is a different and wrong instruction.
        if ('error' in read) return { error: read.detail }
        if (read.found === false) return { found: false }
        return {
          found: true,
          declared: [...declaredVocabulary(read.value).entries()].map(([name, type]) => ({ name, type })),
          ...(read.value.templateAttributeIds ? { templateAttributeIds: read.value.templateAttributeIds } : {}),
        }
      }

      // Everything else needs a publisher, and the wallet supplies one when the caller did not.
      // Without a default the caller used to be asked for an address it had no way to know, which
      // is what made "show me the policy template" a dead end for anyone with no deployed policy.
      const publisher = input.publisher || defaultPublisher
      if (!publisher) {
        return {
          error:
            `No template publisher is configured for ${deps.config.network}, so there is nothing to ` +
            `look up by default. Pass { publisher } to list a publisher's templates, { publisher, ` +
            `policyKey } to read one, or { templateId }.`,
        }
      }
      const publisherSource = input.publisher ? ('supplied' as const) : ('default' as const)

      // A key with no publisher of its own reads against the default one; a publisher with no key
      // lists everything that publisher has. No arguments at all lists the default publisher's.
      if (!input.policyKey) {
        if (!templateContract) {
          return {
            error: `Listing templates needs the policy template contract, which is not configured on ${deps.config.network}.`,
          }
        }
        const listing = await discoverTemplates(publisher, templateContract, deps.chainQuery)
        if ('error' in listing) return { error: listing.error }
        if (listing.found === false) return { found: false, publisher, publisherSource }
        return { ...listing, publisherSource }
      }

      // The Registry route carries `templateAttributeIds`; without a Registry the same template is read
      // through the Template contract by its derived id, so { policyKey } alone still works when only
      // the Template contract is configured. The id is confirmed below either way.
      const read = registry
        ? await getTemplateViaRegistry(publisher, input.policyKey, registry, deps.chainQuery)
        : await getTemplateById(deriveTemplateId(publisher, input.policyKey), templateContract as string, deps.chainQuery)
      if ('error' in read) return { error: read.detail }
      if (read.found === false) return { found: false, publisher, publisherSource }

      // The id the write path needs, and the one no read returns — derived, then CONFIRMED.
      const id = await confirmTemplateId(publisher, input.policyKey, templateContract, deps.chainQuery)
      return {
        found: true,
        publisher,
        publisherSource,
        ...(id.confirmed ? { templateId: id.templateId } : {}),
        templateIdConfirmed: id.confirmed,
        ...(id.confirmed ? {} : { templateIdNote: id.reason }),
        declared: [...declaredVocabulary(read.value).entries()].map(([name, type]) => ({ name, type })),
        // Present only on the Registry route; the id-only read does not return them. Carried
        // through rather than dropped, since it is the stated reason to prefer that route.
        ...(read.value.templateAttributeIds ? { templateAttributeIds: read.value.templateAttributeIds } : {}),
      }
    },

    /** The owner's deployed policies. 2 + N chain calls; warns above 50 keys. */
    async get_my_policy(input: { owner?: string } = {}) {
      const registry = deps.config.policyRegistryAddress
      if (!registry) return { error: `The policy registry is not deployed on ${deps.config.network}.` }
      const owner = input.owner ?? deps.config.zetrixAddress
      if (!owner) return { error: 'No owner address — pass one, or configure ZETRIX_ADDRESS.' }
      const owned = await readOwnerPolicies(owner, registry, deps.chainQuery)
      // The chain hands updatedAtBlock back as a NUMBER; update_policy sends it on as a STRING. Say so, per policy, rather
      // than leaving the agent to convert (and to guess) it.
      return {
        ...owned,
        policies: owned.policies.map((p) => {
          const block = 'found' in p.result && p.result.found === true ? p.result.value.policy.updatedAtBlock : undefined
          const asString = typeof block === 'number' && Number.isFinite(block) ? String(block) : typeof block === 'string' ? block : undefined
          if (asString === undefined || !/^\d+$/.test(asString)) return p
          return {
            ...p,
            forUpdate: {
              expectedUpdatedAtBlock: asString,
              note:
                'To change this policy with update_policy, pass this exact value (a string) as expectedUpdatedAtBlock. ' +
                'If the policy changes before you update it, the update is refused for free.',
            },
          }
        }),
      }
    },

    /** Validate a draft policy before anything signs or pays for it. Free, signs nothing. */
    async policy_preflight(input: DraftPolicy) {
      const registry = deps.config.policyRegistryAddress
      const templateContract = deps.config.policyTemplateAddress
      const network = deps.config.network

      if (!registry && !templateContract) {
        // A full PolicyPreflightResult, NOT a bare {error}. The design states twice that
        // notChecked appears on every result, precisely so a clean preflight is never read as
        // permission to spend — and mainnet, where no contract exists, is the network where that
        // warning matters most. Returning {error} here dropped it silently.
        return unavailableResult(
          typeof input?.policyKey === 'string' ? input.policyKey : '',
          `Policy contracts are not deployed on ${network}, so this draft could not be checked against a template.`,
          network,
        )
      }

      return policyPreflight(
        {
          network,
          // The same KIND of checksum gate transfer_token uses, not the same instance — see the
          // ToolDeps field doc. Read straight off deps; built by buildAddressValidator, which is
          // where it is tested.
          isValidAddress: deps.isValidAddress,
          ...deps.preflightTokenDeps,
          readTemplate: async (draft) =>
            // An explicit templateId wins. `draft.policyKey` is the key this policy would be
            // STORED under, which is not necessarily the template's key — preferring the pair
            // made an explicitly supplied templateId unreachable.
            draft.templateId && templateContract
              ? getTemplateById(draft.templateId, templateContract, deps.chainQuery)
              : draft.publisher && draft.policyKey && registry
                ? getTemplateViaRegistry(draft.publisher, draft.policyKey, registry, deps.chainQuery)
                : {
                    error: 'query_failed' as const,
                    detail:
                      'no template identifier supplied — pass templateId (call get_policy_template_schema ' +
                      'with no arguments to list the templates and their ids)',
                  },
        },
        input,
      )
    },

    /**
     * Would this spend be permitted right now? Asks the PDP, which is the only party that knows —
     * the cumulative spend a cap is measured against is off-chain state no contract read can see.
     *
     * Free of charge, but NOT free of consequence: an ALLOW reserves capacity for ~15 minutes.
     */
    async check_policy_decision(input: DecisionRequest) {
      return checkPolicyDecision(
        { client: deps.policyDecisionClient, network: deps.config.network },
        input,
      )
    },

    /**
     * Deploy a policy on chain, paying the fee over x402. PAYS REAL MONEY.
     *
     * Three phases: a free pre-check, a payment that writes nothing, and a collect that polls
     * until the settlement confirms. Between the second and third the money has moved and no
     * policy exists — that window is normal, and reporting it as failure is how a caller ends up
     * paying twice.
     */
    async write_policy(input: WritePolicyInput) {
      if (!deps.policyWriteDeps) {
        return {
          state: 'unavailable' as const,
          message: `Policy writes are not available on ${deps.config.network}. Nothing was paid.`,
        }
      }
      return writePolicy(deps.policyWriteDeps, input)
    },

    /**
     * Replace a deployed policy's attributes and validity window, paying the update fee over x402. PAYS REAL MONEY, and
     * only after a person has agreed (`confirm`). Every refusal that can be known first is free.
     */
    async update_policy(input: UpdatePolicyInput) {
      if (!deps.policyWriteDeps) {
        return {
          state: 'unavailable' as const,
          message: `Policy updates are not available on ${deps.config.network}. Nothing was paid.`,
        }
      }
      return updatePolicy(deps.policyWriteDeps, input)
    },

    /**
     * Remove a deployed policy. FREE, but it removes every limit the policy set, so nothing is sent without `confirm: true`
     * and it is reported as removed only once the chain no longer holds it.
     */
    async remove_policy(input: RemovePolicyInput) {
      if (!deps.policyWriteDeps) {
        return {
          state: 'unavailable' as const,
          message: `Policy removal is not available on ${deps.config.network}. Nothing was removed.`,
        }
      }
      return removePolicy(deps.policyWriteDeps, input)
    },

    /** Resume phase 3 from a stored receipt. FREE — this tool never pays, on any path. */
    async check_policy_write(input: CheckPolicyWriteInput = {}) {
      if (!deps.policyWriteDeps) {
        return {
          state: 'unavailable' as const,
          message: `Policy writes are not available on ${deps.config.network}.`,
        }
      }
      return checkPolicyWrite(deps.policyWriteDeps, input)
    },

    /**
     * The only tool that moves funds to an arbitrary destination. Every guard lives in the
     * orchestrator and runs before anything is signed — see orchestrator/transfer.ts.
     */
    transfer_token(input: TransferOpts) {
      if (!deps.transferDeps) {
        return Promise.resolve({
          sent: false,
          reason: 'transfer_token is not configured on this server (no transfer deps wired)',
        })
      }
      return transferToken(deps.transferDeps, input)
    },

    check_agent_cert_verification() {
      if (!deps.verifyAgentCert) {
        return { error: AGENT_CERT_NOT_CONFIGURED_ERROR }
      }
      return deps.verifyAgentCert.check()
    },

    clear_stuck_payment_receipt(input: ClearStuckPaymentReceiptInput = {}) {
      if (!deps.verifyAgentCert) {
        return { error: AGENT_CERT_NOT_CONFIGURED_ERROR }
      }
      return deps.verifyAgentCert.clearStuckReceipt(input)
    },

    /**
     * Search the Zetrix Registry for a listed service. Active (Listed) entries only; an empty match is an empty list, and
     * a registry that does not answer in 5 seconds is "registry unavailable" with no results, so no endpoint is guessed.
     */
    async search_registry(input: SearchRegistryInput = {}) {
      if (!deps.registry) return { error: REGISTRY_NOT_CONFIGURED_ERROR }
      const checked = checkSearchInput(input)
      if (!checked.ok) return { error: checked.error }
      const read = await searchRegistry(deps.registry.baseUrl, deps.registry.get, checked.query, deps.registry.timeoutMs)
      if (read.available) for (const entry of read.results) registryHosts.note(entry)
      if (!read.available) {
        return read.cause === 'rejected'
          ? { error: describeRegistryUnavailable(read) }
          : { error: describeRegistryUnavailable(read), registryUnavailable: true }
      }
      return {
        keyword: checked.query.keyword,
        ...(checked.query.type ? { type: checked.query.type } : {}),
        total: read.total,
        results: read.results,
        ...(read.skipped > 0 ? { skipped: read.skipped, note: `${read.skipped} malformed registry entr${read.skipped === 1 ? 'y was' : 'ies were'} left out.` } : {}),
      }
    },

    /** Read one registry entry through its public agent card. A suspended or removed entry is reported, never returned. */
    async get_registry_entry(input: { id?: string } = {}) {
      if (!deps.registry) return { error: REGISTRY_NOT_CONFIGURED_ERROR }
      const read = await readRegistryEntry(deps.registry.baseUrl, deps.registry.get, input.id ?? '', deps.registry.timeoutMs)
      if (!read.available) return { error: describeRegistryUnavailable(read), registryUnavailable: true }
      if (read.found) {
        const { entry, agentCard, policy } = read
        registryHosts.note(entry, agentCard.verifiedEndpoints)
        if (!policy) return { found: true, entry, agentCard, policy: null }
        if (!policy.ok) {
          return { found: true, entry, agentCard, policy: null, policyProblem: `The service's tool permissions cannot be read: ${policy.problem}.` }
        }
        // Kept per version, so a PolicyVC built from this card can later be compared with exactly it (BR-17). A failed
        // save only loses that exactness: the comparison falls back to the PolicyVC itself.
        if (deps.cardPolicySnapshots) {
          await deps.cardPolicySnapshots.put(entry.didZid, read.rawPolicy).catch(() => undefined)
        }
        return { found: true, entry, agentCard, policy: policy.policy }
      }
      switch (read.reason) {
        case 'bad_id':
          return { found: false, reason: read.reason, message: 'id must be a registry entry id (a uuid, as search_registry returns it).' }
        case 'not_found':
          return { found: false, reason: read.reason, message: 'No listed entry has this id (it may have been removed).' }
        case 'not_active':
          return {
            found: false,
            reason: read.reason,
            message: `This entry is ${read.listingState}, not active. Its details are not returned and it must not be used.`,
          }
      }
    },

    /**
     * The service's tools by tier and the PolicyVC the owner holds for it, so the owner can choose settings. Takes the
     * registry entry id, as get_registry_entry does, and answers a registry or card-policy problem the same way.
     */
    async get_service_policy(input: { id?: string } = {}): Promise<Record<string, unknown>> {
      const read = (await tools.get_registry_entry(input)) as Record<string, unknown>
      const policy = read.policy as CardPolicy | null | undefined
      if (read.found !== true) return read
      if (!policy) {
        const none = servicePolicyNone(read)
        return {
          ...none,
          message: none.policyProblem
            ? "This service's tool permissions cannot be read, so there are none to show or set."
            : 'This service lists no tool permissions, so there are none to show or set.',
        }
      }
      const pv = deps.policyVc
      if (!pv) return { error: SERVICE_POLICY_UNAVAILABLE_ERROR }
      const serviceDid = (read.entry as { didZid: string }).didZid

      // A replace is filed under the card's (new) template while the held PolicyVC stays under its own, so the held
      // record and the pending one are looked up separately, both by service.
      const lookup = async () => ({
        held: (await pv.store.findHeld(serviceDid))?.held,
        pending: (await pv.store.listPending()).find((r) => r.serviceDid === serviceDid),
      })
      // Picks up an op that came due while the wallet was down, under the lock set_service_policy also takes.
      const { held, pending: pendingRecord } = await withServiceLock(serviceDid, async () => {
        const before = await lookup()
        if (!before.pending) return before
        await runPendingPolicyVc(pv.ops, before.pending.templateDid, serviceDid)
        const after = await lookup()
        // Not due yet counts too: after a restart nothing else holds a timer for it.
        if (after.pending?.pending && !after.pending.pending.failed) {
          pv.scheduler.schedule(after.pending.templateDid, serviceDid, after.pending.pending.nextAt)
        }
        return after
      })
      const heldByTool = new Map((held?.terms.tools ?? []).map((t) => [t.tool, t]))
      const tiers: Array<{ tier: PolicyTier; tools: unknown[] }> = []
      for (const t of policy.tools) {
        if (t.tier === 'recovery') continue
        let group = tiers.find((g) => g.tier === t.tier)
        if (!group) tiers.push((group = { tier: t.tier, tools: [] }))
        const h = heldByTool.get(t.tool)
        group.tools.push({
          tool: t.tool,
          endpoint: t.endpoint,
          description: t.description,
          ownerSettings: t.ownerSettings,
          ...(h && h.tier === t.tier ? { current: { enable: h.enable, policy: h.policy } } : {}),
        })
      }

      let review: Record<string, unknown> = { status: 'none_held' }
      if (held) {
        const builtFrom = held.builtFrom ?? (await deps.cardPolicySnapshots?.get(serviceDid, held.terms.templateId, held.terms.serviceVersion).catch(() => null))
        const r = reviewPolicyVc({ serviceDid, card: policy, held: held.terms, builtFrom })
        if (r.status === 'current') review = { status: 'current' }
        else if (r.status === 'review_needed') review = { status: 'review_needed', changes: r.changes, untilReview: r.untilReview }
      }

      const verified = policyVcExpiry(await deps.findHeldCredential?.(VERIFIED_AGENT_CERT), deps.policyVc?.ops.now?.() ?? new Date()).ok
      return {
        serviceDid,
        templateDid: policy.templateDid,
        serviceVersion: policy.serviceVersion,
        verified,
        tiers,
        ownerOnly: policy.tools.filter((t) => t.tier === 'recovery').map((t) => t.tool),
        held: held ? { vcId: held.vcId, validUntil: held.validUntil, serviceVersion: held.terms.serviceVersion } : null,
        review,
        ...(pendingRecord?.pending ? { pending: describePendingPolicyVc(pendingRecord.pending) } : {}),
      }
    },

    /**
     * Sets the owner's PolicyVC for a service in two phases. Without a confirmId it only returns the summary and an id;
     * with one it recomputes everything and, if the id still matches, issues (revoking the held one first).
     */
    async set_service_policy(input: { id?: string; tools?: ToolChoice[]; confirmId?: string } = {}): Promise<Record<string, unknown>> {
      const read = (await tools.get_registry_entry({ id: input.id })) as Record<string, unknown>
      const card = read.policy as CardPolicy | null | undefined
      if (read.found !== true) return read
      if (!card) {
        const none = servicePolicyNone(read)
        return {
          ...none,
          changed: false,
          reason: none.policyProblem
            ? "This service's tool permissions cannot be read, so none can be set. Nothing was changed."
            : 'This service lists no tool permissions to set. Nothing was changed.',
        }
      }
      const pv = deps.policyVc
      if (!pv) return { error: SERVICE_POLICY_UNAVAILABLE_ERROR }
      const serviceDid = (read.entry as { didZid: string }).didZid

      if (!deps.config.agentCertVerifiedTemplateId) return { error: 'PolicyVCs are not available on this network yet.' }
      const cert = await deps.findHeldCredential?.(VERIFIED_AGENT_CERT)
      const expiry = policyVcExpiry(cert, pv.ops.now?.() ?? new Date())
      if (!expiry.ok) {
        if (expiry.reason === 'not_verified') return { error: 'Spending and PolicyVCs need a Verified Agent Cert.' }
        return {
          error:
            expiry.reason === 'expired'
              ? 'The Verified Agent Cert has expired, so no PolicyVC can be issued. Renew it first.'
              : 'The Verified Agent Cert carries no readable end date, so no PolicyVC can be issued.',
        }
      }
      const ownerDid = deps.config.ownerDid
      if (!ownerDid) {
        return { error: deps.config.ownerDidUnavailable ? `The owner is not known: ${deps.config.ownerDidUnavailable}` : 'The owner of this agent is not known, so no PolicyVC can be issued.' }
      }
      // A pending op can sit under a different template than the held PolicyVC, so look by service.
      const pendingOf = async () => (await pv.store.listPending()).find((r) => r.serviceDid === serviceDid)
      const blocking = await pendingOf()
      if (blocking?.pending && !blocking.pending.failed) {
        return { error: `A change for this service is still being applied (next try ${blocking.pending.nextAt}). Wait for it to finish.` }
      }
      const checked = checkPolicyChoices(card, input.tools ?? [])
      if (!checked.ok) return { error: 'These choices cannot be used.', problems: checked.problems.map(describeChoiceProblem) }

      const heldRecord = await pv.store.findHeld(serviceDid)
      const held = heldRecord?.held
      if (held && sameTerms(checked.tools, held.terms.tools) && held.terms.serviceVersion === card.serviceVersion && held.terms.templateId === card.templateDid) {
        return { status: 'NO_CHANGE', message: 'The PolicyVC already has these choices.' }
      }
      const summary = summarizePolicyChoices(card, checked.tools, held !== undefined)
      const confirmId = policyConfirmId({ serviceDid, templateDid: card.templateDid, serviceVersion: card.serviceVersion, tools: checked.tools, heldVcId: held?.vcId ?? null, ownerDid })
      if (input.confirmId === undefined) return { status: 'OWNER_CONFIRMATION_REQUIRED', summary, confirmId }
      if (input.confirmId !== confirmId) {
        return { error: 'This summary is out of date. Show the owner the new summary and ask again.', status: 'OWNER_CONFIRMATION_REQUIRED', summary, confirmId }
      }

      const subject = buildPolicyVcSubject({ card, serviceDid, ownerDid, tools: checked.tools })
      const terms: HeldPolicyVc = { templateId: card.templateDid, serviceDid, serviceVersion: card.serviceVersion, ownerDid, tools: checked.tools }
      // One lock section; issuePolicyVc and the store calls inside take no lock of their own.
      const result = await withServiceLock(serviceDid, async () => {
        // Another call may have changed things while this one waited for the lock: look again before acting.
        const nowRecord = await pv.store.findHeld(serviceDid)
        const nowHeld = nowRecord?.held
        if ((nowHeld?.vcId ?? null) !== (held?.vcId ?? null)) {
          const freshId = policyConfirmId({ serviceDid, templateDid: card.templateDid, serviceVersion: card.serviceVersion, tools: checked.tools, heldVcId: nowHeld?.vcId ?? null, ownerDid })
          return { stale: { summary: summarizePolicyChoices(card, checked.tools, nowHeld !== undefined), confirmId: freshId } }
        }
        const failed = await pendingOf()
        if (failed?.pending && !failed.pending.failed) return { blockedUntil: failed.pending.nextAt }
        if (failed?.pending?.failed && failed.pending.op === 'revoke_old') {
          // A failed revoke_old means an older PolicyVC is still live: revoke it first, or issuing would leave two besides the new one.
          if (!(await settleFailedRevokeOld(pv.ops, failed.templateDid, serviceDid, revokeOldVcIds(failed.pending)))) {
            const still = (await pendingOf())?.pending
            return { oldStillLive: still?.op === 'revoke_old' ? still.vcId : failed.pending.vcId }
          }
        } else if (failed?.pending?.failed) {
          await pv.store.clearPending(failed.templateDid, serviceDid)
        }
        const outcome = await issuePolicyVc(pv.ops, {
          templateDid: card.templateDid,
          serviceDid,
          subject,
          terms,
          validUntil: expiry.validUntil,
          builtFrom: card,
          ...(nowHeld && nowRecord ? { held: { ...nowHeld, templateDid: nowRecord.templateDid } } : {}),
        })
        const after = await pendingOf()
        if (after?.pending && !after.pending.failed) pv.scheduler.schedule(after.templateDid, serviceDid, after.pending.nextAt)
        const heldAfter = nowHeld ? (await pv.store.findHeld(serviceDid))?.held : undefined
        return { outcome, old: { held: nowHeld !== undefined, revoked: nowHeld !== undefined && heldAfter?.vcId !== nowHeld.vcId } }
      })
      if ('stale' in result) return { error: 'This summary is out of date. Show the owner the new summary and ask again.', status: 'OWNER_CONFIRMATION_REQUIRED', ...result.stale }
      if ('oldStillLive' in result) {
        return { error: 'An earlier PolicyVC for this service could not be confirmed revoked, so no new one was issued. Nothing was changed. Try again later.' }
      }
      if ('blockedUntil' in result) return { error: `A change for this service is still being applied (next try ${result.blockedUntil}). Wait for it to finish.` }
      return { ...result.outcome, message: policyVcOutcomeMessage(result.outcome, result.old) }
    },

    /** The owner's description of this agent, as last set. Nobody checks it; it is never a credential. */
    async get_agent_profile() {
      if (!deps.agentProfile) return { error: AGENT_PROFILE_UNAVAILABLE_ERROR }
      const read = await deps.agentProfile.read()
      if (read.kind === 'unreadable') return { available: false, message: `The saved agent profile cannot be read (${read.reason}). It is left as it is.` }
      return { available: true, verified: false, profile: read.profile }
    },

    /** Sets the fields the owner named and keeps the rest. Refuses, changing nothing, when any value is not acceptable. */
    async set_agent_profile(input: AgentProfileUpdate = {}) {
      const store = deps.agentProfile
      if (!store) return { error: AGENT_PROFILE_UNAVAILABLE_ERROR }
      // Read, change and write as one step: parallel calls in one turn must each build on the last one's result.
      return store.withLock(async () => {
        const read = await store.read()
        if (read.kind === 'unreadable') {
          return { updated: false, message: `The saved agent profile cannot be read (${read.reason}), so it is not overwritten. Nothing was changed.` }
        }
        const result = applyProfileUpdate(read.profile, input, new Date())
        if (!result.ok) return { updated: false, problems: result.problems, message: 'Nothing was changed.' }
        await store.write(result.profile)
        return { updated: true, changed: result.changed, profile: result.profile }
      })
    },

    /** Revokes the owner's Verified Agent Cert and its Identity VC, both, after the owner agreed to the summary. */
    async revoke_credential(input: RevokeCredentialInput = {}): Promise<Record<string, unknown>> {
      if (!deps.identityPairs || !deps.revokeVc) return { error: 'Revoking credentials is not available in this wallet. Nothing was revoked.' }
      try {
        return await revokeCredentialTool(
          { pairs: deps.identityPairs, revokeVc: deps.revokeVc, isRevoked: deps.vcRevoked, now: () => new Date(), cache: deps.cache, cascade: deps.policyVcCascade },
          input,
        )
      } catch (err) {
        if (err instanceof IdentityPairStoreError) return { error: `${err.message} Nothing was revoked.` }
        throw err
      }
    },
  }

  // A saved PolicyVC record that cannot be read is told to the owner; it is never treated as "no PolicyVC".
  for (const name of ['get_service_policy', 'set_service_policy'] as const) {
    const inner = tools[name] as (input?: never) => Promise<Record<string, unknown>>
    tools[name] = (async (input?: never) => {
      try {
        return await inner(input)
      } catch (err) {
        if (err instanceof PolicyVcStoreError) return { error: err.message }
        throw err
      }
    }) as never
  }

  // The service's description of each declared attribute rides beside what the chain returned. Wrapped
  // here rather than threaded through the four return sites above, so none of them can forget it.
  const readSchema = tools.get_policy_template_schema
  tools.get_policy_template_schema = (async (input: Parameters<typeof readSchema>[0] = {}) =>
    attachAttributeMeanings(await readSchema(input), deps.readPolicyVocabulary)) as typeof readSchema

  return tools
}

/**
 * Price a template credential for `credential_preflight`, and report its declared attributes.
 *
 * Prices via `POST /v1/vc/pay/quote`, which cannot issue. Pricing through `applyChallenge` would
 * mint a credential on a FREE template — there, `applyChallenge` *is* the real synchronous issuance
 * — making an irreversible side effect the cost of asking a question. (Since
 * subscribe_and_issue({ dryRun: true }) now prices the same safe way, so it is no longer the hazard
 * this note used to warn against; both paths now go through `/quote`.)
 *
 * It also means the price no longer depends on the caller having collected any attribute first,
 * which is the point of a preflight: MBI derives the amount from the resolved template, not from
 * the values supplied. The throwaway `data` below exists only to satisfy MBI's non-empty check and
 * is never shown to anyone or reused at issuance.
 *
 * **What the quoted amount is not.** MBI builds it from its own service-wide asset config, so it is
 * the price of credential issuance on that MBI instance rather than of this specific template —
 * every template currently quotes the same amount.
 *
 * Whether that amount will actually be charged is reported separately, by `paymentRequired`:
 * MBI issues for free when its service-wide flag is off, while `accepts[]` still carries
 * a full price. A missing flag means an older MBI without this field — unknown, not free.
 */
async function priceTemplate(
  deps: ToolDeps,
  tools: { get_template_schema: (input: { templateId: string }) => Promise<{ schema?: { required: string[]; optional: string[] }; error?: string }> },
  templateId: string,
): Promise<Record<string, unknown>> {
  const schemaResult = await tools.get_template_schema({ templateId })
  const schema = schemaResult.schema

  // A malformed templateId is already known to be unusable here, and it names the problem far more
  // precisely than MBI's generic "Template not found, inactive, or not issued by the configured
  // issuer" — so report it rather than spending a round trip to be told something vaguer.
  if (!schema && schemaResult.error) {
    return { reason: schemaResult.error }
  }

  const quoteFn = deps.subscribeDeps.mbi.quote
  if (!quoteFn) {
    return { reason: 'this wallet cannot price template credentials (MBI quote unavailable)', ...(schema ? { schema } : {}) }
  }

  let accepts
  let paymentRequired: boolean | undefined
  try {
    ;({ accepts, paymentRequired } = await quoteFn.call(deps.subscribeDeps.mbi, templateId, { preflight: 'quote-only' }))
  } catch (err) {
    return { reason: (err as Error).message, ...(schema ? { schema } : {}) }
  }

  const accept = accepts?.[0]
  if (!accept) return { reason: 'MBI quoted no payment options for this template', ...(schema ? { schema } : {}) }

  return {
    quote: {
      asset: accept.asset,
      maxAmountRequired: accept.maxAmountRequired,
      payTo: accept.payTo,
      // Stated either way: preflight reads a missing gasModel as self-pay, so silence here would be
      // indistinguishable from a deliberate "you pay the gas".
      gasModel: isSponsored(accept) ? 'sponsored' : 'self',
      // Carried through: this is the only thing in the response that
      // says whether `maxAmountRequired` will actually be charged, and preflight gates on it.
      ...(paymentRequired === undefined ? {} : { paymentRequired }),
    },
    ...(schema ? { schema } : {}),
  }
}

export type Tools = ReturnType<typeof createTools>

/** The paths that still exist on disk: a saved pass image the wallet's state volume has lost must not be offered. */
async function existingFiles(paths: string[]): Promise<string[]> {
  const found: string[] = []
  for (const path of paths) {
    try {
      await access(path)
      found.push(path)
    } catch {
      /* gone: leave it out */
    }
  }
  return found
}
