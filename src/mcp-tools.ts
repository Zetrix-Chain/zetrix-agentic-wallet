/**
 * createTools — the 23 agent-facing tools.
 *
 * Pure wiring: each tool composes an orchestrator + config. The concrete deps
 * (X401Wallet, x402 payer, MBI + Wallet-BE sign/pay) are built in index.ts
 * and injected here, so the tools unit-test without live services.
 *
 *   wallet_status                       — holder DID/address/network + client-supplied held VCs
 *   prove_identity                      — x401 PROOF-REQUEST → PROOF-RESPONSE
 *   pay_and_fetch                       — x402 pay-per-use
 *   subscribe_and_issue                 — MBI VC issuance (pay → settle → VC)
 *   create_holder_account               — HSM onboarding: create the account if it doesn't exist yet
 *   get_template_schema                 — free read of a template's declared attribute schema
 *   query_contract                      — read-only contract/account query
 *   request_ai_birthcert_verification   — start a myid SSIVC Verified AI Birthcert session
 *   check_ai_birthcert_verification     — poll that session; advances a queued settlement; caches the VC once issued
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
 */

import { aiBirthcertChoice } from './orchestrator/birthcert-choice.js'
import { access } from 'node:fs/promises'
import type { X401Wallet } from 'x401-zetrix-client'
import type { VcPresentInput } from './clients/mbi-vp-adapter.js'
import { proveIdentity } from './orchestrator/prove.js'
import { selectPresentableCredential } from './orchestrator/present-credential.js'
import { ProveRefusal } from './orchestrator/prove-refusal.js'
import { originOf, proofRequestTarget } from './x401-audience.js'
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
  createServiceCardLookup,
  describeRegistryUnavailable,
  readRegistryEntry,
  searchRegistry,
  type HttpGet as RegistryHttpGet,
  type ServiceCard,
  type ServiceCardLookup,
} from './clients/registry-client.js'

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
import { type VcCacheStore, isVcValid } from './clients/vc-cache.js'
import {
  resolveTemplateAlias,
  deriveTemplateAttributes,
  validateTemplateAttributes,
  derivedAttributeKeys,
  resolvePassDesignId,
  isVerifiedAiBirthcertName,
  aiBirthcertKindOfName,
} from './template-aliases.js'

/**
 * A name that mixes Basic and Verified wording. Guessing either
 * kind could issue the wrong credential, so it is asked about, with nothing priced, signed or paid.
 */
function unclearBirthcertKind(name: string): string {
  return (
    `"${name}" does not say clearly which AI Birthcert it means: it has both Basic and Verified wording. Ask the user ` +
    `whether they want the Basic (self-declared) one or the Verified (MyDigital ID) one, then use "AI Birthcert" or ` +
    `"verified_ai_birthcert".`
  )
}

/** subscribe_and_issue's answer to an unclear name: nothing priced, signed or paid. */
function unclearBirthcertIssue(name: string): SubscribeResult {
  return { issued: false, reason: `${unclearBirthcertKind(name)} Nothing was paid.`, nextStep: 'follow_message' }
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
function unclearBirthcertPreflight(name: string): PreflightResult {
  return { credential: name, ready: false, balances: [], blockers: [unclearBirthcertKind(name)], notChecked: [], nextStep: 'resolve_blockers' }
}
import type { ContractQueryInput, ContractQueryResult } from './clients/contract-query-client.js'
import type {
  RequestAiBirthcertVerificationInput,
  RequestVerificationResult,
  CheckVerificationResult,
  ClearStuckPaymentReceiptInput,
  ClearStuckPaymentReceiptResult,
} from './orchestrator/verify-ai-birthcert.js'
import { missingNameInput, PREFLIGHT_CREDENTIAL_ACCEPTS, TEMPLATE_ID_ACCEPTS } from './required-input.js'
import { credentialPreflight, VERIFIED_AI_BIRTHCERT, type PreflightInput, type PreflightResult } from './orchestrator/preflight.js'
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
import { revealablePaths, unresolvedRevealPaths } from './clients/mbi-vp-adapter.js'

/** The most credentials wallet_status asks MBI about in one call; a longer client-supplied list is not checked past this. */
const MAX_STATUS_CHECKS = 10

export interface ToolDeps {
  config: {
    holderDid: string
    zetrixAddress: string
    network: string
    /** This wallet's own public key in Zetrix's encoded form (`b001...`), for wallet_status. Absent when unknown. */
    publicKey?: string
    /** Policy Registry address; undefined where the policy contracts are not deployed. */
    policyRegistryAddress?: string
    /** Policy Template address, for the id-only lookup the Registry does not proxy. */
    policyTemplateAddress?: string
    /** The publisher whose templates are offered when the caller names none; see Config. */
    policyTemplatePublisher?: string
    /** The Verified AI Birthcert's templateId; undefined on a network where it is not confirmed. create_verification_qr prefers a credential of this template. */
    aiBirthcertVerifiedTemplateId?: string
    /**
     * The optional AVG pin: AVG_BASE_URL (else OID4VP_BASE_URL) as the operator set it, never the network default. When set,
     * prove_identity accepts only a proof request naming this AVG, and the registry check still applies. Unset: the AVG the
     * proof request names, accepted only when it is the AVG on the service's registry card.
     */
    verifierPin?: string
  }
  /**
   * Builds a per-request X401Wallet bound to the client-supplied VC, presenting to `verifierBaseUrl`: the AVG the proof request
   * names, after it has been checked against the service's registry card. Its origin is the VP audience.
   */
  makeWallet: (present: VcPresentInput, verifierBaseUrl: string) => X401Wallet
  /**
   * The client for the AVG at a base URL: reads what a proof request asks for (claims, service did:zid and name) before any proof
   * is built, and cancels one the owner refused. Wired in production; without it prove_identity refuses (it cannot check the AVG
   * or ask the owner).
   */
  avgPresentationFor?: (baseUrl: string) => AvgPresentationClient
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
  /**
   * The Zetrix Registry, backing search_registry, get_registry_entry and prove_identity's AVG check (a service card by did:zid,
   * cached for `cardCacheTtlMs`, a minute by default). Absent: the two search tools report it is not configured, and
   * prove_identity refuses with REGISTRY_UNAVAILABLE.
   */
  registry?: { baseUrl: string; get: RegistryHttpGet; timeoutMs?: number; cardCacheTtlMs?: number; now?: () => number }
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
   * Drives myid's SSIVC AI Birthcert session API. Optional in this type only so tests can omit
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
  verifyAiBirthcert?: {
    request: (input: RequestAiBirthcertVerificationInput) => Promise<RequestVerificationResult>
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

export interface ProveIdentityInput {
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

/** Shared by both AI Birthcert verification tools when verifyAiBirthcert isn't wired (see ToolDeps) — the live wallet (index.ts) wires it whenever SSIVC_BASE_URL resolves, which is always: both networks have a built-in default. */
const AI_BIRTHCERT_NOT_CONFIGURED_ERROR =
  'AI Birthcert verification is not configured on this wallet: verifyAiBirthcert was not wired at all, ' +
  'which the live wallet never does (both networks have a built-in SSIVC host).'

/**
 * The trust step of prove_identity: the service's registry card, returned only when it names `avgOrigin`, the AVG the
 * proof request named and the definition was read from. Every other outcome is a refusal, and none of them guesses an address.
 */
async function trustedServiceCard(
  lookup: ((didZid: string) => Promise<ServiceCardLookup>) | undefined,
  avgOrigin: string,
  serviceDid: string | undefined,
): Promise<ServiceCard> {
  const tail = 'Nothing was presented. Tell the user; do not retry.'
  if (!lookup) {
    throw new ProveRefusal('REGISTRY_UNAVAILABLE', `The Zetrix Registry is not configured for this wallet, so the verifier cannot be checked. ${tail}`)
  }
  if (serviceDid === undefined) {
    throw new ProveRefusal('SERVICE_NOT_LISTED', `The verifier at ${avgOrigin} did not say which service sent this proof request, so it cannot be checked in the Zetrix Registry. ${tail}`)
  }
  const read = await lookup(serviceDid)
  if (!read.available) {
    throw new ProveRefusal(
      'REGISTRY_UNAVAILABLE',
      `The Zetrix Registry could not be read (${read.detail}), so the verifier cannot be checked. Nothing was presented and no verifier address was guessed. Try again later.`,
    )
  }
  if (!read.found) {
    const why = read.reason === 'not_active' ? `is not listed (${read.listingState})` : 'is not in the Zetrix Registry'
    throw new ProveRefusal('SERVICE_NOT_LISTED', `The service that sent this proof request ${why}. ${tail}`)
  }
  const service = displayServiceName(read.card.name)
  if (read.card.avgOrigin === null) {
    throw new ProveRefusal('SERVICE_NOT_LISTED', `The Zetrix Registry card for ${service} names no verification gateway. ${tail}`)
  }
  if (read.card.avgOrigin !== avgOrigin) {
    throw new ProveRefusal(
      'UNTRUSTED_VERIFIER',
      `This proof request asks for a proof to be sent to ${avgOrigin}, but the Zetrix Registry lists ${read.card.avgOrigin} as the verifier for ${service}. ${tail}`,
    )
  }
  return read.card
}

export function createTools(deps: ToolDeps) {
  // prove_identity's registry check, with its short card cache, built once so the cache outlives a single call.
  const lookupServiceCard = deps.registry
    ? createServiceCardLookup({
        baseUrl: deps.registry.baseUrl,
        get: deps.registry.get,
        timeoutMs: deps.registry.timeoutMs,
        ttlMs: deps.registry.cardCacheTtlMs,
        now: deps.registry.now,
        network: deps.config.network,
      })
    : undefined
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
      return {
        holderDid: deps.config.holderDid,
        zetrixAddress: deps.config.zetrixAddress,
        network: deps.config.network,
        ...(deps.config.publicKey ? { publicKey: deps.config.publicKey } : {}),
        credentials,
        ...(credentialStatus !== undefined && credentialStatus.length > 0 ? { credentialStatus } : {}),
        ...(balances !== undefined ? { balances } : {}),
        ...(tokenBalance !== undefined ? { tokenBalance } : {}),
        ...(tokenBalances !== undefined ? { tokenBalances } : {}),
      }
    },

    async prove_identity(input: ProveIdentityInput) {
      // 1. The AVG the proof request names, read from the header (only its form is checked here: INVALID_PROOF_REQUEST, which
      //    includes a private or link-local IP literal, and a loopback host on mainnet, so the preview below never reaches one).
      //    With a pin configured, no other AVG is even contacted.
      const target = proofRequestTarget(input.proofRequest, deps.config.network)
      if (deps.config.verifierPin !== undefined && originOf(deps.config.verifierPin) !== target.avgOrigin) {
        throw new ProveRefusal(
          'UNTRUSTED_VERIFIER',
          `This proof request asks for a proof to be sent to ${target.avgOrigin}, but this wallet is pinned to another verifier. ` +
            'Nothing was presented. Tell the user; do not retry.',
        )
      }

      // 2. Only the Verified AI Birthcert is presented, from the cache or as passed; never a Basic one, never an expired one.
      const verifiedTemplateId = deps.config.aiBirthcertVerifiedTemplateId
      if (input.vc === undefined && verifiedTemplateId === undefined) {
        throw new ProveRefusal('CREDENTIAL_NOT_HELD', 'No Verified AI Birthcert template is configured for this network, so no credential can be presented.')
      }
      // No cache configured: nothing is held, so only an explicitly passed credential can be presented.
      const cache = deps.cache ?? { get: async () => null, set: async () => {}, list: async () => [] }
      const { vc } = await selectPresentableCredential({ cache, verifiedTemplateId: verifiedTemplateId ?? '', explicitVc: input.vc })

      // 3. The AVG must be the one on the service's registry card. The definition is read from the AVG the request named
      //    (a harmless GET: it carries the service's did:zid, which the header does not), the service is looked up in the registry
      //    by that did:zid, and the request is refused unless the card names this AVG. All before the revocation check, the
      //    owner's question or any VP. Fail closed: without a way to read the request, nothing is presented.
      if (!deps.avgPresentationFor) {
        throw new Error('prove_identity cannot read the proof request at the verifier, so it cannot ask the owner first or check the verifier. Nothing was presented.')
      }
      const avg = deps.avgPresentationFor(target.avgBaseUrl)
      const preview = await avg.preview(target.requestId)
      const serviceCard = await trustedServiceCard(lookupServiceCard, target.avgOrigin, preview.serviceDid)

      // 4. Revocation is checked before presenting: a revoked credential is refused. An unknown answer (MBI slow or down) is a
      //    warning and the proof is still made, since the verifier checks revocation on chain itself and refuses if unsure.
      const status = deps.credentialStatus ? await deps.credentialStatus(vc) : undefined
      if (status?.state === 'revoked') {
        throw new ProveRefusal(
          'CREDENTIAL_REVOKED',
          'The issuer has revoked this Verified AI Birthcert, so it was not presented. Tell the owner; a new one must be issued with subscribe_and_issue.',
        )
      }

      // 5. The owner is asked before any personal claim is shared, about the request read in step 3 and the service as the
      //    registry card names it. The default claims go without asking, anything else waits for a yes bound to this request.
      //    A no stops here.
      let revealAttribute: string[]
      {
        const requestId = target.requestId
        const service = displayServiceName(serviceCard.name)
        // Never an empty list, which MBI reads as "reveal all": a query naming no claims gets the credential's default claims.
        const revealOpts = {
          credentialQuery: preview.credentialQuery,
          vc,
          revealAttribute: proofRevealList({ credentialQuery: preview.credentialQuery, vc, revealAttribute: input.revealAttribute, network: deps.config.network }),
          network: deps.config.network,
        }
        // Built from this preview and passed to the wallet as is, so the proof reveals exactly what the owner was asked about
        // even if the x401 client's own fetch of the request were to come back different.
        revealAttribute = revealSetFor(revealOpts)
        const disclosed = disclosedClaims(revealOpts)
        const personal = personalClaims(disclosed)

        if (input.ownerConsent?.approved === false) {
          const cancelled = await avg.abort(requestId, preview.state)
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
              sharedWithoutAsking: disclosed.filter((c) => !personal.includes(c)),
              next:
                'Nothing was shared. Ask the owner the question above in chat, word for word, and wait for their answer; do not answer for them. ' +
                'Then call prove_identity again with the same proofRequest and ownerConsent {consentId, approved: true or false}. ' +
                'The request expires a few minutes after the service sent it.',
            }
            return result
          }
        }
      }

      // 6. Present, to the AVG just checked: the x401 client fetches from and submits to it, and its origin is the VP audience.
      //    A definition whose responseUri is on another origin is still refused by the client (SUBMIT_FAILED).
      const wallet = deps.makeWallet(
        {
          vc,
          revealAttribute,
          issuerKeys: input.issuerKeys,
        },
        target.avgBaseUrl,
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
      let vc = input.vc
      let credentialUsed = 'the credential you supplied'
      let kind: VerifiableCredentialKind | undefined
      // The pass-design image(s) saved when the credential was issued, if the wallet holds it: the QR is not the only
      // picture a person may want in the chat.
      let savedPassImages: string[] | undefined
      // Nothing named and no revealAll: the wallet's standard minimal set applies (see default-reveal.ts).
      const wantsDefault = (input.revealAttribute === undefined || input.revealAttribute.length === 0) && input.revealAll !== true
      const verifiedId = deps.config.aiBirthcertVerifiedTemplateId
      const basicId = resolveTemplateAlias('ai birthcert', deps.config.network)
      if (vc === undefined) {
        // Only the two credentials this wallet supports for human verification, in this order of preference. Any
        // other credential held (an older kind, say) is never picked for the caller; naming it means passing it.
        const held = await loadValidCachedCredentials(deps.cache)
        const verified = verifiedId ? held.find((entry) => entry.templateId === verifiedId) : undefined
        const basic = basicId ? held.find((entry) => entry.templateId === basicId) : undefined
        const chosen = wanted === 'basic' ? basic : wanted === 'verified' ? verified : (verified ?? basic)
        if (!chosen && wanted === 'basic') {
          return {
            created: false,
            reason:
              'the wallet holds no valid Basic AI Birthcert, so there is nothing to present as one. Nothing was presented in its place. ' +
              'subscribe_and_issue gets the Basic AI Birthcert. Tell the user, and ask whether to present the Verified one instead.',
          }
        }
        if (!chosen && wanted === 'verified') {
          return {
            created: false,
            reason:
              'the wallet holds no valid Verified AI Birthcert, so it cannot show proof that the owner was verified. Nothing was presented in its place. ' +
              'request_ai_birthcert_verification (then check_ai_birthcert_verification) gets one. Tell the user, and do not offer the Basic one as proof of verification.',
          }
        }
        if (!chosen) {
          return {
            created: false,
            reason:
              'the wallet holds neither a Verified AI Birthcert nor a Basic AI Birthcert, so there is nothing to present. ' +
              'Create one first: request_ai_birthcert_verification (then check_ai_birthcert_verification) gets the Verified AI ' +
              'Birthcert, which is preferred, or subscribe_and_issue gets the Basic AI Birthcert. Then call create_verification_qr again.',
          }
        }
        vc = chosen.vc
        savedPassImages = chosen.vcPassImagePaths
        const presentedVerified = chosen === verified
        credentialUsed = presentedVerified ? 'Verified AI Birthcert' : 'Basic AI Birthcert'
        kind = presentedVerified ? 'verified' : 'basic'
      } else if (wantsDefault && typeof vc === 'object' && vc !== null && !Array.isArray(vc)) {
        // A credential passed in gets the standard set only when it is one the wallet holds and recognises; for any
        // other the wallet has no standard set, so the caller has to say what to reveal.
        const id = (vc as { id?: unknown }).id
        const match = typeof id === 'string' ? (await loadValidCachedCredentials(deps.cache)).find((e) => (e.vc as { id?: unknown } | null)?.id === id) : undefined
        savedPassImages = match?.vcPassImagePaths
        if (match && verifiedId && match.templateId === verifiedId) kind = 'verified'
        else if (match && basicId && match.templateId === basicId) kind = 'basic'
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
        const standard = defaultRevealFor(kind, deps.config.network)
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
            revealAttribute = withOwnerIdType(revealAttribute, vc, deps.config.network)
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
          ? " This is a Basic AI Birthcert: it shows the agent's registered username only and does not mean the owner was verified, so do not describe the agent as owner-verified."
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

    pay_and_fetch(input: PayRequest) {
      return payAndFetch(deps.payer, input)
    },

    async subscribe_and_issue(input: SubscribeOpts) {
      const badTemplateId = missingNameInput('templateId', input.templateId, TEMPLATE_ID_ACCEPTS)
      if (badTemplateId) return { issued: false, reason: `${badTemplateId} Nothing was paid.`, nextStep: 'follow_message' } satisfies SubscribeResult
      if (aiBirthcertKindOfName(input.templateId) === 'unclear') return unclearBirthcertIssue(input.templateId)
      const resolved = resolveTemplateAlias(input.templateId, deps.config.network)
      const templateId = resolved ?? input.templateId
      // Never issued from a template, and never quietly downgraded to the Basic one. Checked by its id as well
      // as by name: a raw template id would otherwise carry owner fields the agent made up to MBI, and
      // the result would be cached where prove_identity looks for the Verified one.
      // Compared trimmed and case-folded (review round 2), so neither case nor stray whitespace gets a raw id past it.
      const sameId = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
      const verifiedTemplateId = deps.config.aiBirthcertVerifiedTemplateId
      if (isVerifiedAiBirthcertName(input.templateId) || (verifiedTemplateId !== undefined && sameId(templateId, verifiedTemplateId))) {
        return {
          issued: false,
          reason:
            `"${input.templateId}" is the Verified AI Birthcert, which this tool cannot issue: nothing was paid. Use ` +
            'request_ai_birthcert_verification for it. For the self-declared Basic AI Birthcert, use the name "AI Birthcert".',
        }
      }
      const attributes = deriveTemplateAttributes(templateId, deps.config.network, input.attributes ?? {})
      const errors = validateTemplateAttributes(templateId, deps.config.network, attributes)
      if (errors.length > 0) {
        return { issued: false, reason: errors.join('; ') }
      }
      // passDesignId is per-template (only the Basic Birthcert has one configured so far — see
      // template-aliases.ts), never a wallet-wide default: resolved fresh per call so an unrelated
      // template's issuance never carries along a mismatched pass-design id. Explicitly setting the
      // key to undefined (rather than a conditional spread) matters if deps.subscribeDeps ever
      // carries an inherited value of its own — a spread can only add the key, never clear it —
      // which would otherwise let a stale id leak into the signed data payload.
      const passDesignId = resolvePassDesignId(templateId, deps.config.network)
      // Named in the price question, so the user's yes is to the kind they meant.
      const basicId = resolveTemplateAlias('ai birthcert', deps.config.network)
      const credentialLabel = basicId !== undefined && templateId === basicId ? 'Basic AI Birthcert (self-declared, not identity-verified)' : undefined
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
      // named alias (e.g. "id" derived from "agentUsername" for AI Birthcert) may auto-derive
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

    request_ai_birthcert_verification(input: RequestAiBirthcertVerificationInput) {
      if (!deps.verifyAiBirthcert) {
        return { error: AI_BIRTHCERT_NOT_CONFIGURED_ERROR }
      }
      return deps.verifyAiBirthcert.request(input)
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
      if (aiBirthcertKindOfName(rawInput.credential) === 'unclear') return unclearBirthcertPreflight(rawInput.credential)
      // a loose name for the Verified one ("Verified AI Birthcert") is the Verified one, never the Basic template.
      const input = isVerifiedAiBirthcertName(rawInput.credential) ? { ...rawInput, credential: VERIFIED_AI_BIRTHCERT } : rawInput
      if (input.credential === VERIFIED_AI_BIRTHCERT && !deps.verifyAiBirthcert) {
        // Not available here (mainnet, say): the agent must offer the Basic one only, not the Verified one it cannot issue.
        return {
          credential: input.credential,
          ready: false,
          balances: [],
          blockers: [AI_BIRTHCERT_NOT_CONFIGURED_ERROR],
          notChecked: [],
          choice: aiBirthcertChoice('verified', { unavailable: true }),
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
      const basicId = resolveTemplateAlias('ai birthcert', deps.config.network)
      const isBasicAiBirthcert = (credential: string) =>
        basicId !== undefined && (credential === basicId || resolveTemplateAlias(credential, deps.config.network) === basicId)
      return credentialPreflight(
        {
          isBasicAiBirthcert,
          quoteVerified: (q) => deps.verifyAiBirthcert!.request(q as RequestAiBirthcertVerificationInput) as Promise<Record<string, unknown>>,
          quoteTemplate: async (templateId) => {
            const resolved = resolveTemplateAlias(templateId, deps.config.network) ?? templateId
            return priceTemplate(deps, tools, resolved)
          },
          queryTokenBalance: deps.queryTokenBalance,
          caps: deps.paymentCaps,
          policyGoverns: deps.policyGoverns,
          ...(deps.findHeldCredential ? { findHeld: deps.findHeldCredential } : {}),
          ...(deps.verifyAiBirthcert?.findUnusedPayment ? { findUnusedPayment: deps.verifyAiBirthcert.findUnusedPayment } : {}),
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

    check_ai_birthcert_verification() {
      if (!deps.verifyAiBirthcert) {
        return { error: AI_BIRTHCERT_NOT_CONFIGURED_ERROR }
      }
      return deps.verifyAiBirthcert.check()
    },

    clear_stuck_payment_receipt(input: ClearStuckPaymentReceiptInput = {}) {
      if (!deps.verifyAiBirthcert) {
        return { error: AI_BIRTHCERT_NOT_CONFIGURED_ERROR }
      }
      return deps.verifyAiBirthcert.clearStuckReceipt(input)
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
      if (read.found) return { found: true, entry: read.entry, agentCard: read.agentCard }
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
