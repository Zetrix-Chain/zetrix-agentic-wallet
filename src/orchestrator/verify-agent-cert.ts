/**
 * verify-agent-cert — drives myid's SSIVC verification session API to obtain a Verified Agent
 * Cert VC. The human owner completes MyDigital ID verification out-of-band (they open the
 * returned verificationUrl); this module only creates the session and later checks its status.
 *
 * The only thing a caller supplies is `agentName` — everything else in the SSIVC request body is
 * auto-filled: `id` is a literal copy of `agentName` (mirrors template-aliases.ts's `id` <-
 * `agentUsername` derivation for the legacy Basic Agent Cert), and `ownerReference` is this wallet's own
 * `holderDid`. `agentName` must be unique across all Verified Agent Cert sessions myid has seen
 * — reusing one that is already taken causes issuance to fail downstream.
 */

import type { NextStep } from './next-step.js'
import { createHash } from 'node:crypto'
import { canonicalizeJson } from '../canonical-json.js'
import { withSessionExpiry, sessionExpiryFields, type SessionExpiryFields } from './session-expiry.js'
import {
  SsivcError,
  type SsivcErrorKind,
  type SsivcClient,
  type SsivcSessionRequestBody,
  type SsivcSessionCreated,
  type SsivcSessionStatus,
  type SsivcSessionOutcome,
  type SsivcChallenge,
  type SsivcQuote,
  type SsivcQuoteRequestBody,
  type SsivcStartOutcome,
} from '../clients/ssivc-client.js'
import { orderAccepts, isSponsored, type GasPreference } from '../accept-selection.js'
import {
  asPriceConfirmation,
  defaultQuoteBook,
  gasNote,
  priceMismatch,
  quoteOf,
  quoteVerdictLead,
  QUOTE_TERMS,
  type ConfirmedQuote,
  type QuoteBinding,
  type QuoteBook,
  type QuoteVerdict,
} from '../price-confirmation.js'
import type { PayRequirement } from '../clients/mbi-client.js'
import type { SsivcSessionStore, StoredSsivcSession } from '../clients/ssivc-session-store.js'
import type { DownloadQuarantineStore } from '../clients/ssivc-download-quarantine-store.js'
import type { MbiClient, MbiVcEntry } from '../clients/mbi-client.js'
import { type CachedVc, type VcCacheStore, extractValidUntil, isVcValid } from '../clients/vc-cache.js'
import { isLegacyAiBirthcert } from '../agent-cert-templates.js'
import { extractVcPassBase64, writeVcPassImages } from '../clients/vc-pass-image.js'
import type { IdentityPairStore } from '../clients/identity-pair-store.js'
import type { PolicyVcCarryOver } from '../policy-vc-carry-over.js'
import { saveIssuedPair } from './issued-pair.js'
import { PaymentReadinessError, type PaymentShortfall } from '../payment-readiness.js'
import { PaymentCapError, type PaymentCapDetail } from '../payment-guard.js'
import { describePolicyRefusal, policyRefusalFlags, toPaymentPolicyError } from '../policy-refusal.js'

export interface VerifyAgentCertDeps {
  ssivc: Pick<SsivcClient, 'createSessionChallenge' | 'createSessionSettle' | 'createSessionWithReceipt' | 'getSession'> &
    /**
     * Optional so an SSIVC without these routes keeps working: with no quote the price comes from the 402 check, exactly as
     * before, and a session is never started without a payment.
     */
    Partial<Pick<SsivcClient, 'quoteSession' | 'startSession'>>
  /** Ed25519-signs a hex blob (-> Wallet BE `/sign-blob`) — reused as-is from the rest of the wallet. */
  signHexBlob: (blobHex: string) => Promise<{ signBlob: string; publicKey: string }>
  /** Signs a UTF-8 message (-> Wallet BE `/sign-message`) — used for MBI's `/vc/ext/download` auth, same scheme as `/vp/ext/*`. */
  messageSigner: (message: string) => Promise<{ signBlob: string; publicKey: string }>
  /** MBI client — only `downloadVcs` is used here. */
  mbi: Pick<MbiClient, 'downloadVcs'>
  /**
   * Self-pay an x402 `accepts[]` entry -> the `X-Payment` header value. The SAME closure
   * `pay_and_fetch`/`subscribe_and_issue` use (wired once in index.ts via PaymentEngine.pay),
   * so the MAX_PAYMENT_AMOUNT cap and insufficient-funds mapping apply here too.
   */
  pay: (accept: PayRequirement) => Promise<string>
  /** The agent holder's own hex-encoded Zetrix public key (see resolve-holder.ts's `publicKeyHex`). */
  publicKeyHex: string
  /** The agent holder's Zetrix address. */
  address: string
  /** The agent holder's own DID — sent as `ownerReference`, and checked against a downloaded VC's `credentialSubject.id`. */
  holderDid: string
  /** Injectable clock so tests don't depend on wall-clock time. */
  now: () => Date
  sessionStore: SsivcSessionStore
  /**
   * The Verified Agent Cert's own on-chain templateId — distinct from the Basic Agent Cert's, so the
   * two never collide in the cache (`vc-cache.ts` keys on `sha256(templateId)`). Auto-derived per
   * network in config.ts from the deployed template (PLAN.md T-16, confirmed 2026-08-05) — always set
   * in practice, kept optional here only so a test can exercise the `cacheError` fallback.
   */
  verifiedTemplateId?: string
  /** Local cache of issued VCs — same store `subscribe_and_issue` writes to, under a different templateId. */
  cache?: VcCacheStore
  /**
   * Persists MBI's raw `/v1/vc/ext/download` response BEFORE any validation. The
   * download is one-shot; a rejection or crash after it but before caching must never destroy the
   * credential. Required, not optional: this is a money-safety property of the download path, not
   * a nice-to-have.
   */
  quarantine: DownloadQuarantineStore
  /** Where the cert and the Identity VC issued with it are saved together. Unset: only the cert is cached. */
  identityPairs?: IdentityPairStore
  /**
   * After a replacement's new cert is cached: which PolicyVCs carried over to it (AC40), once the PolicyVC cascade has run
   * for the new cert. Undefined: none held. Unset: no notice.
   */
  policyVcCarryOver?: () => Promise<PolicyVcCarryOver | undefined>
  /** Injectable for tests; defaults to a real timer (`setTimeout`). */
  sleep?: (ms: number) => Promise<void>
  /** Which side pays gas when SSIVC offers a choice. Defaults to 'sponsored'. */
  gasPreference?: GasPreference
  /** Retry budget for a queued sponsored settlement (see {@link DEFAULT_MAX_SETTLEMENT_ATTEMPTS}). */
  maxSettlementAttempts?: number
  /** Total wait budget for a queued settlement (see {@link DEFAULT_SETTLEMENT_WAIT_BUDGET_MS}). */
  settlementWaitBudgetMs?: number
  /** Age past which an unconfirmed settlement is called permanently stuck (see {@link DEFAULT_SETTLEMENT_STUCK_AFTER_MS}). */
  settlementStuckAfterMs?: number
  /**
   * Renders a raw base-unit amount as "raw (human SYMBOL)" — the SAME closure `pay_and_fetch` uses
   * for its own insufficient-funds/cap messages (index.ts's `formatAssetAmount`). Used by
   * {@link toFacilitatorInsufficientFundsError} so a facilitator-reported shortfall reads as e.g.
   * "1000000 (1 JMYR)" instead of a bare base-unit count against a raw contract address — without
   * it, a caller reading only the raw number is misled into topping up by that many WHOLE tokens
   * (a 1,000,000x overshoot for a 6-decimal asset). Optional so tests can omit it and get the raw
   * fallback, same as before this existed.
   */
  formatAssetAmount?: (asset: string, raw: string) => Promise<string>
  /** The quotes this wallet has given. Absent: the process-wide book. */
  quoteBook?: QuoteBook
  /**
   * Directory to write the MBI pass-design PNG(s) into, decoded from `extraData.vcPassBase64` on
   * the matched download entry. Optional — when unset, the pass image is simply not written
   * (`vcPassImagePaths` stays absent); caching/returning the VC itself is unaffected either way.
   */
  passImagesDir?: string
}

export interface RequestAgentCertVerificationInput {
  agentName: string
  agentPurpose?: string
  /**
   * Not inputs (PRD v1.3.2 BR-02): SSIVC sets all three — `ownerType` as the issuer (product owner decision, 2026-12-03),
   * `ownerVerified` and `evidenceAssuranceLevel` from the owner's identity check. Listed only so a call that still passes
   * them is REFUSED with a clear result ({@link refusedOwnerFields}) instead of the value being sent, or silently
   * dropped. Never sent, never stored.
   */
  ownerType?: unknown
  ownerVerified?: unknown
  evidenceAssuranceLevel?: unknown
  /**
   * Whether the price asked for is a replacement's (BR-07). Read ONLY on a dry run (credential_preflight sets it when the
   * owner said they want a replacement for a held cert). On a real request the wallet decides it itself, from the held
   * cert the owner confirmed with `confirmReplaceExistingVc`; whatever the caller passed is ignored there.
   */
  replacing?: boolean
  /** Per-call override of `deps.gasPreference` for this request only. Omit to use the configured default. */
  gasPayer?: GasPreference
  /**
   * Report SSIVC's price instead of paying. Mirrors `subscribe_and_issue`'s `dryRun`, so both issuance paths can be
   * priced the same way.
   *
   * SSIVC's quote route answers it: no session is created and no name is needed (the signed fields are the key, the address
   * and the owner reference). It says whether anything is charged (`paymentRequired`), and when it is not, the amount is
   * only indicative. It costs one Wallet-BE signing call; no funds move.
   *
   * Only an SSIVC without that route (404/405) is asked the old way: a session request with no `X-Payment` header, which
   * answers 402 with the price and creates nothing. That request needs a name, and the fee is **name-independent**, so a
   * caller pricing before the user has chosen a name may pass a placeholder, so long as it never presents that placeholder
   * as the name that will be used.
   *
   * A quote does NOT reserve anything and does NOT check name availability.
   */
  dryRun?: boolean
  /**
   * Discard a stuck settlement receipt and pay again, in one call.
   *
   * The value is the stuck receipt's **exact id**, never a boolean. That is the whole safety
   * property, inherited from `clear_stuck_payment_receipt`: an agent cannot discard a receipt it was
   * never shown, so "the user saw what they are forfeiting" holds structurally rather than by asking
   * the model to behave. A boolean here would let the model decide to spend again on its own, which
   * is the habit this ticket exists to break.
   *
   * Deliberately NOT age-gated, matching `clear_stuck_payment_receipt`: the two-step route has no
   * age gate either, and a rule people can route around is not a safety property. The wallet only
   * *recommends* this once the receipt is past the stuck threshold.
   *
   * What it does not do: discard a LIVE session. That record still holds a usable verification link
   * which SSIVC issues only once, so it is refused here and must go through
   * `clear_stuck_payment_receipt`, which asks for its own separate confirmation.
   */
  discardStuckReceiptAndPayFresh?: string
  /**
   * Exact `vcId` of the Verified Agent Cert VC the holder agreed to replace.
   * Required to proceed when this holder already has one — found in the local cache, or
   * resolved from a previously-issued session the cache hadn't yet seen (`checkExistingVerifiedVc`)
   * — whether it is still valid or has already expired (PRD v1.3.2 BR-13: the owner is asked before
   * any replacement). Same "must echo the id you were shown" pattern as
   * `discardStuckReceiptAndPayFresh`, so a caller cannot decide to replace a credential
   * without the holder having actually seen it first. A confirmed replacement is sent to SSIVC with
   * `replacing: true` (BR-07). Ignored when no existing VC is found at all.
   */
  confirmReplaceExistingVc?: string
  /**
   * The user's explicit yes to the price: the `quote` object a `needsConfirmation` result returned, echoed back
   * unchanged (review R1, option A). Anything else (absent, `true`, a partial object) stops at the price and pays nothing.
   * A confirmed call pays only if the payment request it is about to pay matches the quote field for field (token,
   * amount, payee, gas model); otherwise it stops and returns the new price. Its `gasModel` also picks which payment
   * option is used. Not needed when the call pays nothing anyway (the same open link, or a new link reusing an earlier
   * payment).
   */
  confirm?: unknown
}

/**
 * A call that would pay, made without `confirm: true`. Nothing was paid and no session was started; the
 * price is the same free phase-1 quote a dry run returns.
 */
export interface RequestVerificationNeedsConfirmation {
  needsConfirmation: true
  paidThisCall: false
  quote: VerificationQuote
  nextStep: NextStep
  askUser: string
  message: string
}

/** A cached Verified Agent Cert VC's identifying facts, surfaced back to the caller. */
export interface ExistingVerifiedVcNote {
  vcId: string
  validUntil?: string
  /** Set on a stop (`existingVerifiedVc`) when the held cert has already expired: replacing it still needs the owner's yes. */
  expired?: true
  /** Set when resolving the held cert just now saved it but not the Identity VC issued with it; says why. */
  pairError?: string
}

/**
 * A Verified Agent Cert VC already exists for this holder and is still valid — nothing was paid
 * and no new SSIVC session was started. Not an error: it is a decision point that must
 * reach the holder before anything is replaced. Call again with `confirmReplaceExistingVc` set to
 * exactly `existingVerifiedVc.vcId` to replace it anyway.
 */
export interface ExistingVerifiedVcBlocked {
  existingVerifiedVc: ExistingVerifiedVcNote
  message: string
  nextStep?: NextStep
  askUser?: string
}

/**
 * SSIVC's free phase-1 price for a Verified Agent Cert. `maxAmountRequired` is in the asset's raw
 * base units — the same unit the cap is compared in — so a caller rendering it for a human must
 * resolve decimals first.
 */
export interface VerificationQuote {
  /** Native `ZTX`, or a ZTP20 **contract address**. Not fixed — read it rather than assuming. */
  asset: string
  /** Raw base units. */
  maxAmountRequired: string
  payTo?: string
  /** Which side pays network gas for the option that would actually be used. */
  gasModel: 'sponsored' | 'self'
  /**
   * What SSIVC said about whether it charges for this session. Present on a dry run only when SSIVC's quote answered:
   * `false` means no payment is needed (and `maxAmountRequired` is then only indicative); `true` means it charges.
   * Absent means SSIVC did not say, which is read as "may charge", never as free.
   */
  paymentRequired?: boolean
}

/**
 * A failed request. `error` is the human-readable reason; the structured fields carry the same
 * facts in machine-readable form so a caller does not have to parse the sentence — matching what
 * `subscribe_and_issue` already returns as `insufficientFunds`, so the skill can render one set of
 * guidance regardless of which issuance path failed.
 */
export interface RequestVerificationFailure {
  error: string
  /** Set when the wallet lacks funds for gas or the payment itself. See payment-readiness.ts. */
  insufficientFunds?: PaymentShortfall
  /** Set when the spending cap refused the payment — includes which cap key was applied. */
  paymentCap?: PaymentCapDetail
  /**
   * Wallet BE refused to sign the session fee because the owner's spending policy DENIED it. A decision, not a
   * failure: retrying will not help. Nothing was signed or paid and no session was created. See policy-refusal.ts.
   */
  policyDenied?: true
  /**
   * Wallet BE could not complete the policy check, so it refused to sign; nothing was paid and no session was
   * created. Transient: trying again shortly is right.
   */
  policyCheckUnavailable?: true
  /**
   * The settlement receipt at stake, when one exists. Its own field because it is the
   * first thing support asks for, and digging it out of a long sentence invites transcription errors
   * on a value that identifies real money.
   */
  paymentReceipt?: string
  /**
   * Set only when this call itself discarded a dead receipt — either a stuck one the caller
   * confirmed via `discardStuckReceiptAndPayFresh`, or a void one (`status_code 67`/`68`) the wallet
   * discarded on its own. After the call the id exists nowhere else, so it rides back here.
   */
  discardedPaymentReceipt?: string
}

/**
 * The payment WAS sent and the sponsored settlement is still queued. Deliberately its own
 * variant rather than a `RequestVerificationFailure`: reporting a live settlement as `{ error }`
 * made callers — and, in the 18 Sep 2026 QA run, the agent summarising for the user — read it as
 * "the payment failed", the opposite of what happened. Nothing is lost here and nothing needs
 * retrying: the receipt is already persisted, and `check_agent_cert_verification` follows it.
 */
export interface RequestVerificationPending {
  /** Always `true` — a discriminant a caller can branch on without parsing `message`. */
  settlementPending: true
  /** The live settlement receipt. Surfaced as its own field because it is what support asks for first. */
  paymentReceipt: string
  /**
   * The credential service was reached and refused the request — the settlement is not what failed,
   * and `message` quotes what it said.
   *
   * A field rather than a prefix on `message`, matching `check_`'s result: the alternative
   * was asking a caller to branch on how the prose opens, which is exactly the parsing the rest of
   * this contract exists to avoid.
   */
  issuerRejected?: boolean
  /**
   * SSIVC has specifically ruled the payment/receipt invalid (`payment_invalid`) — distinct
   * from `issuerRejected`, whose wording says "the settlement is not what failed", which is
   * backwards for this case. `message` quotes what SSIVC said; it makes no claim about whether the
   * fee was taken, in either direction.
   */
  paymentInvalid?: boolean
  /**
   * Whether THIS call sent a payment. False when it replayed the receipt of an earlier, unconsumed
   * payment. See {@link RequestVerificationResult}.
   */
  paidThisCall?: boolean
  message: string
  nextStep?: NextStep
  /** Set only when this call discarded a stuck receipt before this outcome. */
  discardedPaymentReceipt?: string
  /**
   * Set only when an existing Verified Agent Cert VC had already expired and the holder confirmed
   * replacing it, naming the one replaced. Present here too, not only on the
   * immediately-settled result, because sponsored settlement (the default) can just as easily land
   * on this pending shape instead — the holder must be told either way.
   */
  replacedExpiredVc?: ExistingVerifiedVcNote
}

export type RequestVerificationResult =
  /**
   * `discardedPaymentReceipt` is set only when this call discarded a stuck receipt to pay again.
   * `replacedExpiredVc` is set only when a cached Verified Agent Cert VC existed but had already
   * expired and the holder confirmed replacing it — it names the one replaced. `message` is
   * always present here: a live session now exists with the identity check not yet finished, and the
   * "no automatic re-check happens" rule needs to reach the model through this always-present
   * field, not only through the tool description's prose — the same reasoning behind
   * TELL_USER_UNCONFIRMED/TELL_USER_QUEUED below.
   *
   * `paidThisCall` says whether THIS call sent a payment. It is false when the session is an
   * earlier still-pending one handed back, or a new link made by replaying the receipt of an earlier
   * payment that no credential has used up yet (an expired link). In the QA run every link looked the
   * same, and the agent told the user it had paid once per link; `message` then also opens with it.
   */
  | (SsivcSessionCreated & {
      discardedPaymentReceipt?: string
      replacedExpiredVc?: ExistingVerifiedVcNote
      paidThisCall: boolean
      message: string
      nextStep?: NextStep
    })
  | RequestVerificationFailure
  | RequestVerificationNeedsConfirmation
  | { quote: VerificationQuote }
  | RequestVerificationPending
  | ExistingVerifiedVcBlocked

export type CheckVerificationResult =
  | { status: 'no_session'; message: string }
  /**
   * A payment HAS been made and the wallet is holding its receipt. Distinct from
   * `no_session`: never tell the caller to start over, and never pay again.
   *
   * This one status covers TWO materially different situations, and `outcomeUnknown` is
   * what tells them apart — `request_` keeps them structurally distinct and this surface must not
   * collapse them:
   *  - absent/false — message leads `PAYMENT SENT`, and checking again in a few minutes is the
   *    right advice. This half is itself TWO states, and the flag cannot separate them —
   *    only the clause after the lead can. `still being processed` is a confirmed queued
   *    settlement, progressing normally; `has not been confirmed yet` is an outcome that could not
   *    be determined at all, merely too young to be called stuck ({@link SettlementOutcomeUnknownError}
   *    before it ages), so it must NOT be reported as progressing or as succeeded. Every
   *    agent-facing surface documents that split (SPEC.md REQ-19b), so neither message may adopt
   *    the other's phrase.
   *  - true — the outcome could not be determined at all (the replay itself failed). It may never
   *    resolve, so "check back later" is the wrong advice on its own: the receipt id needs to reach
   *    a human. Message leads `OUTCOME UNKNOWN`.
   */
  | {
      status: 'settlement_pending'
      message: string
      paymentReceipt: string
      outcomeUnknown?: boolean
      /** How long it has been unresolved, when that is past {@link DEFAULT_SETTLEMENT_STUCK_AFTER_MS}. */
      stuckFor?: string
      /**
       * The credential service answered with a 4xx — it was reached, formed a verdict, and said
       * why; `message` quotes it. The payment is untouched and retrying is still correct, but the
       * machine-readable flag exists so a host agent cannot present this as "still settling", which
       * is what it did through an 18-hour issuer outage.
       */
      issuerRejected?: boolean
      /**
       * SSIVC has specifically ruled the payment/receipt invalid (`payment_invalid`) —
       * distinct from `issuerRejected`: that field's meaning ("the settlement is not what failed")
       * is backwards here, since `payment_invalid` IS SSIVC's verdict about the payment. `message`
       * quotes what SSIVC said and makes no claim about whether the fee was taken, in either
       * direction.
       */
      paymentInvalid?: boolean
    }
  /**
   * SSIVC has declared the receipt void — `status_code 67` (expired) or `68` (failed) — so this is
   * terminal. Distinct from `settlement_pending`, which invites checking again; here there
   * is nothing to check. It says nothing about whether the fee was taken: see
   * {@link SettlementReceiptVoidError}.
   */
  | { status: 'receipt_void'; message: string; paymentReceipt: string; discardedPaymentReceipt?: string }
  | (SsivcSessionStatus &
      Partial<SessionExpiryFields> & {
        vc?: unknown
        cacheError?: string
        /** Set when the cert was saved but the Identity VC issued with it was not; says why, with no personal data. */
        pairError?: string
        /** Set when this cert replaced one and PolicyVCs are held: which carried over to it, with a message for the owner. */
        policyVcsCarriedOver?: PolicyVcCarryOver
        verificationUrl?: string
        vcPassImagePaths?: string[]
        /**
         * Set whenever `status: 'pending'` — the owner has not finished the identity check yet, and there is no
         * automatic re-check: the model needs "ask the user to message back" through this
         * always-present field, not only through the tool description's prose, matching the
         * TELL_USER_UNCONFIRMED precedent elsewhere in this file. Not set on `issued` or other
         * terminal statuses — there is nothing left to wait on there.
         */
        message?: string
      })

/** True iff `entry.vc.credentialSubject.id` equals `holderDid`. */
function subjectMatches(vc: unknown, holderDid: string): boolean {
  if (typeof vc !== 'object' || vc === null) return false
  const subject = (vc as Record<string, unknown>).credentialSubject
  const subjectId = typeof subject === 'object' && subject !== null ? (subject as Record<string, unknown>).id : undefined
  return subjectId === holderDid
}

/** Extracts `vc.credentialSubject.id` for a diagnosable mismatch message — "missing" when it can't be found. */
function observedSubjectId(vc: unknown): string {
  if (typeof vc !== 'object' || vc === null) return 'missing'
  const subject = (vc as Record<string, unknown>).credentialSubject
  const subjectId = typeof subject === 'object' && subject !== null ? (subject as Record<string, unknown>).id : undefined
  return typeof subjectId === 'string' && subjectId ? subjectId : 'missing'
}

/** ISO 8601 UTC with second precision, matching the SSIVC API's own example format exactly. */
function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** `getSession`, but a confirmed 404 (the session record itself is gone) is reported as `'gone'` instead of thrown. Any other error propagates — it is NOT confirmed terminal. */
async function getConfirmedStatus(
  deps: Pick<VerifyAgentCertDeps, 'ssivc'>,
  sessionId: string,
): Promise<SsivcSessionStatus | 'gone'> {
  try {
    return await deps.ssivc.getSession(sessionId)
  } catch (err) {
    if (!(err instanceof SsivcError) || err.httpStatus !== 404) throw err
    return 'gone'
  }
}

/**
 * Decide whether a prior stored session means "replay its settlement receipt" (terminal without a
 * mint — the payment stays settled-but-unconsumed, see SPEC.md §5.1b), "return it as-is" (still
 * pending — do not spawn a second session against the same payment), "pay fresh" (no stored
 * session, or the prior session for this exact agentName already reached `issued` — its receipt is
 * consumed and dead), or "blocked" (the store holds a DIFFERENT agent's still-unconsumed session —
 * overwriting it would silently orphan that receipt or verification link).
 */
type PriorSessionDecision =
  /** `free` is set when the session needed no payment, so the message must not say it was paid for. */
  | { kind: 'still_pending'; result: SsivcSessionCreated; free?: true }
  /** The record the receipt came from — the caller reads its optional fields back. */
  | { kind: 'replay_receipt'; receipt: string; stored: StoredSsivcSession }
  | { kind: 'pay_fresh' }
  | { kind: 'blocked'; message: string }

async function decidePriorSession(
  deps: Pick<VerifyAgentCertDeps, 'ssivc' | 'sessionStore'>,
  agentName: string,
): Promise<PriorSessionDecision> {
  const stored = await deps.sessionStore.get()
  if (!stored) return { kind: 'pay_fresh' }

  // An empty sessionId means "we paid, sponsored settlement was still queued when we gave up, and
  // no session was ever created" (see the SettlementStillQueuedError catch below) — there is no
  // real session id to look up, and SSIVC's own routing 301-redirects a lookup against an empty
  // path segment rather than 404ing it, so calling getConfirmedStatus here would either rethrow an
  // opaque error or silently misbehave. Short-circuit BEFORE any network call: replaying the
  // receipt is the correct resume action regardless of which agentName is on the stored record —
  // same reasoning as below, the receipt is bound to the request body's signature, not to
  // agentName.
  if (stored.sessionId === '') return { kind: 'replay_receipt', receipt: stored.paymentReceipt, stored }

  if (stored.agentName !== agentName) {
    // The store holds exactly one record. Overwriting it below would silently destroy the
    // OTHER agent's settlement receipt (and its verificationUrl) if that payment hasn't been
    // consumed yet. Only proceed once we can confirm it's already dead (issued) or genuinely gone
    // (404). Anything still live and not issued (most concretely: `pending`, per the scenario this
    // fix was written for) blocks the switch.
    const otherStatus = await getConfirmedStatus(deps, stored.sessionId)
    // A 404'd session means a settled-but-orphaned receipt, exactly as in the same-agentName
    // case below — so treat it identically and replay the receipt rather than paying again. The
    // receipt is scoped to the request body's signature (see ssivc-client.ts: `signedData` is what
    // binds a session to a specific agent key), not to agentName at the payment layer, so replaying
    // it under the new agentName's body is the same operation createSessionWithReceipt already does.
    if (otherStatus === 'gone') return replayOrFresh(stored)
    // A session that needed no payment holds nothing of value: the user may start another under a new name, and this one
    // simply expires. Only a paid one is protected, because its receipt is real money.
    if (otherStatus.status === 'pending' && stored.paymentReceipt === '') return { kind: 'pay_fresh' }
    if (otherStatus.status === 'pending') {
      return {
        kind: 'blocked',
        message:
          `a verification session for a different agent ("${stored.agentName}") is still in ` +
          `progress (status: "pending") and its payment has not been consumed yet — starting a new ` +
          `session for "${agentName}" would lose track of it. Call check_agent_cert_verification ` +
          `to resolve or confirm it first.`,
      }
    }
    if (otherStatus.status === 'issued') return { kind: 'pay_fresh' }
    // Any other confirmed terminal status (e.g. "expired" — confirmed live 2026-08-28: an owner who
    // never completes the MyDigital ID link before the session's TTL elapses) is, per SEC-13
    // (SPEC.md §634), a "settled but unconsumed" case exactly like the 404/"gone" branch above — the
    // receipt is ONLY consumed once a session reaches "issued". Same reasoning as above applies: safe
    // to replay under the new agentName's signed body regardless of the exact status string.
    return replayOrFresh(stored)
  }

  const status = await getConfirmedStatus(deps, stored.sessionId)
  if (status === 'gone') return replayOrFresh(stored)
  if (status.status === 'pending') {
    return {
      kind: 'still_pending',
      result: { sessionId: stored.sessionId, verificationUrl: stored.verificationUrl, expiresAt: status.expiresAt },
      ...(stored.paymentReceipt === '' ? { free: true as const } : {}),
    }
  }
  if (status.status === 'issued') return { kind: 'pay_fresh' } // receipt consumed — dead
  // Only `issued` consumes the settlement receipt (SPEC.md §634) — every other
  // confirmed terminal status ("expired" — confirmed live 2026-08-28 for a session whose TTL elapsed
  // before the owner completed MyDigital ID verification; and by the same SEC-13 reasoning any other
  // terminal-not-issued value myid may return, e.g. a declined/failed equivalent, SPEC.md D8) leaves
  // the receipt unconsumed. Treat it exactly like the 404/"gone" branch above — replay it — rather
  // than failing closed. `pending` (still in flight) and `issued` (dead receipt) remain the only two
  // statuses handled specially; everything else funnels here.
  return replayOrFresh(stored)
}

/**
 * Replay the receipt a session was paid with, or start fresh when it was paid with nothing. A session SSIVC created without
 * asking for payment has no receipt, and replaying an empty one would send SSIVC a payment header that means nothing.
 */
function replayOrFresh(stored: StoredSsivcSession): PriorSessionDecision {
  return stored.paymentReceipt === '' ? { kind: 'pay_fresh' } : { kind: 'replay_receipt', receipt: stored.paymentReceipt, stored }
}

/**
 * An earlier Verified Agent Cert payment that no credential has used up yet, so the next
 * `request_agent_cert_verification` reuses it instead of paying. For credential_preflight,
 * which otherwise quoted the fee again and the agent asked the user to agree to a payment the wallet
 * was never going to make.
 *
 * Same rule as {@link decidePriorSession}: only `issued` uses a payment up. `linkOpen` is true while
 * the stored session is still pending; that link comes back only under the same agentName.
 *
 * A record with no session id is a payment still settling (or stuck): the next request replays it too, so it is no
 * new payment either, but its outcome is not known yet. It is reported with `settling: true` (review R1), so preflight
 * stops quoting a fee for it and points at check_agent_cert_verification, which follows it. A lookup failure other
 * than a 404 is thrown, never read as "no payment".
 */
export async function findUnusedVerificationPayment(
  deps: Pick<VerifyAgentCertDeps, 'ssivc' | 'sessionStore'>,
): Promise<{ agentName: string; linkOpen: boolean; settling?: true } | undefined> {
  const stored = await deps.sessionStore.get()
  if (!stored) return undefined
  if (stored.sessionId === '') return { agentName: stored.agentName, linkOpen: false, settling: true }
  // A session that needed no payment leaves no payment to reuse.
  if (stored.paymentReceipt === '') return undefined
  const status = await getConfirmedStatus(deps, stored.sessionId)
  if (status !== 'gone' && status.status === 'issued') return undefined
  return { agentName: stored.agentName, linkOpen: status !== 'gone' && status.status === 'pending' }
}

/** Serializes the decide → pay → persist critical section — the MCP host does not
 * serialize tool calls, so two concurrent requests could otherwise both read "safe to pay" before
 * either writes, double-charging the wallet. Scoped to the whole process: the session store is a
 * single slot regardless of agentName, so only one Agent Cert verification can usefully be
 * in flight at a time anyway. */
let requestQueue: Promise<unknown> = Promise.resolve()
function withRequestLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = requestQueue.then(fn, fn)
  requestQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/** Thrown by {@link payAndCreateSession} when SSIVC's 402 challenge carries no payment option — mapped to a `{ error }` result by the caller, same as subscribe.ts's identical "MBI 402 returned no payment options" case. */
class NoPaymentOptionsError extends Error {}

/**
 * Wait budget for sponsored settlement. ms-zetrix submits via AMQP; testnet paymaster latency is
 * high, so a modest number of quick failures is not enough — but it must still terminate.
 */
const DEFAULT_MAX_SETTLEMENT_ATTEMPTS = 20

/**
 * Defensive ceiling on any single retry delay. `retryAfterSeconds` is server-supplied (from SSIVC's
 * `Retry-After` header) and is only guaranteed finite and > 0 — a misbehaving or malicious value
 * (e.g. 999999999) must not be honoured verbatim, or a single attempt could hang for hours. 60s is
 * generous relative to the observed testnet paymaster latency (SSIVC defaults to a 15s suggestion)
 * while keeping any single attempt bounded. The worst case for the WHOLE loop is bounded by
 * {@link DEFAULT_SETTLEMENT_WAIT_BUDGET_MS}, not by this value times the attempt cap.
 */
const MAX_RETRY_DELAY_MS = 60_000

/**
 * Wall-clock ceiling on the TOTAL time {@link resolveSettlement} will block a single
 * `request_agent_cert_verification` call waiting for a queued settlement.
 *
 * The attempt cap alone does not bound this: `retryAfterSeconds` is server-supplied, so
 * {@link DEFAULT_MAX_SETTLEMENT_ATTEMPTS} attempts x {@link MAX_RETRY_DELAY_MS} is up to 20 minutes
 * — and in the 18 Sep 2026 QA run it blocked for ~27 minutes inside one tool call, with no output,
 * so the user never learned a payment had even been made. Waiting longer buys nothing: the receipt
 * is persisted the moment settlement is first seen as queued, so returning early loses no money and
 * no state — `check_agent_cert_verification` picks the same receipt up.
 *
 * Summed over INTENDED delays rather than measured elapsed time, so it stays deterministic under an
 * injected `sleep` and cannot be stretched by slow I/O between attempts.
 */
const DEFAULT_SETTLEMENT_WAIT_BUDGET_MS = 90_000

/**
 * How old an unconfirmed settlement must be before the wallet calls it permanently stuck.
 *
 * SSIVC answers `status_code 69` ("settlement status could not be confirmed. Please retry.") for a
 * settlement two minutes old and for one three weeks old alike — verified live on 2026-09-21 against
 * two independently stuck receipts, one of them 19 days old and still returning 69. Their code
 * therefore cannot distinguish "still in flight" from "never coming back", and the wallet must use
 * the receipt's own age instead.
 *
 * This changes only WHICH TRUE STATEMENT the user is told. Either side of the line, the wallet still
 * never pays again and never discards the receipt on its own.
 */
const DEFAULT_SETTLEMENT_STUCK_AFTER_MS = 86_400_000

/**
 * How long this receipt has been unresolved, and whether that is past the point of hoping.
 *
 * `createdAt` is when the record was first written — i.e. when the payment was made — so it is the
 * right clock: a receipt re-persisted by a later retry must not look young again.
 */
function settlementAge(
  stored: { createdAt?: string } | null | undefined,
  now: Date,
  stuckAfterMs: number,
): { ageMs: number; stuck: boolean; humanAge: string } {
  const created = stored?.createdAt ? new Date(stored.createdAt).getTime() : NaN
  // An unparseable or absent createdAt reads as brand new: the gentler message is the safe default,
  // since it is the one that keeps the receipt and tells nobody their money is gone.
  const ageMs = Number.isNaN(created) ? 0 : Math.max(0, now.getTime() - created)
  return { ageMs, stuck: ageMs > stuckAfterMs, humanAge: humanDuration(ageMs) }
}

function humanDuration(ms: number): string {
  const hours = ms / 3_600_000
  return hours < 1 ? `${Math.round(ms / 60_000)} minutes` : hours < 48 ? `${Math.round(hours)} hours` : `${Math.round(hours / 24)} days`
}

/**
 * Refusal for a discard aimed at a receipt that is not stuck yet.
 *
 * Both discard routes — discardStuckReceiptAndPayFresh and clear_stuck_payment_receipt — take a
 * "consent token" that is just the receipt id echoed back, so all they ever proved is that the caller
 * had SEEN the id. The wallet cannot verify that a human agreed, and in a live run a bare "retry" from
 * the user was taken as agreement to "discard and pay a second 1 JMYR": the first payment had in fact
 * settled, and the user paid twice. The tool description said the wallet would only treat a receipt as
 * stuck after SETTLEMENT_STUCK_AFTER_MS — but that was advice in a message, not a rule. This makes it a
 * rule: a young receipt is refused outright, nothing discarded and nothing paid. Deliberately says
 * nothing about whether the fee was taken; it only says the settlement may still resolve.
 */
function notStuckYetMessage(receipt: string, humanAge: string, stuckAfterMs: number): string {
  return (
    `NOT STUCK YET — nothing was discarded and NOTHING WAS PAID. Receipt ${receipt} is only ${humanAge} old, ` +
    `and a settlement can still resolve after that long: the credential service may simply not have ` +
    `re-checked it. Discarding it now would forfeit a payment that may already have gone through and ` +
    `charge a SECOND fee. Do not offer that option to the user. Call check_agent_cert_verification ` +
    `to follow the receipt instead; starting over only becomes available once it has been unresolved ` +
    `for more than ${humanDuration(stuckAfterMs)} (SETTLEMENT_STUCK_AFTER_MS). A bare "retry" or "yes" ` +
    `from the user is not agreement to pay again.`
  )
}

/**
 * Fallback delay when SSIVC's `retryAfterSeconds` is unusable. Mirrors the client's own
 * DEFAULT_RETRY_AFTER_SECONDS (15s), so a missing and a malformed Retry-After behave identically.
 */
const FALLBACK_RETRY_DELAY_MS = 15_000

/**
 * `retryAfterSeconds` -> a delay that is always finite, positive and within {@link MAX_RETRY_DELAY_MS}.
 *
 * `Math.min` alone only clamps the UPPER bound. NaN makes every comparison false, and a negative or
 * zero value makes the budget's overrun check false too — so the wait budget silently stopped
 * applying and only the attempt cap bounded the loop, contradicting the budget's own docstring. A
 * negative value would also have been passed to `setTimeout` as a negative delay.
 *
 * Not reachable through today's SsivcClient, which validates Retry-After at the boundary. This is
 * defence in depth on a value that arrives over the network.
 */
function retryDelayMs(retryAfterSeconds: number): number {
  if (!Number.isFinite(retryAfterSeconds) || retryAfterSeconds <= 0) return FALLBACK_RETRY_DELAY_MS
  return Math.min(retryAfterSeconds * 1000, MAX_RETRY_DELAY_MS)
}

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Thrown when sponsored settlement is still queued after the retry budget is exhausted. This is an
 * INDETERMINATE outcome, not a failure: the payment may yet land at the facilitator. Callers must
 * never treat it as "safe to re-pay" (see Task 5's self-pay-fallback rule). `paymentReceipt` carries
 * the still-live settlement receipt so the caller can persist it (REQ-35) — losing it would mean a
 * later resume attempt paying twice for the same work.
 */
class SettlementStillQueuedError extends Error {
  constructor(message: string, public readonly paymentReceipt: string) {
    super(message)
    this.name = 'SettlementStillQueuedError'
  }
}

/**
 * Thrown when a receipt-retry call (`createSessionWithReceipt`) fails with anything other than a
 * recognized `queued`/`settled` outcome, or the already-handled `blob_already_settled` 409 (see the
 * outer catch's dedicated branch for that one). This covers, among other things, a genuine
 * settlement-failure response from SSIVC — proposed as a 402 with `status_code: "64"` in
 * docs/verified-agent-cert/SSIVC_PAYMASTER_CHANGES.md §3.8, but still UNCONFIRMED (open decisions
 * D-P5/S-8) — so this must NOT be assumed to mean "definitively failed, safe to pay fresh". It is
 * an INDETERMINATE outcome, exactly like {@link SettlementStillQueuedError}: we don't know whether
 * the settlement actually failed or is merely still in flight, and guessing wrong risks a double
 * payment. `paymentReceipt` carries the receipt this failed attempt was made against, so the caller
 * can report it and leave the stored record untouched rather than losing track of it. UNLIKE
 * `SettlementStillQueuedError`, this case must never be phrased as "try again shortly" — that wording
 * is only correct when the state is known-recoverable, which an unrecognized error does not confirm.
 */
class SettlementOutcomeUnknownError extends Error {
  /**
   * `cause` carries the original failure, not just its text. Without it the only thing surviving to
   * the reporting layer was a formatted string, so the distinction between "the service rejected
   * this and said why" and "we could not reach an answer" was lost exactly where it decides what
   * the user is told — see {@link isIssuerRejection}.
   */
  constructor(message: string, public readonly paymentReceipt: string, public readonly cause?: unknown) {
    super(message)
    this.name = 'SettlementOutcomeUnknownError'
  }
}

/**
 * SSIVC has declared the receipt void — `status_code 67` (expired) or `68` (failed).
 *
 * This is the terminal verdict this work was originally written for, and the one that was missing
 * while only `69` was known: `67`'s own text is "Payment required again". Distinct from
 * {@link SettlementOutcomeUnknownError}, which means nobody knows yet — here SSIVC does know, and
 * the answer is that this receipt will never produce a credential.
 *
 * What it still does NOT settle is the money. A settlement can expire at the facilitator after the
 * transfer has executed — measured on the stuck-settlement incident, where the fee left the wallet and no
 * credential was issued. So the wallet stops replaying, but never says "nothing was charged", and
 * never pays again on its own.
 */
class SettlementReceiptVoidError extends Error {
  constructor(message: string, public readonly paymentReceipt: string) {
    super(message)
    this.name = 'SettlementReceiptVoidError'
  }
}

/** True for the two SSIVC verdicts that make a receipt permanently unusable. */
/**
 * Throw away a receipt the payment service has declared void.
 *
 * Unlike every other discard in this file, this one needs no confirmation — and that is not the rule
 * being relaxed, it is the rule not applying. Confirmation exists because discarding a receipt can
 * forfeit a payment that might still land; a void receipt cannot land, by the server's own ruling, so
 * holding it protects nothing. What it does do is block: every later request_ replays it, is refused
 * again, and the user cannot buy anything until they run a separate discard call first.
 *
 * Discarding is NOT paying again. This frees the next purchase to be an ordinary one; it does not
 * make it. Both callers say plainly that buying again is the user's decision and costs the fee again,
 * and both return the discarded id — after this it exists nowhere else.
 *
 * Best-effort: a store that will not write must not turn a clean terminal verdict into an exception,
 * since that verdict is the only place the id survives. A failed clear simply means the next call
 * replays and lands here again — same outcome, one call later.
 */
async function discardVoidReceipt(deps: Pick<VerifyAgentCertDeps, 'sessionStore'>): Promise<void> {
  try {
    await deps.sessionStore.clear()
  } catch {
    // Swallowed deliberately — see above.
  }
}

function isReceiptVoid(err: unknown): err is SsivcError {
  return err instanceof SsivcError && err.kind === 'settlement_void'
}

/**
 * Why a replay could not be resolved, in the words the user will read.
 *
 * Separates the two causes the catch-all used to flatten into one sentence. SSIVC answering
 * `status_code 69` is AUTHORITATIVE: their own settlement record is unresolved, which is what later
 * justifies telling the user the fee was most likely taken. Our own connection dropping says nothing
 * about their side, and must not be reported as though it did — the receipt is kept either way, but
 * only one of these is evidence about where the money went.
 */
function unresolvedCause(err: unknown): string {
  if (err instanceof SsivcError && err.kind === 'settlement_unconfirmed') {
    return 'the payment service reports that it cannot confirm the settlement either way'
  }
  return `the receipt-replay call itself failed (${err instanceof Error ? err.message : String(err)})`
}

/**
 * True when the credential service answered — with a rejection — rather than the call failing to
 * produce an answer at all.
 *
 * The difference decides what the user is told. A network fault or a 5xx genuinely leaves the
 * outcome unknown. A 4xx does not: the service was reached, formed a verdict, and said why. Telling
 * someone "the settlement has not been confirmed yet, nothing has gone wrong" in that case is simply
 * false, and it cost a live user thirteen minutes of waiting on a settlement that had confirmed in
 * eleven seconds while SSIVC was failing to authenticate to its own verification gateway
 * (`400 status_code 99`, "Error retrieving ZVG access token").
 *
 * Deliberately NOT keyed on `99`. That is SSIVC's generic fallback, not a ZVG-specific code (observed in a real
 * incident), so the next one may mean something entirely different. What makes the report useful is
 * quoting THEIR message, which this wallet already receives and — until this change — discarded.
 */
function isIssuerRejection(err: unknown): err is SsivcError {
  if (!(err instanceof SsivcError)) return false
  if (err.httpStatus === undefined || err.httpStatus < 400 || err.httpStatus >= 500) return false
  // The HTTP class alone is not enough. SSIVC ships several settlement verdicts
  // on 400, and each already carries a `kind` saying what it means — so the kind decides, and only
  // an error that carries none, or one about something other than the settlement, counts as a
  // refusal to report through THIS wording.
  //
  // - `settlement_unconfirmed` (69) is the exact opposite of a verdict: SPEC.md REQ-19d requires it
  //   be treated as genuinely unresolved. Reporting it as a refusal would manufacture certainty
  //   this module elsewhere (the stuck-receipt branch) correctly declines to claim.
  // - `settlement_void` (67/68) is terminal and has its own path with its own wording; it should
  //   never arrive here, and if a future change routes it through, it must not be reworded.
  // - `blob_already_settled` (409) most likely means the money DID move, which is the one thing
  //   this message must not talk over.
  // - `payment_invalid` (402) is excluded from THIS classifier because this
  //   wording's "that refusal is about the request, not about the settlement" is backwards for a
  //   verdict specifically about the payment — but it is NOT folded into the generic indeterminate
  //   branch either, since landing there would assert "nothing has gone wrong and no
  //   funds are lost", an unsupported positive claim on the strength of SSIVC's explicit negative
  //   one. It gets its own classifier and wording — see {@link isPaymentInvalidRejection}.
  const notARejection: (SsivcErrorKind | undefined)[] = [
    'settlement_unconfirmed',
    'settlement_void',
    'blob_already_settled',
    'agent_name_in_use',
    'payment_invalid',
  ]
  return !notARejection.includes(err.kind)
}

/**
 * True when SSIVC refused the request because the `agentName` is already in use (`409` +
 * `status_code 26`). Kept apart from `blob_already_settled`, which shares the HTTP status:
 * that one means a payment attempt was already settled, this one is a verdict about the NAME.
 */
function isAgentNameInUse(err: unknown): err is SsivcError {
  return err instanceof SsivcError && err.kind === 'agent_name_in_use'
}

/**
 * What to tell the user when the requested agentName is already taken.
 *
 * Says one thing about the name and makes NO claim about the fee: this name can never succeed, so
 * retrying it is pointless and the user needs a different one. Whether a fee was taken is
 * deliberately not asserted in either direction. SSIVC's owner has said the uniqueness
 * check runs before the fee is deducted, but the wallet signs and hands over the payment blob before
 * it can ever see a `409/26`, and SPEC.md (§ "reusing a name already in use causes issuance to fail
 * downstream", confirmed 2026-08-13) says the opposite — so nothing here may rest on that ordering.
 * It also must not be worded as `blob_already_settled` ("your payment was already settled" would be
 * false, and its "do not retry ... pays the fee AGAIN" framing would scare the user off a retry with
 * a new name that the message can simply describe accurately).
 *
 * `paidThisCall` because on request_'s fresh-pay route `deps.pay` has ALREADY run by the time SSIVC
 * can answer (the rule here: never deny this call's own payment). `receipt` is absent on the fresh
 * route when SSIVC returned none.
 */
function agentNameInUseMessage(
  err: SsivcError,
  agentName: string,
  paidThisCall: boolean,
  receipt?: string,
): string {
  const code = err.statusCode ? ` (status_code ${err.statusCode})` : ''
  return (
    `AGENT NAME ALREADY IN USE${code}: "${quotedServiceReason(err)}". The credential service refused ` +
    `agentName "${agentName}" because it is already taken, so this request will never succeed with ` +
    `that name — do NOT retry it with the same name. Ask the user for a different agentName. This ` +
    `is a verdict about the NAME only: it does NOT establish whether a fee was taken, in either ` +
    `direction, so never tell the user they were charged or that they were not, and never describe ` +
    `it as a settled payment. ` +
    (paidThisCall
      ? `THIS CALL ITSELF SENT A PAYMENT before the refusal, so a fee may have been spent on this ` +
        `attempt`
      : `No new payment was made by this call`) +
    (receipt ? ` (receipt ${receipt} has been KEPT)` : ``) +
    `. ` +
    (paidThisCall
      ? `A new request with a different agentName pays its own fee, so get the user's agreement ` +
        `first. `
      : `Do NOT pay again for this name. `) +
    `If the user asks about a charge, quote ${receipt ? 'the receipt' : 'the agentName'} and ` +
    `this message to support.`
  )
}

/**
 * True when SSIVC has specifically ruled the payment/receipt invalid — `402` + `kind:
 * 'payment_invalid'` (SPEC.md: "payment blob invalid/expired/underpaid").
 *
 * Split out from {@link isIssuerRejection} rather than folded into it: that function's
 * wording tells the user "that refusal is about the request, not about the settlement", which is
 * exactly backwards here — `payment_invalid` IS SSIVC's verdict about the payment. Folding it into
 * the OTHER bucket (the generic indeterminate branch) is just as wrong the other way: that branch's
 * young-receipt wording says "nothing has gone wrong and no funds are lost", an unsupported positive
 * claim made on the strength of SSIVC's explicit negative one. Neither existing bucket can hold this
 * case honestly, so it gets its own.
 */
function isPaymentInvalidRejection(err: unknown): err is SsivcError {
  return err instanceof SsivcError && err.kind === 'payment_invalid'
}

/**
 * Renders SSIVC's text safe to quote inside an instruction-bearing message.
 *
 * Their string is third-party content that ends up next to sentences telling an agent what to do,
 * so it is stripped of control characters, flattened to one line, capped, and has its quotes
 * neutralised so it cannot appear to close the quotation and continue as instructions. Low urgency
 * while the only writer is SSIVC, but the cost of holding the line here is one function.
 */
function quotedServiceReason(err: SsivcError): string {
  return boundReason(err.message.replace(/^.*?HTTP \d+:\s*/, '') || err.message)
}

/** One line, no quotes or control characters, capped: SSIVC-controlled text goes into agent-facing prose. */
function boundReason(raw: string): string {
  const oneLine = raw
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/["'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!oneLine) return 'no reason given'
  return oneLine.length > 300 ? `${oneLine.slice(0, 300)}…` : oneLine
}

/**
 * SSIVC's actual answer (or the transport failure) behind an outcome the wallet could not resolve,
 * for the "not confirmed yet" messages.
 *
 * Before this the young-receipt wording carried none of it, so the host agent had nothing real to
 * quote and — asked what SSIVC returned — invented a story ("stuck", "normal on testnet"). Same
 * bounding as the refusal messages, and it claims nothing: it only reports what came back.
 */
function ssivcAnswerNote(cause: unknown): string {
  if (cause instanceof SsivcError && cause.httpStatus !== undefined) {
    const code = cause.statusCode ? `, status_code ${cause.statusCode}` : ''
    return ` SSIVC's answer was HTTP ${cause.httpStatus}${code}: "${quotedServiceReason(cause)}".`
  }
  if (cause instanceof Error) {
    return ` The call to SSIVC itself failed before any answer: "${boundReason(cause.message)}".`
  }
  return ''
}

/**
 * A sentence the host agent can relay as-is. Models follow a supplied sentence far more
 * reliably than a list of things not to say, and every other route to the user was the agent's own
 * gloss ("this is normal", "picked up automatically"). Claims none of: success, failure, safety, or
 * that anything will recover by itself — and keeps "do not pay again" (SPEC REQ-19h).
 */
// These used to end "I will check again shortly" — a first-person promise from the AGENT that it
// will act again on its own. That is exactly the fabricated-polling claim QA caught live (an agent
// that said it had "set up an automation" and then never checked again). This tool has no way to
// act between messages at all, so the sentence a model is told to relay verbatim must ask the USER
// to come back, not promise autonomous follow-through it cannot deliver.
const TELL_USER_UNCONFIRMED =
  ` Tell the user: "Your payment was sent, but the credential service has not confirmed it yet, so I ` +
  `cannot say whether it went through. The receipt is saved — please do not pay again. Please message ` +
  `me again in a few minutes and I will check."`
const TELL_USER_QUEUED =
  ` Tell the user: "Your payment was sent and the settlement is still being processed. The receipt is ` +
  `saved — please do not pay again. Please message me again in a few minutes and I will check."`

/** Below this remaining-time threshold, "message back in a few minutes" would send the user past the link's own expiry — the exact second half of the QA incident this rule exists to prevent. */
const RECHECK_MESSAGE_URGENT_THRESHOLD_SECONDS = 300

/**
 * Opens `message` when a call handed back a link without paying. In the QA run an expired
 * link was replaced twice, each time free, and the agent told the user it had paid three times: the
 * results looked identical and the tool description says the tool spends. The verdict goes first so
 * that a summary keeps it.
 */
const NO_NEW_PAYMENT_REPLAYED =
  'No new payment was made on this call: this new link uses a payment already made, which is only used ' +
  'up once the credential is issued. Do not tell the user they paid again, ' +
  'and do not count this link as another fee. '
const NO_NEW_PAYMENT_SAME_LINK =
  'No new payment was made on this call: this is the same link as before, still open, and already ' +
  'paid for. Do not tell the user they paid again. '
/** Opens `message` when SSIVC handed back a session without asking for payment. */
const NO_PAYMENT_NEEDED =
  'No payment was needed: the verification service is not charging for this session, so nothing was paid and no ' +
  'fee applies. Do not tell the user they paid, and do not ask them to agree to a fee. '
const NO_PAYMENT_SAME_LINK =
  'No payment was made on this call: this is the same link as before, still open, and it needed no payment. '

/**
 * Attached to every result where a live SSIVC session now exists but the owner has not finished
 * the identity check. The "no automatic re-check" rule needs to reach the model through this
 * always-present field, not only through the tool description's prose — the same reasoning behind
 * TELL_USER_UNCONFIRMED/TELL_USER_QUEUED above — but the wording must also match the time actually
 * left: telling someone to "message back in a few minutes" on a link that is already dead, or about
 * to die, repeats the exact QA incident this rule exists to prevent, so the phrasing branches on
 * `expiresAt` instead of asserting one sentence for every remaining-time case.
 */
function noAutoRecheckMessage(expiresAt: string, now: Date): string {
  const expiry = sessionExpiryFields(expiresAt, now)
  if (expiry && expiry.expiresInSeconds === 0) {
    return (
      `Tell the user: "This verification link has already expired, so completing the identity ` +
      `check on it will not work now. No automatic re-check happens on this end — please ` +
      `message me back so a new verification link can be started."`
    )
  }
  if (expiry && expiry.expiresInSeconds < RECHECK_MESSAGE_URGENT_THRESHOLD_SECONDS) {
    return (
      `Tell the user: "This verification link expires in ${expiry.expiresIn} — please complete ` +
      `the identity check right now, not later. No automatic re-check happens on this end, ` +
      `so message me back once you have finished."`
    )
  }
  return (
    `Tell the user: "No automatic re-check happens on this end. Please message me again — once ` +
    `you have completed the identity check, or after a few minutes — and I will check the ` +
    `status then."`
  )
}

/**
 * What to tell the user when a receipt replay was rejected rather than left unresolved.
 *
 * Says three things the old wording got wrong: the settlement is not what failed, the receipt was
 * kept, and here is what the service actually said. Still advises retrying — an outage can clear,
 * and the measured one did — but stops presenting a rejection as progress.
 *
 * What it pointedly does NOT say is whether the fee was taken. It cannot know: a settlement can
 * confirm on chain and the service still refuse the request that follows, which is exactly what
 * happened on the incident this came from (SPEC.md §6, REQ-19f).
 *
 * `paidThisCall` exists because this builder is shared by two surfaces with opposite
 * truths. check_ never pays (its `deps` has no `pay`), so "no new payment was made" is always true
 * there and it passes `false`. request_'s FRESH-PAY route already ran `deps.pay` before SSIVC was
 * ever asked to settle, so on the path where the settle queues and a later poll is refused, the
 * hardcoded "no new payment was made" was a false money claim about THIS call. Passing `true` swaps
 * it for an admission instead of a denial. It never claims the fee definitely moved either — only
 * that a payment was attempted on this call, which is the one thing that is known.
 */
function issuerRejectionMessage(
  err: SsivcError,
  receipt: string,
  humanAge: string,
  paidThisCall: boolean,
): string {
  const code = err.statusCode ? ` (status_code ${err.statusCode})` : ''
  return (
    `PAYMENT SENT, BUT THE CREDENTIAL SERVICE REFUSED THE REQUEST${code}: ` +
    `"${quotedServiceReason(err)}". That refusal is about the request, not about the settlement — ` +
    `do not tell the user the payment is still processing, because processing is not what failed. ` +
    `${humanAge} in, receipt ${receipt} has been KEPT` +
    (paidThisCall
      ? `, and THIS CALL ITSELF SENT A PAYMENT before the refusal — so a fee may have been spent on ` +
        `this attempt. It is still `
      : ` and no new payment was made, so this is still `) +
    `recoverable and a refusal can clear once the service recovers — ask the user to message you ` +
    `again in a few minutes, then call check_agent_cert_verification (you cannot act again on ` +
    `your own between messages). It does NOT establish whether the fee was taken: never tell the ` +
    `user they were not charged. Do NOT pay again. If it keeps repeating, quote the receipt and ` +
    `this message to support.`
  )
}

/**
 * What to tell the user when SSIVC has specifically ruled the payment/receipt invalid
 * ({@link isPaymentInvalidRejection}) — deliberately different wording from
 * {@link issuerRejectionMessage}.
 *
 * The generic rejection message reassures that "the refusal is about the request, not about the
 * settlement" — accurate for an upstream fault like the ZVG outage this MR was written for, but
 * backwards here: SSIVC's own classification says this IS a verdict about the payment. So this
 * wording makes no claim about the settlement either way, and — same discipline as every other
 * message on this path — makes no claim about whether the fee was taken. It also does not repeat
 * the false-safety line the generic indeterminate branch was once caught making ("nothing has gone
 * wrong and no funds are lost"): SSIVC gave an explicit negative-leaning answer, so a positive one
 * would be asserting the opposite of what was said.
 *
 * `paidThisCall` for the same reason as {@link issuerRejectionMessage}: on request_'s
 * fresh-pay route the hardcoded "no new payment was made" was false about this very call.
 */
function paymentInvalidMessage(
  err: SsivcError,
  receipt: string,
  humanAge: string,
  paidThisCall: boolean,
): string {
  const code = err.statusCode ? ` (status_code ${err.statusCode})` : ''
  return (
    `PAYMENT SENT, BUT THE CREDENTIAL SERVICE SAYS THIS PAYMENT DID NOT VALIDATE${code}: ` +
    `"${quotedServiceReason(err)}". This is a verdict about the payment itself, not confirmation ` +
    `either way about whether funds moved — do not tell the user they were charged, and do not ` +
    `tell them they were not. ${humanAge} in, receipt ${receipt} has been KEPT` +
    (paidThisCall
      ? `, and THIS CALL ITSELF SENT A PAYMENT before that verdict — so a fee may have been spent ` +
        `on this attempt.`
      : ` and no new payment was made.`) +
    ` Do NOT pay again and do NOT assume this is unrecoverable. Ask the user to message you again ` +
    `in a few minutes, then call check_agent_cert_verification to see if it clears (you cannot ` +
    `act again on your own between messages). If it keeps repeating, quote the receipt and this ` +
    `message to support rather than guessing what it means.`
  )
}

/**
 * Drives a possibly-already-started settlement to a terminal `settled` outcome, retrying with the
 * receipt (never `X-Payment` — REQ-32) until it is or the retry budget runs out. Every retry
 * re-invokes `buildBody`, never reuses a signed envelope: SSIVC rejects a `timestamp` older than 5
 * minutes (error `55`, REQ-28b), and a sponsored settlement can easily outlive that window.
 *
 * `onQueued` is invoked with the receipt the FIRST time (and again any time a later retry returns
 * a DIFFERENT receipt for) a `queued` outcome is observed — not only at give-up. A transient error
 * (a 5xx, a network blip) escaping mid-loop, or the process crashing, must not lose a receipt that
 * was never persisted anywhere else; the give-up write on `SettlementStillQueuedError` alone leaves
 * every attempt before the last one — which is the dominant failure mode over a loop that can run
 * up to 20 minutes — unprotected (REQ-35).
 */
async function resolveSettlement(
  deps: Pick<VerifyAgentCertDeps, 'ssivc' | 'sleep' | 'maxSettlementAttempts' | 'settlementWaitBudgetMs' | 'settlementStuckAfterMs'>,
  buildBody: () => Promise<SsivcSessionRequestBody>,
  initialOutcome: SsivcSessionOutcome,
  onQueued: (receipt: string) => Promise<void>,
): Promise<{ session: SsivcSessionCreated; paymentReceipt: string }> {
  const sleep = deps.sleep ?? defaultSleep
  const maxAttempts = deps.maxSettlementAttempts ?? DEFAULT_MAX_SETTLEMENT_ATTEMPTS
  const waitBudgetMs = deps.settlementWaitBudgetMs ?? DEFAULT_SETTLEMENT_WAIT_BUDGET_MS
  let waitedMs = 0

  let outcome = initialOutcome
  let lastPersistedReceipt: string | undefined
  if (outcome.kind === 'queued') {
    lastPersistedReceipt = outcome.paymentReceipt
    await onQueued(outcome.paymentReceipt)
  }

  for (let attempt = 0; outcome.kind === 'queued' && attempt < maxAttempts; attempt++) {
    const delayMs = retryDelayMs(outcome.retryAfterSeconds)
    // Stop BEFORE a sleep that would overrun the budget rather than after it — overshooting is
    // exactly the failure the bounded wait is about, and a server-supplied retryAfterSeconds must never be
    // able to buy itself one more full MAX_RETRY_DELAY_MS past the ceiling.
    //
    // `attempt > 0` guarantees at least one poll. The budget caps how LONG we wait; it must
    // never mean "do not even ask once". Without this, a budget below the first delay produced zero
    // polls, so SETTLEMENT_WAIT_BUDGET_MS=1 silently disabled settlement polling altogether.
    if (attempt > 0 && waitedMs + delayMs > waitBudgetMs) break
    waitedMs += delayMs
    await sleep(delayMs)
    const receiptSent = outcome.paymentReceipt
    try {
      outcome = await deps.ssivc.createSessionWithReceipt(await buildBody(), receiptSent)
    } catch (err) {
      // Anything other than a clean queued/settled outcome here is indeterminate — see
      // SettlementOutcomeUnknownError's docstring. Never silently swallow it or guess a terminal
      // classification; surface it distinctly so the caller (requestAgentCertVerificationLocked's
      // outer catch) can report it without touching the stored receipt.
      // SSIVC saying the receipt is void is a KNOWN outcome, not an unknown one, so it must
      // not be folded into the indeterminate branch — the advice differs completely.
      if (isReceiptVoid(err)) throw new SettlementReceiptVoidError(err.message, receiptSent)
      throw new SettlementOutcomeUnknownError(
        `the settlement outcome for payment receipt ${receiptSent} could not be determined — ` +
          unresolvedCause(err),
        receiptSent,
        err,
      )
    }
    if (outcome.kind === 'queued' && outcome.paymentReceipt !== lastPersistedReceipt) {
      lastPersistedReceipt = outcome.paymentReceipt
      await onQueued(outcome.paymentReceipt)
    }
  }

  if (outcome.kind === 'queued') {
    throw new SettlementStillQueuedError(
      'PAYMENT SENT — the sponsored settlement is still being processed. Nothing has gone wrong and ' +
        'no funds are lost: the receipt has been saved. Ask the user to message you back in a few ' +
        'minutes, then call check_agent_cert_verification to follow it through (you cannot act ' +
        'again on your own between messages). Do not pay again.' +
        TELL_USER_QUEUED,
      outcome.paymentReceipt,
    )
  }
  return { session: outcome.session, paymentReceipt: outcome.paymentReceipt }
}

/**
 * Sponsorship refused before any money moved — safe to retry as self-pay.
 *
 * Classified on the facilitator's NUMERIC error code. `FacilitatorPrepareClient` throws on
 * `!response.ok` before it unwraps the envelope, so the raw error body — including `errorCode` —
 * ends up inside the thrown `Error`'s message (SSIVC_PAYMASTER_CHANGES.md §9.6). The codes are a
 * stable contract; the prose beside them is not.
 */
const DEFINITIVE_PREPARE_REFUSALS = new Set([
  461411, // X402_UNSUPPORTED_NETWORK  — this network is not sponsored
  461414, // X402_RATE_LIMIT_EXCEEDED  — pool rate limit, or the per-address active-prepare cap (default 5)
  461415, // X402_UNSUPPORTED_ASSET    — sponsorship is ZTP-20 only
])

/** Facilitator's `X402_INSUFFICIENT_FUNDS` — see {@link toFacilitatorInsufficientFundsError}. */
const FACILITATOR_INSUFFICIENT_FUNDS_CODE = 461407

function facilitatorErrorCode(err: unknown): number | undefined {
  const m = /"errorCode"\s*:\s*(\d{6})/.exec(err instanceof Error ? err.message : String(err))
  return m ? Number(m[1]) : undefined
}

/**
 * Wraps an error thrown by `deps.pay` specifically — i.e. provably before any settlement was
 * submitted to SSIVC. Without this boundary, a `4614xx`-shaped code arriving from a LATER stage
 * (e.g. SSIVC relaying a facilitator envelope verbatim inside a `createSessionSettle` error body —
 * see `SsivcClient.error()`'s `text` fallback) would be indistinguishable from a genuine /prepare
 * refusal and could trigger a second `deps.pay(...)` after money already moved. `.cause` is
 * unwrapped back out in the outer catch so no existing error mapping/messages change for callers.
 */
class PrepareStageError extends Error {
  constructor(public readonly cause: unknown) {
    super('prepare stage failed')
    this.name = 'PrepareStageError'
  }
}

function isDefinitiveSponsorshipFailure(err: unknown): boolean {
  // Only an error thrown by deps.pay itself is provably pre-money. Anything from
  // createSessionSettle/resolveSettlement — even one that happens to contain the same error-code
  // shape — arrives AFTER the X-Payment blob was submitted and must never be classified as safe to
  // re-pay.
  if (!(err instanceof PrepareStageError)) return false
  const cause = err.cause
  if (cause instanceof SettlementStillQueuedError) return false // indeterminate — never re-pay
  const code = facilitatorErrorCode(cause)
  // Fail CLOSED. An unrecognised error might mean the payment is in flight; re-paying would
  // double-charge. Only the three codes above are provably pre-money.
  if (code === undefined) return false
  return DEFINITIVE_PREPARE_REFUSALS.has(code)
}

// Deliberately NOT definitive:
//   461407 X402_INSUFFICIENT_FUNDS — the wallet lacks the TOKEN, not the gas. Self-pay needs the same
//          token plus ZTX on top, so falling back fails again, slower. Surface it to the user (see
//          toFacilitatorInsufficientFundsError below — it's not a plain "let it throw" case, because
//          the facilitator's own error carries no asset/amount, only a bare "insufficient_funds").
//   461413 X402_UNEXPECTED_ERROR   — indeterminate by definition.

/**
 * The facilitator's own pre-flight ZTP20-balance check (`POST /prepare`) failed with
 * `X402_INSUFFICIENT_FUNDS` (461407) — provably pre-money (see {@link PrepareStageError}), so this
 * never gets a self-pay retry (see the "Deliberately NOT definitive" note above). ms-zetrix's own
 * `ErrorCode.X402_INSUFFICIENT_FUNDS` message can be a bare `"insufficient_funds"` on an
 * older/unfixed facilitator — naming neither the asset nor an amount — so this reshapes it using
 * the ONE thing the wallet has in hand REGARDLESS of what the facilitator returns: the `accept`
 * entry that was being paid, whose `asset`/`maxAmountRequired` are exactly what the facilitator
 * checked against. The raw facilitator text is still appended verbatim (`rawMessage`), and a
 * current facilitator's own balance detail is also parsed out where available (see
 * {@link extractFacilitatorBalance}).
 *
 * Amounts are rendered HUMAN-readable when `formatAssetAmount` is available (resolves the ZTP20
 * contract's real symbol/decimals — e.g. "1 JMYR" instead of "1000000 of asset
 * ZTX3WeinXtt28YMyr4vUZ14ddTgEMGeuc1e6b") — without it, callers were led to top up by the RAW base-
 * unit count as if it were whole tokens (a 1,000,000x overshoot for a 6-decimal asset). Falls back to
 * raw asset/amount when no formatter is configured (e.g. in tests), same as before this existed.
 */
class FacilitatorInsufficientFundsError extends Error {
  constructor(requiredHuman: string, availableHuman: string | undefined, rawMessage: string) {
    super(
      `insufficient funds: the sponsored payment requires ${requiredHuman}` +
        (availableHuman !== undefined ? ` — this wallet currently holds ${availableHuman}` : ' and this wallet does not hold enough of it') +
        ` (facilitator: ${rawMessage})`,
    )
    this.name = 'FacilitatorInsufficientFundsError'
  }
}

/**
 * Extracts the `available` balance the facilitator reported for a 461407, preferring the
 * STRUCTURED `messages[0].detail` field (`[contractAddress, requiredAmount, balance]` — ms-zetrix
 * passes `ApplicationException.getArgs()` straight through) over the bracketed TEXT
 * (`"insufficient_funds [<contractAddress>, <requiredAmount>, <balance>]"`) baked into `message` —
 * that text is free-form prose with no format guarantee, whereas `detail` is a real field on the
 * response schema. Falls back to the text regex for an older facilitator that only emits the
 * bracketed text, and returns `undefined` if neither is present (an older/unfixed facilitator, or
 * the response was truncated — the raw HTTP client caps the captured error body at 300 chars).
 */
function extractFacilitatorBalance(rawMessage: string): string | undefined {
  const braceIdx = rawMessage.indexOf('{')
  if (braceIdx !== -1) {
    try {
      const body = JSON.parse(rawMessage.slice(braceIdx)) as { messages?: Array<{ detail?: unknown }> }
      const detail = body.messages?.[0]?.detail
      // [contractAddress, requiredAmount, balance] — index 2 is the balance (see
      // FacilitatorPrepareService.checkZtp20Balance's ApplicationException args order).
      if (Array.isArray(detail) && detail.length >= 3 && detail[2] !== null && detail[2] !== undefined) {
        return String(detail[2])
      }
    } catch {
      // Truncated or malformed JSON — fall through to the text regex below.
    }
  }
  const m = /insufficient_funds \[[^,]+,\s*[^,]+,\s*([^\]]+)\]/.exec(rawMessage)
  return m ? m[1].trim() : undefined
}

/**
 * Reshape a `461407` failure from `attemptCandidate`'s `PrepareStageError` into
 * {@link FacilitatorInsufficientFundsError}; any other error passes through unchanged. Also passes
 * through unchanged if `accept` itself is missing `asset`/`maxAmountRequired` — both are optional on
 * `PayRequirement`, and a message built from empty strings would be worse than the raw error it's
 * meant to replace.
 */
async function toFacilitatorInsufficientFundsError(
  err: unknown,
  accept: PayRequirement,
  formatAssetAmount?: (asset: string, raw: string) => Promise<string>,
): Promise<unknown> {
  if (!(err instanceof PrepareStageError)) return err
  if (facilitatorErrorCode(err.cause) !== FACILITATOR_INSUFFICIENT_FUNDS_CODE) return err
  const asset = accept.asset ?? ''
  const maxAmountRequired = accept.maxAmountRequired ?? ''
  if (!asset || !maxAmountRequired) return err
  const rawMessage = err.cause instanceof Error ? err.cause.message : String(err.cause)

  const requiredHuman = formatAssetAmount ? await formatAssetAmount(asset, maxAmountRequired) : `${maxAmountRequired} of asset "${asset}"`
  const availableRaw = extractFacilitatorBalance(rawMessage)
  const availableHuman = availableRaw !== undefined && formatAssetAmount ? await formatAssetAmount(asset, availableRaw) : availableRaw

  return new FacilitatorInsufficientFundsError(requiredHuman, availableHuman, rawMessage)
}

/** Pays a single candidate through to a settled session. Threads `onQueued` to {@link resolveSettlement}
 * so a queued receipt is persisted exactly as robustly whether this is the primary or the self-pay
 * fallback attempt. */
async function attemptCandidate(
  deps: Pick<VerifyAgentCertDeps, 'ssivc' | 'pay' | 'sleep' | 'maxSettlementAttempts' | 'settlementWaitBudgetMs' | 'settlementStuckAfterMs'>,
  accept: PayRequirement,
  buildBody: () => Promise<SsivcSessionRequestBody>,
  onQueued: (receipt: string) => Promise<void>,
  onSigned: () => void = () => {},
): Promise<{ session: SsivcSessionCreated; paymentReceipt: string }> {
  let xPayment: string
  try {
    xPayment = await deps.pay(accept)
  } catch (err) {
    throw new PrepareStageError(err)
  }
  onSigned()
  const initialOutcome = await deps.ssivc.createSessionSettle(await buildBody(), xPayment)
  return resolveSettlement(deps, buildBody, initialOutcome, onQueued)
}

async function payAndCreateSession(
  deps: Pick<
    VerifyAgentCertDeps,
    'ssivc' | 'pay' | 'sleep' | 'gasPreference' | 'maxSettlementAttempts' | 'settlementWaitBudgetMs' | 'settlementStuckAfterMs' | 'formatAssetAmount'
  >,
  buildBody: () => Promise<SsivcSessionRequestBody>,
  onQueued: (receipt: string) => Promise<void>,
  confirmed: ConfirmedQuote,
  book: QuoteBook,
): Promise<{ session: SsivcSessionCreated; paymentReceipt: string }> {
  const started = await firstCall(deps, await buildBody())
  // SSIVC stopped charging after the quote: it made the session instead of asking for payment. Nothing is paid.
  if (started.kind === 'created') return { session: started.session, paymentReceipt: '' }
  const challenge = started.challenge
  // The confirmed gas model picks the option (review R1): the user agreed to that option's price, not the other's.
  const candidates = orderAccepts(challenge.accepts, confirmed.gasModel)
  const primary = candidates[0]
  if (!primary) throw new NoPaymentOptionsError('SSIVC 402 returned no usable payment options')
  const difference = priceMismatch(confirmed, quoteOf(primary))
  if (difference) throw new PriceChangedError(verificationQuoteOf(primary), difference)
  try {
    // The quote is spent once the payment is signed: from then on money can move, so it is never paid twice. A
    // refusal before that (funds, cap, spending policy) leaves it usable, so the user need not be asked again.
    return await attemptCandidate(deps, primary, buildBody, onQueued, () => book.consume(confirmed.quoteId))
  } catch (err) {
    // Sponsored refused before any money moved: self-pay is the only option left, but it is a different price (its
    // own token and amount, plus ZTX gas), so it is offered to the user rather than paid (review R1). Never the
    // reverse, and never on an indeterminate outcome, where the first payment may still settle.
    const fallback = candidates[1]
    if (!fallback || !isSponsored(primary) || isSponsored(fallback) || !isDefinitiveSponsorshipFailure(err)) {
      throw await toFacilitatorInsufficientFundsError(err, primary, deps.formatAssetAmount)
    }
    throw new PriceChangedError(
      verificationQuoteOf(fallback),
      'the sponsored option was refused before anything was paid, and the only option left is paying the network gas yourself, at its own price',
    )
  }
}

/** A payment option as the quote a `needsConfirmation` result carries. */
function verificationQuoteOf(accept: PayRequirement): VerificationQuote {
  const q = quoteOf(accept)
  return { asset: q.asset, maxAmountRequired: q.maxAmountRequired, ...(q.payTo ? { payTo: q.payTo } : {}), gasModel: q.gasModel }
}

/**
 * The payment request about to be paid is not the one the user confirmed (review R1, option A). Thrown before
 * `deps.pay`, so nothing was paid; it becomes a `needsConfirmation` result carrying the request's own price.
 */
class PriceChangedError extends Error {
  constructor(
    readonly quote: VerificationQuote,
    readonly difference: string,
  ) {
    super(`price changed: ${difference}`)
    this.name = 'PriceChangedError'
  }
}

export async function requestAgentCertVerification(
  deps: VerifyAgentCertDeps,
  input: RequestAgentCertVerificationInput,
): Promise<RequestVerificationResult> {
  // Every session this tool hands back carries the time left, worked out here from the
  // wallet's own clock, so the host agent never has to do timezone arithmetic itself.
  return withNextStep(withSessionExpiry(await requestAgentCertVerificationInner(deps, input), deps.now()))
}

/**
 * The one decision in each result, as a field. An error says follow_message: its text says what to tell the user
 * and often names the next step (check_agent_cert_verification, clear_stuck_payment_receipt), so a bare "stop" would
 * strand a model that follows the field (review R2).
 */
function withNextStep(result: RequestVerificationResult): RequestVerificationResult {
  if ('needsConfirmation' in result) return result
  if ('error' in result) return { ...result, nextStep: 'follow_message' }
  if ('existingVerifiedVc' in result) {
    // BR-13: the question names the cert being replaced, and says when it has expired.
    const held = result.existingVerifiedVc
    const date = held.validUntil ? held.validUntil.slice(0, 10) : undefined
    const state = held.expired ? (date ? `, which expired on ${date}` : ', which has expired') : date ? `, valid until ${date}` : ''
    return {
      ...result,
      nextStep: 'ask_user_whether_to_replace',
      askUser: `You already have a Verified Agent Cert (credential id ${held.vcId})${state}. A new one replaces it. Do you want to replace it?`,
    }
  }
  if ('settlementPending' in result) {
    // A refusal or a ruling on the payment is not something to wait out: its `message` says what to tell the user.
    return { ...result, nextStep: result.issuerRejected || result.paymentInvalid ? 'follow_message' : 'wait_then_check' }
  }
  if ('sessionId' in result) return { ...result, nextStep: 'show_link_and_wait' }
  return result
}

/**
 * The price, and the question to ask, for a call that would pay but was not confirmed. The quote is the free
 * phase-1 challenge, so nothing moves and no session is created.
 */
async function askToConfirmPayment(
  deps: VerifyAgentCertDeps,
  agentName: string,
  input: RequestAgentCertVerificationInput,
  lead = '',
  /** The price SSIVC already answered with on this call, so it is not asked for again. */
  priced?: SsivcChallenge,
): Promise<RequestVerificationResult> {
  let quoted: Awaited<ReturnType<typeof challengeQuote>>
  try {
    quoted = priced ? quoteFromChallenge(deps, priced, input) : await challengeQuote(deps, agentName, input)
  } catch (err) {
    if (isAgentNameInUse(err)) return { error: freeAgentNameInUseMessage(err, agentName) }
    throw err
  }
  // SSIVC was not charging after all and made the session; it is kept and handed back, not lost.
  if ('created' in quoted) return recordFreeSession(deps, agentName, optionalRequestFields(input), quoted.created)
  if (!('quote' in quoted)) return quoted
  return needsConfirmationResult(deps, quoted.quote, lead, verificationBinding(agentName, input))
}

/** What a Verified quote is for: this agent name, with these optional details. */
function verificationBinding(agentName: string, input: RequestAgentCertVerificationInput): QuoteBinding {
  return { tool: 'request_agent_cert_verification', subject: agentName, details: canonicalizeJson(ownerSuppliedFields(input)) }
}

/** Whether `confirm` is a quote this wallet gave for this request, unexpired, unused and unchanged. */
function confirmationVerdict(
  deps: VerifyAgentCertDeps,
  agentName: string,
  input: RequestAgentCertVerificationInput,
): { verdict: QuoteVerdict | 'none'; confirmed?: ConfirmedQuote } {
  const confirmed = asPriceConfirmation(input.confirm)
  if (!confirmed) return { verdict: 'none' }
  return { verdict: (deps.quoteBook ?? defaultQuoteBook).check(confirmed.quoteId, verificationBinding(agentName, input), confirmed), confirmed }
}

/** The price stop itself, for a quote already in hand (an unconfirmed call, or a payment request that changed). */
async function needsConfirmationResult(
  deps: VerifyAgentCertDeps,
  priced: VerificationQuote,
  lead: string,
  binding: QuoteBinding,
  afterDiscard = false,
): Promise<RequestVerificationNeedsConfirmation> {
  // Every price stop gives a fresh quote id, bound to this request.
  const { quoteId } = (deps.quoteBook ?? defaultQuoteBook).issue(binding, {
    asset: priced.asset,
    maxAmountRequired: priced.maxAmountRequired,
    payTo: priced.payTo ?? '',
    gasModel: priced.gasModel,
  })
  const quote = { ...priced, quoteId }
  const display = (await renderPrice(deps.formatAssetAmount, quote.asset, quote.maxAmountRequired)) + gasNote(quote)
  // After a discard the receipt is gone, so repeating discardStuckReceiptAndPayFresh would be refused (review R2).
  const keep = afterDiscard
    ? `The stuck receipt was already discarded on this call, so call again WITHOUT discardStuckReceiptAndPayFresh, keeping ` +
      `every other argument the same.`
    : `Keep every other argument the same (confirmReplaceExistingVc and discardStuckReceiptAndPayFresh too, if you sent them).`
  return {
    needsConfirmation: true,
    paidThisCall: false,
    quote,
    nextStep: 'ask_user_to_confirm_payment',
    askUser: `Starting the Verified Agent Cert verification costs ${display}. Shall I go ahead?`,
    message:
      `NOT PAID YET: ${lead}starting this verification costs ${display}, and nothing has been paid. Tell the user the price ` +
      `and ask. Only after their explicit yes to this payment, call again with confirm set to this exact quote object ` +
      `(asset, maxAmountRequired, payTo, gasModel, quoteId, unchanged). ${QUOTE_TERMS} ${keep} A yes to something else, such ` +
      `as the name, is not a yes to the payment; confirm: true is not accepted.`,
  }
}

/** A price in whole tokens when the wallet can resolve decimals; never a bare base-unit number presented as tokens. */
async function renderPrice(
  formatAssetAmount: ((asset: string, raw: string) => Promise<string>) | undefined,
  asset: string,
  raw: string,
): Promise<string> {
  if (raw === '') return `an amount the service did not state (asset "${asset}")`
  if (formatAssetAmount) {
    try {
      return await formatAssetAmount(asset, raw)
    } catch {
      // Falls through to the raw form below, which says what it is.
    }
  }
  return `${raw} base units of asset "${asset}"`
}

async function requestAgentCertVerificationInner(
  deps: VerifyAgentCertDeps,
  input: RequestAgentCertVerificationInput,
): Promise<RequestVerificationResult> {
  if (!input.agentName || !input.agentName.trim()) {
    throw new Error('requestAgentCertVerification: agentName is required')
  }
  const agentName = input.agentName.trim()
  // Before anything else, a dry run included: a price must not be read for a request that would be refused (BR-02).
  const refused = refusedOwnerFields(input)
  if (refused) return refused

  // A quote takes NEITHER the request lock NOR the prior-session check, deliberately. Both exist to
  // stop two paying requests colliding or one silently orphaning another's receipt —
  // neither hazard applies to a call that cannot spend and cannot create a session.
  // Routing a quote through them would make preflight unanswerable exactly while a session is in
  // flight, which is when a user most wants to know the price.
  // Refused rather than ignored: a caller who asked to discard AND to quote has contradicted itself,
  // and silently quoting would leave it believing a receipt was thrown away when nothing happened.
  if (input.dryRun && input.discardStuckReceiptAndPayFresh !== undefined) {
    return {
      error:
        `dryRun and discardStuckReceiptAndPayFresh cannot be combined — nothing was discarded and ` +
        `nothing was quoted. A quote never spends and never discards; discarding a receipt forfeits a ` +
        `real payment. Decide which one you meant and call again with only that.`,
    }
  }
  if (input.dryRun) return quoteVerification(deps, agentName, input)

  // withRequestLock must be the very next thing that happens, before any await, so a second
  // concurrent call queues behind this one instead of racing it — see its docstring.
  return withRequestLock(() => requestAgentCertVerificationLocked(deps, agentName, input))
}

/**
 * The one optional detail the owner may supply (PRD v1.3.2 BR-02): `agentPurpose`. `ownerType`, `ownerVerified` and
 * `evidenceAssuranceLevel` are not among them: SSIVC sets those ({@link SSIVC_SET_FIELDS}), so they are never copied
 * here, not even from a stored record an older wallet wrote with them.
 *
 * What a quote is bound to ({@link verificationBinding}).
 */
function ownerSuppliedFields(source: { agentPurpose?: unknown }): Record<string, string> {
  const fields: Record<string, string> = {}
  if (typeof source.agentPurpose === 'string' && source.agentPurpose) fields.agentPurpose = source.agentPurpose
  return fields
}

/** The optional session-request fields, absent ones omitted. */
type OptionalRequestFields = { agentPurpose?: string; replacing?: true }

/**
 * The optional request fields: the owner's details, plus `replacing: true` for a replacement (BR-07).
 *
 * One definition shared by {@link buildSessionBody}, the session-store writes, and the
 * store-driven replay in {@link checkAgentCertVerification}. If they ever drift, a replayed body
 * stops matching what the user paid for — the exact silent data loss this ticket exists to prevent.
 */
function optionalRequestFields(source: { agentPurpose?: unknown; replacing?: unknown }): OptionalRequestFields {
  return { ...ownerSuppliedFields(source), ...(source.replacing === true ? { replacing: true as const } : {}) }
}

/**
 * The fields SSIVC sets, which a caller may no longer pass (BR-02): `ownerType` as the issuer (product owner decision,
 * 2026-12-03), `ownerVerified` and `evidenceAssuranceLevel` from the owner's identity check. Refused rather than
 * ignored: dropping them silently would leave the agent believing it had told SSIVC who the owner is, or that the owner
 * is verified.
 */
const SSIVC_SET_FIELDS = ['ownerType', 'ownerVerified', 'evidenceAssuranceLevel'] as const

function refusedOwnerFields(input: RequestAgentCertVerificationInput): RequestVerificationFailure | undefined {
  const passed = SSIVC_SET_FIELDS.filter((k) => (input as unknown as Record<string, unknown>)[k] !== undefined)
  if (passed.length === 0) return undefined
  const named = passed.length === 1 ? passed[0] : `${passed.slice(0, -1).join(', ')} and ${passed[passed.length - 1]}`
  return {
    error:
      `${named} cannot be set by the agent: the credential service (SSIVC) sets ${passed.length === 1 ? 'it' : 'them'} ` +
      `when it issues the credential — ownerVerified and evidenceAssuranceLevel from the owner's identity ` +
      `check — so a request may not claim ${passed.length === 1 ? 'it' : 'them'}. Nothing was quoted, paid or ` +
      `started. Call request_agent_cert_verification again without ${passed.length === 1 ? 'it' : 'them'}. Do not ` +
      `tell the user they are verified: that is only known once the credential is issued.`,
  }
}

/**
 * The signed SSIVC session request. `signedData` covers every other field, so the fields are signed exactly as sent.
 *
 * Rebuilt (and re-signed) on EVERY attempt, never reused: SSIVC rejects a `timestamp` older than its window (error `55`,
 * REQ-28b; 15 minutes in its OpenAPI), and a sponsored settlement retry loop can easily outlive that window.
 */
async function buildSessionBody(
  // Narrowed to exactly what it uses, so advanceQueuedSettlement no longer needs a
  // `deps as VerifyAgentCertDeps` cast to call it — that cast re-widened the very type whose
  // narrowness is what makes "check_ cannot pay" structural rather than a promise.
  deps: Pick<VerifyAgentCertDeps, 'publicKeyHex' | 'address' | 'now' | 'holderDid' | 'signHexBlob'>,
  agentName: string,
  input: RequestAgentCertVerificationInput,
): Promise<SsivcSessionRequestBody> {
  const fields: Record<string, string | boolean> = {
    publicKey: deps.publicKeyHex,
    address: deps.address,
    timestamp: isoSeconds(deps.now()),
    agentName,
    id: agentName,
    ownerReference: deps.holderDid,
  }
  Object.assign(fields, optionalRequestFields(input))

  // signedData covers every field above (never signedData itself) — see canonical-json.ts.
  const digestHex = createHash('sha256').update(canonicalizeJson(fields), 'utf8').digest('hex')
  const { signBlob: signedData } = await deps.signHexBlob(digestHex)
  return { ...fields, signedData } as SsivcSessionRequestBody
}

/**
 * The quote request: the signed fields of a session request without the ones that only exist once a name is chosen. SSIVC
 * verifies the signature over the fields it receives, so this signs exactly these.
 */
async function buildQuoteBody(
  deps: Pick<VerifyAgentCertDeps, 'publicKeyHex' | 'address' | 'now' | 'holderDid' | 'signHexBlob'>,
  replacing: boolean,
): Promise<SsivcQuoteRequestBody> {
  const fields = {
    publicKey: deps.publicKeyHex,
    address: deps.address,
    timestamp: isoSeconds(deps.now()),
    ownerReference: deps.holderDid,
    // BR-07: a replacement's price is asked for as a replacement.
    ...(replacing ? { replacing: true as const } : {}),
  }
  const digestHex = createHash('sha256').update(canonicalizeJson(fields), 'utf8').digest('hex')
  const { signBlob: signedData } = await deps.signHexBlob(digestHex)
  return { ...fields, signedData }
}

/**
 * What SSIVC says a session costs, from its quote, which creates nothing and needs no name. `undefined` when this SSIVC has
 * no quote, so the caller uses the 402 check.
 */
async function readSsivcQuote(deps: VerifyAgentCertDeps, replacing: boolean): Promise<SsivcQuote | undefined> {
  if (typeof deps.ssivc.quoteSession !== 'function') return undefined
  return deps.ssivc.quoteSession(await buildQuoteBody(deps, replacing))
}

/**
 * Whether the local cache holds a Verified Agent Cert for this holder, valid or expired. Cheap and without network, for a
 * dry run only; a lookup that fails counts as nothing held, so the quote is a fresh issuance's (a real payment re-quotes).
 */
async function holdsVerifiedVc(deps: Pick<VerifyAgentCertDeps, 'cache' | 'verifiedTemplateId'>): Promise<boolean> {
  try {
    return !!(await findHeldVerifiedVc(deps))?.vcId
  } catch {
    return false
  }
}

/**
 * The held Verified credential, valid or expired, under the configured Verified template; null when none is held. An old AI
 * Birthcert stored there is not held: it is no longer accepted, so a new one is a first issuance, not a replacement.
 */
async function findHeldVerifiedVc(deps: Pick<VerifyAgentCertDeps, 'cache' | 'verifiedTemplateId'>): Promise<CachedVc | null> {
  if (!deps.cache || !deps.verifiedTemplateId) return null
  const found = await deps.cache.get(deps.verifiedTemplateId)
  return found?.vcId && !isLegacyAiBirthcert(found.vc) ? found : null
}

/**
 * The price for a dry run (credential_preflight). SSIVC's quote when it has one: no session is created, no name is needed,
 * and `paymentRequired` says whether anything is charged. Otherwise the 402 check an older SSIVC supports.
 */
async function quoteVerification(
  deps: VerifyAgentCertDeps,
  agentName: string,
  input: RequestAgentCertVerificationInput,
): Promise<RequestVerificationResult> {
  // A replacement's price only when there is a held cert to replace, valid or expired: the agent's word
  // alone is not enough, as on the paid path.
  const replacing = input.replacing === true && (await holdsVerifiedVc(deps))
  const priced = await readSsivcQuote(deps, replacing)
  if (!priced) {
    // This SSIVC has no quote route, so the only way to see its price is a session request. That request never carries the
    // user's name or details: a session SSIVC makes from it would hold the name, and the user's real request would then be
    // refused as a taken name. It carries a throwaway name of its own instead.
    const probed = await challengeQuote(deps, priceCheckName(deps.now()), {
      agentName: '',
      gasPayer: input.gasPayer,
      replacing: replacing || undefined,
    })
    // SSIVC is not charging, so the probe made a session nobody will receive. It is dropped, and reported as what it is: a
    // free price.
    if ('created' in probed) return { quote: FREE_QUOTE }
    return probed
  }
  const requestedGasPayer = input.gasPayer === 'self' || input.gasPayer === 'sponsored' ? input.gasPayer : undefined
  const chosen = orderAccepts(priced.accepts, requestedGasPayer ?? deps.gasPreference ?? 'sponsored')[0]
  // Free with nothing to choose from is still an answer: the request starts free in the same case.
  if (!chosen && priced.paymentRequired === false) return { quote: FREE_QUOTE }
  if (!chosen) return { error: 'SSIVC quote returned no usable payment options' }
  return {
    quote: {
      asset: String(chosen.asset ?? ''),
      maxAmountRequired: String(chosen.maxAmountRequired ?? ''),
      ...(chosen.payTo ? { payTo: String(chosen.payTo) } : {}),
      gasModel: isSponsored(chosen) ? 'sponsored' : 'self',
      // Only when SSIVC said so. Left out otherwise, which the readiness check reads as "may charge".
      ...(priced.paymentRequired === undefined ? {} : { paymentRequired: priced.paymentRequired }),
    },
  }
}

/**
 * The name a price check sends to an SSIVC that has no quote route. Never the user's: a session made from it must not hold a
 * name the user may choose. Unique per call, so repeated checks do not collide with each other.
 */
function priceCheckName(now: Date): string {
  return `price-check-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** The price shown for a free SSIVC that gave no options of its own. Nothing is charged, so nothing here is ever paid. */
const FREE_QUOTE: VerificationQuote = { asset: 'ZTX', maxAmountRequired: '0', gasModel: 'self', paymentRequired: false }

/**
 * The first call of a session request, with no payment. A price (402), or, when SSIVC is not charging, the session it
 * created. A client without `startSession` can only read a 402, which is the old behaviour.
 */
async function firstCall(
  deps: Pick<VerifyAgentCertDeps, 'ssivc'>,
  body: SsivcSessionRequestBody,
): Promise<SsivcStartOutcome> {
  if (typeof deps.ssivc.startSession === 'function') return deps.ssivc.startSession(body)
  return { kind: 'challenge', challenge: await deps.ssivc.createSessionChallenge(body) }
}

/** The price of a challenge, as the quote a result carries, or the error when it has no usable option. */
function quoteFromChallenge(
  deps: Pick<VerifyAgentCertDeps, 'gasPreference'>,
  challenge: SsivcChallenge,
  input: Pick<RequestAgentCertVerificationInput, 'gasPayer'>,
): { quote: VerificationQuote } | { error: string } {
  const requestedGasPayer = input.gasPayer === 'self' || input.gasPayer === 'sponsored' ? input.gasPayer : undefined
  const chosen = orderAccepts(challenge.accepts, requestedGasPayer ?? deps.gasPreference ?? 'sponsored')[0]
  if (!chosen) return { error: 'SSIVC 402 returned no usable payment options' }

  return {
    quote: {
      asset: String(chosen.asset ?? ''),
      maxAmountRequired: String(chosen.maxAmountRequired ?? ''),
      ...(chosen.payTo ? { payTo: String(chosen.payTo) } : {}),
      // Report the option that would actually be paid, not merely what was offered — the ranking
      // already discards a sponsored quote we could not act on.
      gasModel: isSponsored(chosen) ? 'sponsored' : 'self',
    },
  }
}

/**
 * The first call, no payment header, no settle, no lock. Answers with the price, or with `created` when SSIVC was not
 * charging and made a session: that session is real, so the caller must keep it.
 */
async function challengeQuote(
  deps: VerifyAgentCertDeps,
  agentName: string,
  input: RequestAgentCertVerificationInput,
): Promise<{ quote: VerificationQuote } | { error: string } | { created: SsivcSessionCreated }> {
  const started = await firstCall(deps, await buildSessionBody(deps, agentName, input))
  if (started.kind === 'created') return { created: started.session }
  return quoteFromChallenge(deps, started.challenge, input)
}

/**
 * Starts a session without any payment, but ONLY when SSIVC's own quote says nothing is charged (`paymentRequired` is exactly
 * `false`). Anything else, a quote that cannot be read included, takes the paying path, which asks before it pays.
 *
 * Returns nothing when the paying path should run: the quote did not say free. When SSIVC began charging between the quote
 * and this call, the price it answered with is handed back (`challenge`) so the price stop does not ask for it again. A
 * session SSIVC creates is a real one, which is why the quote is asked first and the request carries the user's real name.
 */
async function startFreeSession(
  deps: VerifyAgentCertDeps,
  agentName: string,
  input: RequestAgentCertVerificationInput,
): Promise<{ done: RequestVerificationResult } | { challenge: SsivcChallenge } | undefined> {
  if (typeof deps.ssivc.quoteSession !== 'function' || typeof deps.ssivc.startSession !== 'function') return undefined
  let priced: SsivcQuote | undefined
  try {
    priced = await readSsivcQuote(deps, input.replacing === true)
  } catch {
    // Cannot tell. The paying path asks the user before it pays, so not knowing is safe there.
    return undefined
  }
  if (priced?.paymentRequired !== false) return undefined

  let started: SsivcStartOutcome
  try {
    started = await deps.ssivc.startSession(await buildSessionBody(deps, agentName, input))
  } catch (err) {
    if (isAgentNameInUse(err)) return { done: { error: freeAgentNameInUseMessage(err, agentName) } }
    throw err
  }
  if (started.kind === 'challenge') return { challenge: started.challenge }
  return { done: await recordFreeSession(deps, agentName, optionalRequestFields(input), started.session) }
}

/**
 * Keeps a session SSIVC created without asking for payment, and gives it back as one. The empty receipt is how the saved
 * session says it needed no payment: it is never replayed or reported as a payment to reuse.
 *
 * A save that fails does not lose the link: the session exists and is one-time, so the link is returned with a note that
 * the wallet could not keep it.
 */
async function recordFreeSession(
  deps: Pick<VerifyAgentCertDeps, 'sessionStore' | 'now' | 'holderDid'>,
  agentName: string,
  fields: OptionalRequestFields,
  session: SsivcSessionCreated,
): Promise<RequestVerificationResult> {
  let unsaved = ''
  try {
    await deps.sessionStore.set({
      sessionId: session.sessionId,
      agentName,
      createdAt: deps.now().toISOString(),
      verificationUrl: session.verificationUrl,
      paymentReceipt: '',
      holderDid: deps.holderDid,
      ...fields,
    })
  } catch {
    unsaved =
      'This wallet could not save the session, so check_agent_cert_verification will not find it: give the user the ' +
      'link now, and do not start another. '
  }
  const optional = Object.keys(fields).length ? ' and the details you gave' : ''
  return {
    ...session,
    paidThisCall: false,
    message:
      NO_PAYMENT_NEEDED +
      `It was started for agentName "${agentName}"${optional}: tell the user that name, so a mistake is caught before they verify. ` +
      // A session the wallet could not save cannot be followed up, so there is no re-check to promise.
      (unsaved || noAutoRecheckMessage(session.expiresAt, deps.now())),
  }
}

/** The name is taken. In a session that needs no payment there is no fee to speak of, so the message says only that. */
function freeAgentNameInUseMessage(err: SsivcError, agentName: string): string {
  const code = err.statusCode ? ` (status_code ${err.statusCode})` : ''
  return (
    `AGENT NAME ALREADY IN USE${code}: "${quotedServiceReason(err)}". The credential service refused agentName "${agentName}" ` +
    `because it is already taken, so do NOT retry it with the same name. Nothing was paid. The name may belong to a session ` +
    `started earlier, possibly this user's own whose link was lost, so ask the user for a different agentName.`
  )
}

/**
 * The one-call form of "discard the stuck receipt, then pay again".
 *
 * Same consent token as `clear_stuck_payment_receipt` — the exact receipt id, echoed back — so this
 * cannot discard anything the agent was not first shown. It runs inside the request lock, so the
 * discard and the payment that follows are one atomic step from any other caller's point of view:
 * no window where the record is gone but the replacement payment has not been made.
 */
async function discardStuckReceiptBeforePaying(
  deps: Pick<VerifyAgentCertDeps, 'sessionStore' | 'now' | 'settlementStuckAfterMs'>,
  confirmReceiptId: string,
  options: { checkOnly?: boolean } = {},
): Promise<{ refusal: RequestVerificationFailure } | { discarded: string }> {
  const stored = await deps.sessionStore.get()
  if (!stored) {
    return {
      refusal: {
        error:
          `Nothing was discarded and nothing was paid: this wallet holds no payment receipt at all. ` +
          `There is nothing to start over from — call request_agent_cert_verification again without ` +
          `discardStuckReceiptAndPayFresh and it will pay normally.`,
      },
    }
  }
  if (stored.paymentReceipt === '') {
    return {
      refusal: {
        error:
          `Nothing was discarded and nothing was paid: the saved verification session needed no payment, so there is no ` +
          `receipt to discard. Call request_agent_cert_verification again without discardStuckReceiptAndPayFresh.`,
      },
    }
  }
  if (stored.paymentReceipt !== confirmReceiptId) {
    return {
      refusal: {
        paymentReceipt: stored.paymentReceipt,
        error:
          `discardStuckReceiptAndPayFresh does not match the stored receipt — nothing was discarded ` +
          `and NOTHING WAS PAID. Stored receipt is ${stored.paymentReceipt}; you sent ` +
          `${confirmReceiptId}. Confirm with the user which payment they are forfeiting before retrying.`,
      },
    }
  }
  // This protection is kept: a record with a real sessionId still holds a verification link SSIVC
  // issued exactly once. Throwing that away needs its own deliberate confirmation, not a flag on the
  // paying tool — and the user may not need to pay at all, since that session is already bought.
  if (stored.sessionId !== '') {
    return {
      refusal: {
        paymentReceipt: stored.paymentReceipt,
        error:
          `STOP — nothing was discarded and nothing was paid. Receipt ${stored.paymentReceipt} is not ` +
          `stuck: it belongs to live verification session ${stored.sessionId}, which is already paid ` +
          `for. Call check_agent_cert_verification to get its verification link and finish it — ` +
          `paying again here would buy a second copy of something the user already owns. If they ` +
          `genuinely want to abandon it, clear_stuck_payment_receipt asks for its own confirmation.`,
      },
    }
  }
  // Only a receipt that has aged past the stuck threshold may be discarded. Checked AFTER the
  // id and live-session checks so those refusals keep their own, more specific, wording.
  const stuckAfterMs = deps.settlementStuckAfterMs ?? DEFAULT_SETTLEMENT_STUCK_AFTER_MS
  const age = settlementAge(stored, deps.now(), stuckAfterMs)
  if (!age.stuck) {
    return {
      refusal: {
        paymentReceipt: stored.paymentReceipt,
        error: notStuckYetMessage(stored.paymentReceipt, age.humanAge, stuckAfterMs),
      },
    }
  }
  if (options.checkOnly) return { discarded: stored.paymentReceipt }
  await deps.sessionStore.clear()
  return { discarded: stored.paymentReceipt }
}

/**
 * What to tell the agent about the saved record when an issued session cannot be resolved. A session that needed no payment
 * has no receipt, so there is nothing to clear and no second fee to warn about.
 */
function unresolvedReceiptAdvice(stored: StoredSsivcSession): string {
  if (stored.paymentReceipt === '') {
    return 'This session needed no payment, so there is no payment receipt to clear. Starting over costs nothing.'
  }
  return (
    `Show the user payment receipt ${stored.paymentReceipt} and, only with their explicit agreement, call ` +
    `clear_stuck_payment_receipt with confirmReceiptId set to exactly that id and ` +
    `confirmDiscardLiveSession set to true. This clears only this WALLET's local record ` +
    `of the session; it does not destroy, undo, or refund any credential that already ` +
    `exists. Once cleared, the next request_agent_cert_verification pays a SECOND fee ` +
    `regardless of whether a credential already exists, so make sure the user understands ` +
    `that before agreeing.`
  )
}

/** {@link checkExistingVerifiedVc}'s verdict. */
type ExistingVcCheck =
  | { kind: 'none' }
  /**
   * A VC exists (cached, or resolved from a prior issued session) and the owner confirmed replacing it with its exact
   * `vcId`. The request goes ahead marked `replacing: true` (BR-07); `expired` says whether the replaced one had expired.
   */
  | { kind: 'replacing'; note: ExistingVerifiedVcNote; expired: boolean }
  /** A VC exists, valid or expired, and the caller has not confirmed replacing it (BR-13). */
  | { kind: 'blocked'; result: ExistingVerifiedVcBlocked }
  /** A prior session reached `issued` but its VC could not be resolved (transient MBI error, subject mismatch, …) — never pay over that uncertainty. */
  | { kind: 'unresolved'; result: RequestVerificationFailure }

/**
 * The verdict for an existing VC: go ahead only when the owner confirmed THIS cert's exact id, otherwise stop and ask —
 * the same rule whether it is still valid or has already expired (PRD v1.3.2 BR-13). Shared by the cache-hit and
 * session-store-fallback paths below.
 */
function decideExistingVc(input: RequestAgentCertVerificationInput, note: ExistingVerifiedVcNote, expired: boolean): ExistingVcCheck {
  if (input.confirmReplaceExistingVc === note.vcId) return { kind: 'replacing', note, expired }
  return { kind: 'blocked', result: existingVcBlocked(note, expired) }
}

/** Builds the `blocked` verdict for an existing VC, still valid or already expired. */
function existingVcBlocked(note: ExistingVerifiedVcNote, expired: boolean): ExistingVerifiedVcBlocked {
  const state = expired
    ? `but it has expired` + (note.validUntil ? ` (valid until ${note.validUntil})` : '')
    : `and is still valid` + (note.validUntil ? ` until ${note.validUntil}` : '')
  return {
    existingVerifiedVc: { ...note, ...(expired ? { expired: true as const } : {}) },
    message:
      `A Verified Agent Cert already exists for this holder ${state} (credential id ${note.vcId}). Nothing was paid and ` +
      `no new verification session was started. A new one replaces it, so ask the user first, naming this credential. ` +
      `Call request_agent_cert_verification again with confirmReplaceExistingVc set to exactly "${note.vcId}" only if ` +
      `the user explicitly agrees to replace it.` +
      (note.pairError ? ` ${note.pairError}` : ''),
  }
}

/**
 * Before this holder pays for a brand-new Verified Agent Cert session, look up whether
 * one already exists for them.
 *
 * Checks two sources, because neither alone is trustworthy:
 * - The local `VcCacheStore` (same store `subscribe_and_issue` reads from `deps.cache`, under
 *   `deps.verifiedTemplateId` — the Verified Agent Cert's own templateId, distinct from the Basic
 *   one's). Holder-scoped and cheap (no network), but can go STALE: it only ever holds what a PRIOR
 *   `check_agent_cert_verification` call downloaded and cached, so it never learns about a session
 *   that has since reached `issued` without `check_` being called again — this also applies again
 *   after a confirmed replacement itself pays for a fresh session that `check_` never confirms.
 * - The session store's last confirmed status. If it reached `issued`, its `vcId` is resolved via
 *   `fetchAndCacheIssuedVc` — the SAME resolution `check_agent_cert_verification` itself uses —
 *   whenever it might be newer than (or absent from) the cache, i.e. whenever the cache is empty or
 *   holds a DIFFERENT `vcId`. This is what catches that gap: an `issued`
 *   session always wins over a stale or missing cache entry, and a successful resolution also
 *   updates the cache, so the next call is a fast cache hit.
 *
 * The session store is NOT holder-scoped (unlike the cache) and is never cleared once
 * a session reaches `issued` — so after switching holders/accounts it can hold a PREVIOUS holder's
 * issued session. An earlier fix (a subject mismatch inside `fetchAndCacheIssuedVc` means `none`, not
 * an unresolved refusal) only caught this AFTER a successful download — a session whose VC was never
 * downloaded at all still slipped through as an unresolved refusal. Fixed at the source
 * instead: every stored session now records the `holderDid` it was created under, and that is checked
 * BEFORE any network call — a mismatch, or an absent value (an older record from before this field
 * existed), is never resolved as "this holder's VC" at all, full stop. `fetchAndCacheIssuedVc`'s own
 * `foreignHolder` check remains as defense in depth for the rare case a same-`holderDid` record still
 * names a different subject.
 *
 * Reading the session store, or confirming its session's live status, is a
 * network/filesystem operation that can transiently fail. That must never crash a request a valid
 * cache hit could have answered on its own — but it also must NEVER be silently treated as "nothing
 * is stored" when the cache canNOT answer on its own (empty, or expired): swallowing every failure
 * unconditionally (an earlier fix's first cut) reopened the double-charge hazard this whole check exists to
 * close, since a single transient error then looked identical to "no session exists". So both lookups
 * are wrapped, but the catch only swallows the error when the cache already holds a genuinely valid,
 * unexpired entry (`cacheHasValidAnswer`) — otherwise it rethrows.
 *
 * A session still `pending` (or `gone`, or absent) is left alone — `decidePriorSession` already owns
 * those cases correctly, and duplicating them here would only risk disagreeing with it.
 *
 * - Nothing found for this holder, either way: proceed exactly as before.
 * - Found and expired: `isVcValid` fails closed on a malformed date, so this fires whenever the VC
 *   is genuinely no longer good. Treated exactly like a valid one below (PRD v1.3.2 BR-13): the owner
 *   is asked first, and the result says it has expired.
 * - Found, valid or expired: refuse to spend or start a new session unless `confirmReplaceExistingVc`
 *   echoes back this exact `vcId` — the same "must have been shown the id" pattern as
 *   `discardStuckReceiptAndPayFresh`, so a caller cannot decide on the holder's behalf to replace a
 *   still-good credential it was never shown.
 * - Found (for THIS holder) but could not be resolved for a reason that is not itself proof of "no
 *   VC" (transient MBI error, no match in the download, missing validUntil): refuse to pay, and name
 *   a working way out (`clear_stuck_payment_receipt` with `confirmDiscardLiveSession: true`)
 *   rather than a dead end — silently falling through to `pay_fresh` here is exactly the hazard
 *   this check exists to close. `cache`/`verifiedTemplateId` being unset entirely is NOT this case — see
 *   the guard clause below — because there is then no way to check anything at all, for any holder.
 */
async function checkExistingVerifiedVc(
  deps: Pick<
    VerifyAgentCertDeps,
    | 'cache'
    | 'verifiedTemplateId'
    | 'now'
    | 'sessionStore'
    | 'ssivc'
    | 'mbi'
    | 'messageSigner'
    | 'address'
    | 'holderDid'
    | 'quarantine'
    | 'passImagesDir'
  >,
  input: RequestAgentCertVerificationInput,
): Promise<ExistingVcCheck> {
  if (!deps.cache || !deps.verifiedTemplateId) return { kind: 'none' }

  const cached = await findHeldVerifiedVc(deps)
  // The ONLY safe fallback for a session-store/status-lookup failure is a
  // cache entry that is ALREADY valid and unexpired — that answer (block, or proceed on an exact
  // confirm) is correct regardless of what the session store might have said. An empty or EXPIRED
  // cache entry is not such an answer: silently treating a lookup failure as "nothing to see" there
  // would resurrect the exact double-charge hazard an earlier fix (swallowing every failure
  // unconditionally) reopened — a single transient error must not be indistinguishable from "no
  // session exists".
  const cacheHasValidAnswer = !!cached?.vcId && isVcValid(cached, deps.now())

  // A transient failure reading the session store, or confirming its
  // session's status, must never crash a request that a valid cache hit could have answered on its
  // own — fall back to the cache-only verdict below exactly as if nothing were stored. Anything else
  // propagates: the caller must not be told "pay, nothing exists" on a hazard we can't rule out.
  let stored: StoredSsivcSession | null = null
  try {
    stored = await deps.sessionStore.get()
  } catch (err) {
    if (!cacheHasValidAnswer) throw err
    stored = null
  }

  // The session store is NOT holder-scoped (unlike the cache) and is never
  // cleared once a session reaches `issued`, so it can hold a PREVIOUS holder's session after an
  // account switch — including one whose VC was never downloaded at all, which the earlier
  // `foreignHolder`-on-subject-mismatch defense could not catch (that requires a successful download
  // to even compare a subject). `holderDid` is recorded on the record at write time and checked here
  // FIRST, before any network call: only ever resolve a stored session as "this holder's" when it
  // says so explicitly. Absent (an older record written before this field existed) is treated the
  // same as a mismatch — unverifiable, not evidence either way — so it is never resolved either;
  // `subjectMatches`/`foreignHolder` inside `fetchAndCacheIssuedVc` remains as defense in depth for
  // the rare case a same-holderDid record still turns out to name a different subject.
  if (stored && stored.sessionId !== '' && stored.holderDid === deps.holderDid) {
    let status: Awaited<ReturnType<typeof getConfirmedStatus>> | undefined
    try {
      status = await getConfirmedStatus(deps, stored.sessionId)
    } catch (err) {
      if (!cacheHasValidAnswer) throw err
      status = undefined
    }
    if (status !== undefined && status !== 'gone' && status.status === 'issued' && status.vcId) {
      const vcId = status.vcId
      // Fast path: the cache already reflects THIS exact vcId, so trust it rather than re-download —
      // same behaviour as before whenever nothing has changed since the last check_ call.
      if (!cached || cached.vcId !== vcId) {
        const resolved = await fetchAndCacheIssuedVc(deps, vcId)
        if ('cacheError' in resolved) {
          if (resolved.expired) {
            return decideExistingVc(input, { vcId, ...(resolved.validUntil ? { validUntil: resolved.validUntil } : {}) }, true)
          }
          if (!resolved.foreignHolder) {
            return {
              kind: 'unresolved',
              result: {
                error:
                  `A Verified Agent Cert for this holder (credential id ${vcId}) has already been ` +
                  `issued but could not be confirmed as valid or expired (${resolved.cacheError}). ` +
                  `Nothing was paid. Call check_agent_cert_verification to retry resolving it. If it ` +
                  `keeps failing the same way, this is not a transient problem — but note this is NOT ` +
                  `the give-up-before-a-session-exists case clear_stuck_payment_receipt otherwise ` +
                  `handles: this session already reached "issued", so a credential most likely WAS ` +
                  `minted from it; only confirming that here failed. ` + unresolvedReceiptAdvice(stored),
              },
            }
          }
          // foreignHolder — this session belongs to a DIFFERENT holder. Fall through
          // to whatever the cache says for the CURRENT holder (may itself be `none`).
        } else {
          // On a replacement the owner has chosen to replace this cert, so a pair not saved for it needs no report.
          return decideExistingVc(input, { vcId, validUntil: resolved.validUntil, ...(resolved.pairError ? { pairError: resolved.pairError } : {}) }, false)
        }
      }
    }
  }

  if (cached && cached.vcId) {
    const note: ExistingVerifiedVcNote = { vcId: cached.vcId, ...(cached.validUntil ? { validUntil: cached.validUntil } : {}) }
    return decideExistingVc(input, note, !isVcValid(cached, deps.now()))
  }

  return { kind: 'none' }
}

/**
 * True for every branch of {@link RequestVerificationResult} EXCEPT a refusal (`error` present) —
 * i.e. a real session, or a payment that was sent and is still settling. `replacedExpiredVc` is
 * attached whenever `checkExistingVerifiedVc` found the holder's prior VC already expired, on any
 * non-refusal outcome of THIS call — a fresh session settled synchronously, a payment sent and still
 * queued (dropping the note on that half meant it never reached the holder
 * whenever sponsored settlement, the default, doesn't clear immediately), or — more subtly —
 * `decidePriorSession` simply returning an EARLIER call's still-`pending` session unchanged, with no
 * new payment on this call at all. The note is accurate in every case (the holder's old VC really is
 * expired and a replacement really is what's in flight/live), but do NOT read it as "this exact call
 * spent money" — it does not, on that last branch.
 */
function canCarryReplacedExpiredVc(
  result: RequestVerificationResult,
): result is (SsivcSessionCreated & { discardedPaymentReceipt?: string; paidThisCall: boolean; message: string }) | RequestVerificationPending {
  // Not a price stop: nothing has replaced anything yet (review R1, M1).
  return typeof result === 'object' && result !== null && !('error' in result) && !('needsConfirmation' in result)
}

async function requestAgentCertVerificationLocked(
  deps: VerifyAgentCertDeps,
  agentName: string,
  input: RequestAgentCertVerificationInput,
): Promise<RequestVerificationResult> {
  // Checked first, inside the lock and before either payment path below (a plain fresh
  // pay, or discard-then-pay-fresh) — a still-valid cached Verified Agent Cert VC must reach the
  // holder before anything is replaced, and an expired one's replacement must say so.
  const existingVc = await checkExistingVerifiedVc(deps, input)
  if (existingVc.kind === 'blocked' || existingVc.kind === 'unresolved') return existingVc.result

  // BR-07: the wallet, not the caller, says whether this is a replacement — only when the owner confirmed a held cert.
  const replacing = existingVc.kind === 'replacing'
  const result = await requestAgentCertVerificationLockedInner(deps, agentName, { ...input, replacing: replacing || undefined })
  if (existingVc.kind === 'replacing' && existingVc.expired && canCarryReplacedExpiredVc(result)) {
    return { ...result, replacedExpiredVc: existingVc.note }
  }
  return result
}

async function requestAgentCertVerificationLockedInner(
  deps: VerifyAgentCertDeps,
  agentName: string,
  input: RequestAgentCertVerificationInput,
): Promise<RequestVerificationResult> {
  // Runs before anything else, because its whole purpose is to make the prior-session check below
  // see an empty store and take the pay-fresh path instead of replaying the receipt forever.
  if (input.discardStuckReceiptAndPayFresh === undefined) {
    return payOrReplayLocked(deps, agentName, input)
  }
  // Paying again is a payment like any other, so it stops at the price first (review R1). Checked before anything is
  // discarded, so an unconfirmed call leaves the receipt where it was; the same refusals as the real discard apply.
  // a quote that is not valid for this request is caught here too, before the receipt is thrown away.
  const discardVerdict = confirmationVerdict(deps, agentName, input).verdict
  if (discardVerdict !== 'ok') {
    const check = await discardStuckReceiptBeforePaying(deps, input.discardStuckReceiptAndPayFresh, { checkOnly: true })
    if ('refusal' in check) return check.refusal
    return askToConfirmPayment(
      deps,
      agentName,
      input,
      `receipt ${input.discardStuckReceiptAndPayFresh} has NOT been discarded yet. ` +
        (discardVerdict === 'none' ? '' : quoteVerdictLead(discardVerdict)) +
        `Starting over forfeits it and `,
    )
  }
  const outcome = await discardStuckReceiptBeforePaying(deps, input.discardStuckReceiptAndPayFresh)
  if ('refusal' in outcome) return outcome.refusal

  // The discarded id exists nowhere else once the store is cleared, and support asks for it first —
  // so it rides back on every result after the discard, not only the success. Precisely:
  // as the `discardedPaymentReceipt` FIELD on every returned result, except when the
  // call also discarded a second, void receipt of its own — that result already uses the field for
  // the void id, so the confirmed id rides in the `error`/`message` TEXT instead. A throw is the one
  // exit that carries no result at all, so it is handled separately just below.
  let result: RequestVerificationResult
  try {
    result = await payOrReplayLocked(deps, agentName, input)
  } catch (err) {
    // payOrReplayLocked rethrows anything its catch ladder does not classify, and that throw escapes
    // past every return below — so without this the id the user just confirmed dies with the store
    // record and reaches nobody. Rethrown (not converted to { error }) so the caller's own
    // unhandled-error handling is unchanged; only the message grows.
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(
      `${detail} — DISCARDED RECEIPT ${outcome.discarded}: this call threw that payment receipt away ` +
        `before failing, it exists nowhere else now, so quote it to support.`,
      { cause: err },
    )
  }
  if ('discardedPaymentReceipt' in result && result.discardedPaymentReceipt !== outcome.discarded) {
    // Two receipts died on one call: the wallet's own void discard took the field, so the one the
    // caller confirmed must be named in the text or it exists nowhere (REQ-19e).
    const also = ` ALSO DISCARDED earlier on this same call: receipt ${outcome.discarded}, the one the user confirmed — quote it to support too.`
    if ('error' in result && typeof result.error === 'string') return { ...result, error: result.error + also }
    if ('message' in result && typeof result.message === 'string') return { ...result, message: result.message + also }
    // Unreachable today, and deliberately not papered over: the only shape that sets
    // discardedPaymentReceipt itself is the RECEIPT VOID branch, which always carries `error` too. If
    // a future shape sets the field with no text field at all, the confirmed id IS lost here — add a
    // text field to that shape rather than letting this line stay silent about it.
    return result
  }
  return { ...result, discardedPaymentReceipt: outcome.discarded }
}

async function payOrReplayLocked(
  deps: VerifyAgentCertDeps,
  agentName: string,
  input: RequestAgentCertVerificationInput,
): Promise<RequestVerificationResult> {
  const decision = await decidePriorSession(deps, agentName)
  if (decision.kind === 'still_pending')
    return {
      ...decision.result,
      paidThisCall: false,
      message: (decision.free ? NO_PAYMENT_SAME_LINK : NO_NEW_PAYMENT_SAME_LINK) + noAutoRecheckMessage(decision.result.expiresAt, deps.now()),
    }
  if (decision.kind === 'blocked') return { error: decision.message }
  // SSIVC may not be charging at all. Its quote says so without creating anything; only then is a session started with no
  // payment and no price to confirm.
  let answeredWith: SsivcChallenge | undefined
  if (decision.kind === 'pay_fresh') {
    const free = await startFreeSession(deps, agentName, input)
    if (free && 'done' in free) return free.done
    answeredWith = free?.challenge
  }
  // a call that would pay stops at the price unless the user has said yes. Not a replay (it pays nothing), and
  // not discardStuckReceiptAndPayFresh: its exact receipt id is the user's agreement to pay again, and by now it has
  // already discarded that receipt, so stopping here would strand them.
  const { verdict, confirmed } = confirmationVerdict(deps, agentName, input)
  if (decision.kind === 'pay_fresh' && verdict !== 'ok') {
    // only a quote this wallet gave, for this request, unexpired, unused and unchanged.
    return askToConfirmPayment(deps, agentName, input, verdict === 'none' ? '' : quoteVerdictLead(verdict), answeredWith)
  }

  /**
   * The optional fields this request should carry: what was already paid for, with an explicit
   * caller value taking precedence.
   *
   * Earlier work stopped check_ from dropping these, but request_'s own replay path rebuilt the body from
   * `input` alone — so a bare retry (plausible, since check_ is now the advertised resume path)
   * replayed an incomplete body AND overwrote the record with the empty set, permanently deleting
   * what the user paid for. Silence must never delete; only an explicit new value may override.
   */
  const effectiveOptionalFields: OptionalRequestFields = {
    ...(decision.kind === 'replay_receipt' ? optionalRequestFields(decision.stored) : {}),
    ...optionalRequestFields(input),
  }

  // Rebuilt (and re-signed) on EVERY attempt, never reused — SSIVC rejects a `timestamp` older than
  // 5 minutes (error `55`, REQ-28b), and a sponsored settlement retry loop can easily outlive that
  // window. This is why a thunk is threaded through payAndCreateSession/resolveSettlement instead
  // of a single pre-built body.
  const buildBody = (): Promise<SsivcSessionRequestBody> =>
    buildSessionBody(deps, agentName, { ...input, ...effectiveOptionalFields })

  // REQ-35: the receipt is the only handle on a real, already-paid settlement. Persisted the moment
  // ANY queued outcome is first observed (see resolveSettlement) — not only at give-up — so a
  // transient error mid-loop (a 5xx, a network blip) or the process crashing never loses a receipt
  // that was never written anywhere else. No session/verificationUrl exist yet at that point
  // (settlement never reached a terminal state), so those fields are left blank; resuming
  // automatically from this exact state is tracked as an open decision (D-P9).
  //
  // BEST-EFFORT, deliberately: this write is a real filesystem operation (mkdir/writeFile/rename,
  // see ssivc-session-store.ts) that can transiently reject — ENOSPC, EPERM, an antivirus/file-lock
  // on the rename, all real hazards on Windows. `resolveSettlement` awaits this unguarded at both
  // its call sites, and by the time it runs `deps.pay` has already spent money. A rejection here must
  // NEVER abort the retry loop or surface as an opaque error in place of a graceful
  // SettlementStillQueuedError — completing the settlement the user already paid for matters more
  // than this attempt's durability write landing; the give-up write below remains the backstop that
  // (normally) persists the same receipt anyway.
  const persistQueuedReceipt = async (receipt: string): Promise<void> => {
    try {
      await deps.sessionStore.set({
        sessionId: '',
        agentName,
        createdAt: deps.now().toISOString(),
        verificationUrl: '',
        paymentReceipt: receipt,
        holderDid: deps.holderDid,
        // check_agent_cert_verification replays this receipt with no user input to work
        // from. Without these the replayed body silently drops whatever the user supplied here.
        // The EFFECTIVE set, so a bare retry re-persists what was paid for instead of
        // erasing it.
        ...effectiveOptionalFields,
      })
    } catch {
      // Swallowed intentionally — see the comment above. Nothing to log to today (no logging
      // convention exists elsewhere in this file); the give-up write is the backstop.
    }
  }

  // MCP schema enum validation is advisory in many hosts — a caller can send any string here, not
  // just the two documented literals. Anything else must be treated as absent so it falls through
  // to deps.gasPreference (which itself falls back to 'sponsored' for any unrecognised value — see
  // config.ts / README), never silently coerced into self-pay by orderAccepts's `!== 'sponsored'`
  // check.
  const requestedGasPayer = input.gasPayer === 'self' || input.gasPayer === 'sponsored' ? input.gasPayer : undefined

  // Only the replay path (decision.kind === 'replay_receipt') makes no payment of its own —
  // it just resumes a receipt already paid for on a PRIOR call. Every other path runs
  // payAndCreateSession, which calls deps.pay before SSIVC is ever asked to settle, so a
  // SettlementReceiptVoidError surfacing from THIS branch means money may have moved on THIS exact
  // call, not a prior one. The void message below must not claim otherwise.
  const paidThisCall = decision.kind !== 'replay_receipt'

  let paid: { session: SsivcSessionCreated; paymentReceipt: string }
  try {
    if (decision.kind === 'replay_receipt') {
      let initialOutcome: SsivcSessionOutcome
      try {
        initialOutcome = await deps.ssivc.createSessionWithReceipt(await buildBody(), decision.receipt)
      } catch (err) {
        // Same indeterminate-outcome treatment as the in-loop retry in resolveSettlement (see
        // SettlementOutcomeUnknownError's docstring) — this is the OTHER call site that replays a
        // receipt via createSessionWithReceipt, so it needs the identical guard.
        if (isReceiptVoid(err)) throw new SettlementReceiptVoidError(err.message, decision.receipt)
        throw new SettlementOutcomeUnknownError(
          `the settlement outcome for payment receipt ${decision.receipt} could not be determined — ` +
            unresolvedCause(err),
          decision.receipt,
          err,
        )
      }
      paid = await resolveSettlement(deps, buildBody, initialOutcome, persistQueuedReceipt)
    } else {
      paid = await payAndCreateSession(
        { ...deps, gasPreference: requestedGasPayer ?? deps.gasPreference },
        buildBody,
        persistQueuedReceipt,
        // Set on this path: the gate above returned for an unconfirmed fresh payment.
        confirmed as ConfirmedQuote,
        deps.quoteBook ?? defaultQuoteBook,
      )
    }
  } catch (rawErr) {
    // PrepareStageError is purely an internal classification boundary for payAndCreateSession's
    // fallback decision (see its docstring) — invisible outside it. Unwrap before the existing
    // instanceof ladder so no error mapping/messages change for callers.
    const err = rawErr instanceof PrepareStageError ? rawErr.cause : rawErr
    if (err instanceof PaymentReadinessError) return { error: `insufficient funds: ${err.message}`, insufficientFunds: err.shortfall }
    if (err instanceof PaymentCapError) return { error: err.message, ...(err.detail ? { paymentCap: err.detail } : {}) }
    // The refusal arrives at the signature, before the X-PAYMENT header exists, so no payment was presented to SSIVC
    // and no session was created — only the free session challenge had been asked for. Never retried on the other gas
    // option: that fallback is for the facilitator's own definitive refusals, and this is neither.
    const policyRefusal = toPaymentPolicyError(err)
    if (policyRefusal) {
      return {
        error: describePolicyRefusal(policyRefusal, 'Nothing was paid and no verification session was created.'),
        ...policyRefusalFlags(policyRefusal),
      }
    }
    if (err instanceof NoPaymentOptionsError) return { error: err.message }
    if (err instanceof PriceChangedError) {
      return needsConfirmationResult(
        deps,
        err.quote,
        `the payment request is not what the user agreed to (${err.difference}), so nothing was paid. The new price: `,
        verificationBinding(agentName, input),
        // payOrReplayLocked runs with this set only after the receipt has been discarded (requestAgentCertVerificationLockedInner).
        input.discardStuckReceiptAndPayFresh !== undefined,
      )
    }
    if (err instanceof FacilitatorInsufficientFundsError) return { error: err.message }
    if (err instanceof SettlementStillQueuedError) {
      // Redundant refresh: the receipt was already persisted by persistQueuedReceipt the moment it
      // first appeared as queued (see above). Kept as a belt-and-braces final write in case the very
      // last observed receipt differs from what's already stored (it never should, but this is
      // free and keeps the store's invariant — "reflects the latest known live receipt" — obviously
      // true by inspection here rather than by relying on resolveSettlement's bookkeeping alone).
      //
      // GUARDED, unlike persistQueuedReceipt's own try/catch might suggest is redundant: if the
      // store is failing for a systemic reason (ENOSPC, EPERM, an antivirus file-lock on Windows),
      // persistQueuedReceipt already swallowed that SAME failure silently earlier in this loop — so
      // the receipt was never actually saved anywhere, even though nothing threw at that point. If
      // this write also throws and we let it propagate, it would replace the graceful "run again to
      // resume" message with a raw filesystem exception that never mentions a payment happened —
      // the caller would have no record and no receipt, and their next call would see an empty store
      // and double-pay. Fall back to the same graceful message with the receipt appended instead.
      try {
        await deps.sessionStore.set({
          sessionId: '',
          agentName,
          createdAt: deps.now().toISOString(),
          verificationUrl: '',
          paymentReceipt: err.paymentReceipt,
          holderDid: deps.holderDid,
          ...effectiveOptionalFields,
        })
      } catch {
        // Built independently of err.message, NOT by appending to it. err.message is the
        // happy-path text — "the receipt has been saved … call check_agent_cert_verification" —
        // and on this branch both halves are false: the write just failed, so check_ would find
        // nothing and report no_session. This string is the only place the receipt now exists, which
        // makes it the worst possible place for a contradiction.
        return {
          paymentReceipt: err.paymentReceipt,
          error:
            `PAYMENT SENT — the sponsored settlement is still processing, but the receipt could NOT ` +
            `be saved on this machine. Keep this value safe, it is the only record of the payment: ` +
            `${err.paymentReceipt}. Do not pay again. Checking the status will not find it — quote ` +
            `this receipt id to support to resume manually.`,
        }
      }
      return { settlementPending: true, paymentReceipt: err.paymentReceipt, paidThisCall, message: err.message }
    }
    // REQ-37/AC-17 (SPEC.md §5.1/§11): a 409 means our fresh X-Payment blob was already settled —
    // most likely a prior attempt's settlement succeeded but its response was lost before we could
    // persist the receipt (§9's documented "lost 2xx" gap). SSIVC doesn't tell us the receipt on a
    // 409 (open decision D11), so we can't auto-recover it here — but we MUST NOT let this surface
    // as an unhandled/opaque error either. Report it distinctly so the caller knows retrying blindly
    // won't help and a human may need to check whether the payment actually went through.
    //
    // This message used to be just the raw SSIVC text, with none of the do-not-retry
    // language the other three money-at-risk branches (receipt-save failure, RECEIPT VOID, OUTCOME
    // UNKNOWN) all carry — leaving the tool description's "exactly as `message` itself will say"
    // false for this one branch. There is no receipt to quote here (SSIVC never returns one on a
    // 409), so the message names agentName instead — the one thing support can actually search on.
    if (isAgentNameInUse(err)) {
      // `paidThisCall` is true on every route that reaches here today (phase 1 cannot return a 409, so
      // this is always post-payment), but it is passed rather than assumed.
      return { error: agentNameInUseMessage(err, agentName, paidThisCall) }
    }
    if (err instanceof SsivcError && err.kind === 'blob_already_settled') {
      return {
        error:
          `PAYMENT ALREADY SETTLED FOR THIS ATTEMPT — do not retry, do not assume it failed. SSIVC ` +
          `says this exact payment attempt was already settled once before (${err.message}), most ` +
          `likely because a prior call's success response was lost before we could save its receipt. ` +
          `The fee was most likely already taken for agentName "${agentName}". Calling this tool ` +
          `again pays the fee AGAIN, so do NOT retry without the user's explicit agreement — a human ` +
          `may need to check on the SSIVC side whether this agentName already has a session before ` +
          `anyone pays again.`,
      }
    }
    // Indeterminate settlement outcome from a receipt-retry/replay call (see
    // SettlementOutcomeUnknownError's docstring). We deliberately do NOT touch the session store
    // here: the existing sessionId: ''/receipt record (persisted by persistQueuedReceipt the moment
    // settlement was first observed as queued) is left exactly as-is. Clearing or overwriting it
    // would let a future call treat this as "safe to pay fresh" — that is precisely the guess this
    // fix must not make, since we cannot confirm whether the settlement genuinely failed or is still
    // in flight. Report it plainly instead of letting it surface as an opaque unhandled throw, and
    // point at manual/operator investigation rather than "try again" — unlike
    // SettlementStillQueuedError, this state is not known-recoverable.
    // SSIVC has ruled on this receipt — it is void. Terminal regardless of age, because
    // this is not a matter of waiting longer.
    if (err instanceof SettlementReceiptVoidError) {
      // Discarded, not re-paid. The server has ruled this receipt unusable, so keeping it would only
      // make every later call replay it and be refused again.
      await discardVoidReceipt(deps)
      return {
        paymentReceipt: err.paymentReceipt,
        discardedPaymentReceipt: err.paymentReceipt,
        error:
          `RECEIPT VOID — this payment can no longer be used, and no credential was issued. The ` +
          `payment service has ruled on it: ${err.message}. ` +
          // On the fresh-pay route, deps.pay already ran earlier in THIS call, before the
          // settlement was later ruled void on a poll — that is a real payment on this call, not a
          // prior one, and must not be denied. Only the replay route truly paid nothing this call.
          (paidThisCall
            ? `THIS CALL MAY ITSELF HAVE SENT A PAYMENT before the settlement was ruled void. `
            : `NOTHING WAS PAID on this call. `) +
          `The dead receipt has been discarded, so nothing is blocking a fresh purchase. Whether the ` +
          `fee was actually taken is NOT settled by this — a settlement can expire after the money ` +
          `has already moved — so do not tell the user they were not charged; give them receipt ` +
          `${err.paymentReceipt} to quote to support. If they want the credential, call ` +
          `request_agent_cert_verification again and it will pay normally — that is THE FEE AGAIN, ` +
          `so ask them first rather than calling it on their behalf.`,
      }
    }
    if (err instanceof SettlementOutcomeUnknownError) {
      // Verdict FIRST, detail after. The previous wording was accurate but opened with two
      // clauses of explanation, and in the QA run the agent kept the gist and dropped the negation —
      // reporting "the payment failed" to a user whose payment had NOT been confirmed as failed.
      // A summariser keeps the opening; so the opening has to carry the whole meaning.
      //
      // The SAME age split as check_, because this is the tool a stranded user reaches
      // for. A stuck receipt makes this call replay rather than pay, so it can never issue a
      // credential while the record stands — which is correct (it protects them from paying twice)
      // but used to dead-end at "an operator must investigate", naming no operator and no way out.
      // Past the threshold it now names the escape the wallet actually has, and its price.
      const age = settlementAge(
        decision.kind === 'replay_receipt' ? decision.stored : null,
        deps.now(),
        deps.settlementStuckAfterMs ?? DEFAULT_SETTLEMENT_STUCK_AFTER_MS,
      )
      // Age first splits "still in flight" from "never coming back" — but only for an outcome
      // nobody knows. A refusal is a verdict about the request, and age says nothing about a
      // verdict, so it is answered before the age split rather than inside one half of it.
      // Left age-gated, a long-running outage of exactly the kind this branch exists for would,
      // past the threshold, tell the user "do not retry" and "the fee was most likely already
      // taken" about a receipt SPEC.md REQ-19f says is still recoverable — and point them at
      // clear_stuck_payment_receipt and a second fee.
      // Checked ahead of the generic rejection too: payment_invalid needs its own
      // wording, not the generic one ("that refusal is about the request, not about the
      // settlement" is backwards for a verdict specifically about the payment) and not the
      // young-receipt wording below either (which claims "Nothing is lost" — an unsupported
      // positive claim on the strength of SSIVC's explicit negative one).
      if (isAgentNameInUse(err.cause)) {
        return {
          paymentReceipt: err.paymentReceipt,
          settlementPending: true,
          issuerRejected: true,
          paidThisCall,
          message: agentNameInUseMessage(err.cause, agentName, paidThisCall, err.paymentReceipt),
        }
      }
      if (isPaymentInvalidRejection(err.cause)) {
        return {
          paymentReceipt: err.paymentReceipt,
          settlementPending: true,
          paymentInvalid: true,
          paidThisCall,
          // paidThisCall, because on the fresh-pay route deps.pay already ran on THIS call
          // before SSIVC ruled on the receipt. The builder's default wording denies that.
          message: paymentInvalidMessage(err.cause, err.paymentReceipt, age.humanAge, paidThisCall),
        }
      }
      if (isIssuerRejection(err.cause)) {
        return {
          paymentReceipt: err.paymentReceipt,
          settlementPending: true,
          issuerRejected: true,
          paidThisCall,
          // See the paymentInvalidMessage call just above.
          message: issuerRejectionMessage(err.cause, err.paymentReceipt, age.humanAge, paidThisCall),
        }
      }
      if (!age.stuck) {
        return {
          paymentReceipt: err.paymentReceipt,
          settlementPending: true,
          paidThisCall,
          // The paidThisCall half does not open with "Nothing is lost". A fee was spent on
          // this very call with an outcome nobody knows yet, so "nothing is lost" sitting against that
          // admission reads as reassurance the wallet cannot give. The replay half keeps it: there
          // nothing WAS spent on this call, which is what makes the phrase true.
          message: paidThisCall
            ? `PAYMENT SENT — the settlement has not been confirmed yet, ${age.humanAge} in. This call ` +
              `itself sent the payment; whether it settled is not yet known. Receipt ` +
              `${err.paymentReceipt} is saved. Do NOT pay again. Ask the user to message you back in ` +
              `a few minutes, then call check_agent_cert_verification to follow it through (you ` +
              `cannot act again on your own between messages).` +
              ssivcAnswerNote(err.cause) +
              TELL_USER_UNCONFIRMED
            : `PAYMENT SENT — the settlement has not been confirmed yet, ${age.humanAge} in. The outcome is ` +
              `not known yet, so do not tell the user the payment succeeded or that it failed. Receipt ` +
              `${err.paymentReceipt} is saved and no new payment was attempted. Do NOT pay again. Ask ` +
              `the user to message you back in a few minutes, then call check_agent_cert_verification ` +
              `to follow it through (you cannot act again on your own between messages).` +
              ssivcAnswerNote(err.cause) +
              TELL_USER_UNCONFIRMED,
        }
      }
      return {
        paymentReceipt: err.paymentReceipt,
        error:
          `OUTCOME UNKNOWN — do not retry, do not assume failure. The sponsored settlement for payment ` +
          `receipt ${err.paymentReceipt} could not be determined either way (${err.message}), and has ` +
          `been unresolved for ${age.humanAge} — past the point where it resolves on its own. The fee ` +
          `was most likely already taken and no credential was issued. ` +
          // The clause that follows used to start "the receipt is kept" for both halves,
          // which left the paidThisCall half with a lowercase sentence start after a full stop. Each
          // half now carries its own capitalisation.
          (paidThisCall
            ? `THIS CALL ITSELF SENT THE PAYMENT, so a fee has been spent on this attempt. The receipt is kept, `
            : `This call did NOT pay again: the receipt is kept, `) +
          `and while it is kept this tool can only ever replay it, never buy a ` +
          `new credential. To start over, the user must first discard it with ` +
          `clear_stuck_payment_receipt — which forfeits that payment — and the next request then pays ` +
          `a SECOND fee. Both steps at once: call request_agent_cert_verification with ` +
          `discardStuckReceiptAndPayFresh set to exactly ${err.paymentReceipt}. Either way, show the ` +
          `user that cost and get their agreement first. Quote receipt ${err.paymentReceipt} to support.`,
      }
    }
    throw err
  }

  if (paid.paymentReceipt === '') return recordFreeSession(deps, agentName, effectiveOptionalFields, paid.session)

  await deps.sessionStore.set({
    sessionId: paid.session.sessionId,
    agentName,
    createdAt: deps.now().toISOString(),
    verificationUrl: paid.session.verificationUrl,
    paymentReceipt: paid.paymentReceipt,
    holderDid: deps.holderDid,
    // Benign today — a record with a real sessionId never replays — but the same latent gap as the
    // queued writes, so it carries the fields for consistency.
    ...effectiveOptionalFields,
  })

  return {
    ...paid.session,
    paidThisCall,
    message: (paidThisCall ? '' : NO_NEW_PAYMENT_REPLAYED) + noAutoRecheckMessage(paid.session.expiresAt, deps.now()),
  }
}

/**
 * Drives a stored give-up record (`sessionId: ''`) forward by replaying its settlement receipt
 *.
 *
 * This is the whole point of the ticket: before it, check_ only READ state, so a give-up record was
 * a dead end — "wait a few minutes and check back" progressed nothing, and the only tool that could
 * resume was the one that spends. This never pays: it replays a receipt for a payment already made
 * (`deps` deliberately excludes `pay`, so that is true by construction, not by discipline).
 *
 * The request body is rebuilt from the STORE, not from caller input — check_ takes none. That is why
 * {@link StoredSsivcSession} carries the optional request fields: a body missing them would issue
 * the credential without what the user paid for.
 *
 * Every failure mode leaves the stored receipt exactly as it is. It is the only handle on real money.
 */
async function advanceQueuedSettlement(
  deps: Pick<
    VerifyAgentCertDeps,
    'ssivc' | 'sessionStore' | 'signHexBlob' | 'publicKeyHex' | 'address' | 'holderDid' | 'now' | 'sleep' | 'maxSettlementAttempts' | 'settlementWaitBudgetMs' | 'settlementStuckAfterMs'
  >,
  stored: StoredSsivcSession,
): Promise<CheckVerificationResult> {
  const buildBody = (): Promise<SsivcSessionRequestBody> =>
    buildSessionBody(deps, stored.agentName, {
      agentName: stored.agentName,
      ...optionalRequestFields(stored),
    })

  let initialOutcome: SsivcSessionOutcome
  try {
    initialOutcome = await deps.ssivc.createSessionWithReceipt(await buildBody(), stored.paymentReceipt)
  } catch (err) {
    if (isReceiptVoid(err)) {
      await discardVoidReceipt(deps)
      return voidReceiptOutcome(stored.paymentReceipt, err.message)
    }
    return unknownSettlementOutcome(stored.paymentReceipt, err, undefined, settlementAge(stored, deps.now(), deps.settlementStuckAfterMs ?? DEFAULT_SETTLEMENT_STUCK_AFTER_MS), undefined, stored.agentName)
  }

  let settled: { session: SsivcSessionCreated; paymentReceipt: string }
  try {
    // A REAL persister, not a no-op. The previous no-op leaned on "resolveSettlement only
    // ever reports the same receipt back for a replay" — an assumption about SSIVC that was never
    // confirmed, sitting right beside the receipt-changed branch that the sibling request_ path wires
    // a real writer into precisely because it can happen (REQ-35). If SSIVC ever does hand back a
    // fresh receipt, the no-op meant check_ reported it in chat while the store kept the dead one,
    // and every later call replayed a corpse forever — the exact loss REQ-35 exists to prevent.
    //
    // Best-effort, same as persistQueuedReceipt: a store failure must never abort a settlement the
    // user has already paid for.
    const persistReplayedReceipt = async (receipt: string): Promise<void> => {
      try {
        // holderDid is refreshed to the CURRENT deps.holderDid, not
        // inherited from `...stored` — this replay is being confirmed under the current holder's
        // identity (buildBody signs with deps.holderDid/signHexBlob), so an unrefreshed tag from a
        // holder switch mid-settlement would wrongly mark the CURRENT holder's own just-confirmed
        // session as foreign, letting them pay again over it.
        await deps.sessionStore.set({ ...stored, paymentReceipt: receipt, holderDid: deps.holderDid })
      } catch {
        // Swallowed deliberately — see above.
      }
    }
    settled = await resolveSettlement(deps, buildBody, initialOutcome, persistReplayedReceipt)
  } catch (err) {
    if (err instanceof SettlementStillQueuedError) {
      return { status: 'settlement_pending', message: err.message, paymentReceipt: err.paymentReceipt }
    }
    if (err instanceof SettlementReceiptVoidError) {
      await discardVoidReceipt(deps)
      return voidReceiptOutcome(err.paymentReceipt, err.message)
    }
    if (err instanceof SettlementOutcomeUnknownError) {
      return unknownSettlementOutcome(err.paymentReceipt, undefined, err.message, settlementAge(stored, deps.now(), deps.settlementStuckAfterMs ?? DEFAULT_SETTLEMENT_STUCK_AFTER_MS), err.cause, stored.agentName)
    }
    throw err
  }

  // Settled at last: upgrade the give-up record into a real session so the NEXT call is an ordinary
  // status check rather than another replay. Best-effort for the same reason persistQueuedReceipt is
  // — a store failure must not discard a session the user has already paid for and can act on now.
  try {
    await deps.sessionStore.set({
      ...stored,
      sessionId: settled.session.sessionId,
      verificationUrl: settled.session.verificationUrl,
      paymentReceipt: settled.paymentReceipt,
      holderDid: deps.holderDid, // Refreshed, not inherited — see persistReplayedReceipt above.
    })
  } catch {
    // Swallowed: the verificationUrl below is still valid and is what the user needs right now.
  }

  return {
    sessionId: settled.session.sessionId,
    status: 'pending',
    expiresAt: settled.session.expiresAt,
    verificationUrl: settled.session.verificationUrl,
    message: noAutoRecheckMessage(settled.session.expiresAt, deps.now()),
  }
}

/** The one phrasing for "this wallet has no stored session at all". */
function noStoredSession(): CheckVerificationResult {
  return {
    status: 'no_session',
    message: 'No verification session found for this wallet — call request_agent_cert_verification first.',
  }
}

/**
 * The one phrasing for "SSIVC has ruled: this receipt is finished" — see {@link SettlementReceiptVoidError}.
 *
 * Deliberately NOT age-aware, unlike {@link unknownSettlementOutcome}: age exists to guess whether
 * something unresolved will resolve, and here nothing is unresolved. Deliberately not a
 * `settlement_pending` status either — that would send an agent back to keep checking a dead receipt.
 */
function voidReceiptOutcome(paymentReceipt: string, detail: string): CheckVerificationResult {
  return {
    status: 'receipt_void',
    paymentReceipt,
    discardedPaymentReceipt: paymentReceipt,
    message:
      `RECEIPT VOID — this payment can no longer be used and no credential was issued. The payment ` +
      `service has ruled on it: ${detail}. Checking again will not change this. The dead receipt has ` +
      `been discarded, so nothing is blocking a fresh purchase. Whether the fee was actually taken is ` +
      `NOT settled by this — a settlement can expire after the money has moved — so do not tell the ` +
      `user they were not charged; give them receipt ${paymentReceipt} to quote to support. If they ` +
      `want the credential, call request_agent_cert_verification again and it will pay normally — ` +
      `that is THE FEE AGAIN, so ask them first rather than calling it on their behalf.`,
  }
}

/**
 * The one phrasing for "we do not know whether this settled" — see {@link SettlementOutcomeUnknownError}.
 *
 * This splits it in two by the receipt's age, because one status code covers two situations that
 * need opposite advice. The old single message told someone whose payment was ninety seconds old
 * that an operator had to investigate, and told someone whose payment died three weeks ago to keep
 * waiting. Both were wrong in the same words.
 */
function unknownSettlementOutcome(
  paymentReceipt: string,
  err?: unknown,
  message?: string,
  age?: { stuck: boolean; humanAge: string },
  cause?: unknown,
  agentName?: string,
): CheckVerificationResult {
  const detail = message ?? unresolvedCause(err)
  // A taken agentName is a verdict about the NAME, so it is answered before the age split
  // and before the rejection wording (whose "a refusal can clear once the service recovers" is
  // wrong for a name that will never become free). `issuerRejected` because the service was
  // reached and refused the request; the message says what to do instead.
  const nameInUse = [cause, err].find(isAgentNameInUse)
  if (nameInUse) {
    return {
      status: 'settlement_pending',
      paymentReceipt,
      issuerRejected: true,
      ...(age?.stuck ? { stuckFor: age.humanAge } : {}),
      // `false`: this helper only serves check_, whose deps have no `pay`.
      message: agentNameInUseMessage(nameInUse, agentName ?? 'the requested name', false, paymentReceipt),
    }
  }
  const rejection = [cause, err].find(isIssuerRejection)
  const paymentInvalid = [cause, err].find(isPaymentInvalidRejection)

  // Same age-independence as the rejection check below, and checked first: payment_invalid
  // must not fall into either the generic rejection wording ("that refusal is about the request,
  // not about the settlement" — backwards for a verdict specifically about the payment) or the
  // young-receipt wording just past it ("nothing has gone wrong and no funds are lost" — an
  // unsupported positive claim on the strength of SSIVC's explicit negative one).
  if (paymentInvalid) {
    return {
      status: 'settlement_pending',
      paymentReceipt,
      paymentInvalid: true,
      ...(age?.stuck ? { stuckFor: age.humanAge } : {}),
      // `false`: this helper only ever serves check_, which has no `pay` in its deps at all, so
      // "no new payment was made" is true here by construction.
      message: paymentInvalidMessage(paymentInvalid, paymentReceipt, age?.humanAge ?? 'some time', false),
    }
  }

  // Answered BEFORE the age split, not inside its young half. A 4xx is a verdict, not
  // silence; the age of the receipt tells you nothing about whether the service refused it. Gating
  // this on youth meant a long outage of exactly the kind this branch exists for flipped, at 24h,
  // into "do not retry" and "the fee was most likely already taken" — about a receipt SPEC.md
  // REQ-19f says is still recoverable, and with clear_stuck_payment_receipt (a second fee) offered
  // as the way out. The outage that prompted this fix ran 19 hours; five more and the wallet would
  // have advised paying twice.
  if (rejection) {
    return {
      status: 'settlement_pending',
      paymentReceipt,
      issuerRejected: true,
      ...(age?.stuck ? { stuckFor: age.humanAge } : {}),
      // `false` for the same reason as the paymentInvalid branch above.
      message: issuerRejectionMessage(rejection, paymentReceipt, age?.humanAge ?? 'some time', false),
    }
  }

  // Still young: the settlement may genuinely be in flight, so the honest advice is to wait. The
  // receipt is kept either way; only the wording differs.
  if (age && !age.stuck) {
    return {
      status: 'settlement_pending',
      paymentReceipt,
      message:
        `PAYMENT SENT — the settlement has not been confirmed yet, ${age.humanAge} in. The outcome is ` +
        `not known yet, so do not tell the user the payment succeeded or that it failed. Receipt ` +
        `${paymentReceipt} is saved. Do NOT pay again. Ask the user to message you back in a few ` +
        `minutes, then call check_agent_cert_verification to follow it through (you cannot act ` +
        `again on your own between messages).` +
        ssivcAnswerNote(cause ?? err) +
        TELL_USER_UNCONFIRMED,
    }
  }

  return {
    status: 'settlement_pending',
    paymentReceipt,
    // The machine-readable half of the OUTCOME UNKNOWN verdict. Without it the status alone
    // reads as "queued, check back later", which is the one piece of advice this branch must not give.
    outcomeUnknown: true,
    ...(age ? { stuckFor: age.humanAge } : {}),
    message:
      `OUTCOME UNKNOWN — do not retry, do not assume failure. The settlement outcome for payment ` +
      `receipt ${paymentReceipt} could not be determined: ${detail}. ` +
      (age
        ? `It has been unresolved for ${age.humanAge}, which is past the point where it resolves on ` +
          `its own. The fee was most likely already taken and no credential was issued — say so ` +
          `plainly rather than implying the payment may still land. `
        : '') +
      `The receipt has been kept. Quote this receipt id to support. ` +
      (age
        ? `To start over, clear_stuck_payment_receipt discards it — and the next request pays a SECOND fee.`
        : ''),
  }
}

export interface ClearStuckPaymentReceiptInput {
  /**
   * The receipt id to discard, echoed back exactly as a prior unconfirmed call reported it.
   * Omit to be shown the id and the warning first.
   */
  confirmReceiptId?: string
  /**
   * Second, separate confirmation, required only when the record has become a LIVE session since
   * the receipt id was issued.
   *
   * The receipt id alone is not a sufficient token here: `advanceQueuedSettlement` upgrades a stuck
   * record into a real session while leaving `paymentReceipt` unchanged, so an id handed out in
   * step 1 stays valid across the very `check_agent_cert_verification` call this tool tells the
   * agent to make first. Without this flag, that sequence would silently destroy a paid, open
   * session and its one-shot verification_url.
   */
  confirmDiscardLiveSession?: boolean
}

export interface ClearStuckPaymentReceiptResult {
  cleared: boolean
  /** The receipt at stake — present whenever one is stored, cleared or not. Support asks for this first. */
  paymentReceipt?: string
  /** True when a receipt is stored and the caller has not yet confirmed which one to discard. */
  requiresConfirmation?: boolean
  /** The live session id, when the record holds one — reported so a live session is never discarded blind. */
  sessionId?: string
  /**
   * The live session's verification link, echoed back when the tool refuses to discard it.
   * The store is the only place this survives — SSIVC issues it once, at creation — so handing it
   * back is the difference between "nothing was lost" and losing a paid-for link.
   */
  verificationUrl?: string
  message?: string
  error?: string
}

/**
 * Discard a stuck payment record.
 *
 * When a settlement outcome is genuinely unknown the wallet keeps the receipt and refuses to pay
 * again — correct, since guessing risks charging the user twice. But that left no way out: the only
 * remedy was deleting `<stateDir>/ssivc-session.json` on the gateway by hand, which a hosted Avatar
 * subscriber has no access to do. Same structural gap as the spending cap.
 *
 * Two-step by construction, not by convention. A call without `confirmReceiptId` clears nothing and
 * reports the id; clearing requires echoing that exact id back. An agent therefore cannot discard a
 * receipt it was never shown, so "never automatic, and the receipt id must be shown before it is
 * discarded" holds structurally rather than by asking the model to behave.
 *
 * Confirmed-failure handling does not remove the need for this: timeouts and lost
 * responses will always leave some outcomes genuinely unknown.
 */
export async function clearStuckPaymentReceipt(
  deps: Pick<VerifyAgentCertDeps, 'sessionStore' | 'now' | 'settlementStuckAfterMs'>,
  input: ClearStuckPaymentReceiptInput,
): Promise<ClearStuckPaymentReceiptResult> {
  // Same single-slot store request_ and check_ mutate, so the same lock. Without it, this
  // can delete a receipt in the middle of another call's replay — destroying the only handle on a
  // payment that was, at that moment, being successfully settled.
  return withRequestLock(() => clearStuckPaymentReceiptLocked(deps, input))
}

async function clearStuckPaymentReceiptLocked(
  deps: Pick<VerifyAgentCertDeps, 'sessionStore' | 'now' | 'settlementStuckAfterMs'>,
  input: ClearStuckPaymentReceiptInput,
): Promise<ClearStuckPaymentReceiptResult> {
  const stored = await deps.sessionStore.get()
  if (!stored) {
    return { cleared: false, message: 'Nothing to clear — this wallet has no stored verification session or payment receipt.' }
  }

  if (stored.paymentReceipt === '') {
    return {
      cleared: false,
      message:
        'Nothing to clear: the saved verification session was started without a payment, so there is no payment receipt. ' +
        'To start over, call request_agent_cert_verification again: the same name gives the same link while it is open, and another name starts a new session.',
    }
  }

  // A record with a real sessionId is not a stuck receipt: the user may still have a working
  // verification link. Discarding it is allowed (they may genuinely want to start over) but must not
  // be described in the same terms as clearing a dead end.
  const isLiveSession = stored.sessionId !== ''

  // A give-up receipt (no session yet) can only be cleared once it is genuinely stuck. Refused on
  // BOTH steps, so an agent is never even handed the "show the user this id and ask" prompt for a
  // receipt that may still resolve. A live session is a different situation (the user may want to
  // abandon a link they already hold) and keeps its own confirmation path.
  if (!isLiveSession) {
    const stuckAfterMs = deps.settlementStuckAfterMs ?? DEFAULT_SETTLEMENT_STUCK_AFTER_MS
    const age = settlementAge(stored, deps.now(), stuckAfterMs)
    if (!age.stuck) {
      return {
        cleared: false,
        paymentReceipt: stored.paymentReceipt,
        error: notStuckYetMessage(stored.paymentReceipt, age.humanAge, stuckAfterMs),
      }
    }
  }

  if (input.confirmReceiptId === undefined) {
    return {
      cleared: false,
      requiresConfirmation: true,
      paymentReceipt: stored.paymentReceipt,
      ...(isLiveSession ? { sessionId: stored.sessionId, verificationUrl: stored.verificationUrl } : {}),
      message:
        `This will discard payment receipt ${stored.paymentReceipt}` +
        (isLiveSession
          ? ` AND the live verification session ${stored.sessionId}, which may still be open and usable — ` +
            `check check_agent_cert_verification before discarding it.`
          : '.') +
        ` The payment it represents becomes unrecoverable and CANNOT be undone — if that settlement ` +
        `ever completes, the funds are forfeit and the credential is not issued. Only do this when the ` +
        `outcome is genuinely stuck. Show the receipt id to the user, get their explicit agreement, ` +
        `then call this tool again with confirmReceiptId set to exactly that id` +
        (isLiveSession ? ` and confirmDiscardLiveSession set to true.` : `.`),
    }
  }

  if (input.confirmReceiptId !== stored.paymentReceipt) {
    return {
      cleared: false,
      paymentReceipt: stored.paymentReceipt,
      error:
        `confirmReceiptId does not match the stored receipt — nothing was cleared. Stored receipt is ` +
        `${stored.paymentReceipt}; you sent ${input.confirmReceiptId}. Confirm you are discarding the ` +
        `right payment before retrying.`,
    }
  }

  // The record may have gone LIVE between the two calls — and the path this tool's own
  // description recommends first ("call check_agent_cert_verification instead; it actively
  // advances a queued settlement") is exactly what makes it happen. That upgrade leaves
  // `paymentReceipt` unchanged, so the id from step 1 still matches and the id alone can no longer
  // be trusted as the whole confirmation. This is not a tight race: the window is agent-turns wide,
  // so the lock cannot close it. Re-derived here, on the confirming call, against the record as it
  // is NOW — never against the state step 1 happened to see.
  if (isLiveSession && input.confirmDiscardLiveSession !== true) {
    return {
      cleared: false,
      requiresConfirmation: true,
      paymentReceipt: stored.paymentReceipt,
      sessionId: stored.sessionId,
      verificationUrl: stored.verificationUrl,
      message:
        `STOP — nothing was cleared. This is no longer a stuck receipt: the settlement completed and ` +
        `receipt ${stored.paymentReceipt} now belongs to LIVE verification session ${stored.sessionId}` +
        (stored.verificationUrl ? `, whose verification link is ${stored.verificationUrl}` : '') +
        `. The payment worked. Give the user that link and let them finish the identity check ` +
        `— clearing now would throw away a session they have already paid for, and the link cannot be ` +
        `reissued. If they genuinely want to abandon it and start over, call again with the same ` +
        `confirmReceiptId AND confirmDiscardLiveSession set to true.`,
    }
  }

  await deps.sessionStore.clear()
  return {
    cleared: true,
    paymentReceipt: stored.paymentReceipt,
    ...(isLiveSession ? { sessionId: stored.sessionId } : {}),
    message:
      `Cleared payment receipt ${stored.paymentReceipt}` +
      (isLiveSession
        ? ` AND live verification session ${stored.sessionId}, which was open and paid for — its ` +
          `verification link is gone and cannot be reissued.`
        : '.') +
      ` The wallet no longer holds it, so ` +
      `request_agent_cert_verification will pay fresh on the next call. Keep this receipt id in ` +
      `case the original payment needs to be traced.`,
  }
}

export async function checkAgentCertVerification(
  deps: CheckDeps,
): Promise<CheckVerificationResult> {
  // See requestAgentCertVerification.
  return withSessionExpiry(await checkAgentCertVerificationInner(deps), deps.now())
}

type CheckDeps = Pick<
    VerifyAgentCertDeps,
    | 'ssivc'
    | 'sessionStore'
    | 'mbi'
    | 'messageSigner'
    | 'address'
    | 'holderDid'
    | 'verifiedTemplateId'
    | 'cache'
    | 'quarantine'
    | 'passImagesDir'
    // Needed to rebuild and sign a request body for the receipt replay. This tool still
    // never pays — `pay` is deliberately NOT in this list, so a replay cannot spend by construction.
    | 'signHexBlob'
    | 'publicKeyHex'
    | 'now'
    | 'sleep'
    | 'maxSettlementAttempts'
    | 'settlementWaitBudgetMs'
    | 'settlementStuckAfterMs'
  >

async function checkAgentCertVerificationInner(deps: CheckDeps): Promise<CheckVerificationResult> {
  const stored = await deps.sessionStore.get()
  if (!stored) return noStoredSession()

  // Same root cause as decidePriorSession's empty-sessionId short-circuit: this record means a
  // sponsored payment was made and settlement was still queued when the caller gave up — no session
  // was ever created, so there is no sessionId to look up (SSIVC 301-redirects a lookup against an
  // empty path segment instead of 404ing it). Report this distinctly rather than calling getSession.
  //
  // This branch MUTATES the store (replay + write), so it takes the same lock request_ does.
  // check_ used to be read-only, which is why it never needed one. Two unlocked replays both win
  // their read and the last write orphans the other's session: one payment, two live SSIVC sessions,
  // and the stored verificationUrl pointing at only one of them. The store is re-read INSIDE the
  // lock — by the time we get in, whoever held it may already have finished the job.
  if (stored.sessionId === '') {
    return withRequestLock(async () => {
      const fresh = await deps.sessionStore.get()
      if (!fresh) return noStoredSession()
      if (fresh.sessionId === '') return advanceQueuedSettlement(deps, fresh)
      return checkExistingSession(deps, fresh)
    })
  }

  return checkExistingSession(deps, stored)
}

/**
 * Fetches, validates and caches the VC for an `issued` session's `vcId` — the same work
 * `checkAgentCertVerificationInner` has always done, extracted so
 * `checkExistingVerifiedVc` can resolve an issued-but-not-yet-cached VC the identical way, rather
 * than duplicating MBI's one-shot download semantics with its own logic.
 *
 * Does NOT itself consult the cache for an already-cached hit — callers check that first (it's
 * cheaper, and the two call sites want a `validUntil`-bearing cache hit reported slightly
 * differently). This only runs the fetch-if-not-quarantined -> validate -> cache path.
 *
 * `expired: true` is set on the one cacheError that means "this vcId resolved cleanly to a VC that
 * has already expired" — distinct from every other cacheError, which means resolution genuinely
 * could not be completed (transient MBI error, subject mismatch, missing validUntil, unconfigured
 * cache). Existing callers ignore the flag and keep exactly the same `cacheError` text/shape as
 * before this was extracted; `checkExistingVerifiedVc` uses it to tell "safe to auto-replace" apart
 * from "must not silently pay again over an unresolved credential".
 */
async function fetchAndCacheIssuedVc(
  deps: Pick<VerifyAgentCertDeps, 'mbi' | 'messageSigner' | 'address' | 'holderDid' | 'verifiedTemplateId' | 'cache' | 'quarantine' | 'passImagesDir' | 'identityPairs'>,
  vcId: string,
  identityVcId?: string,
): Promise<
  | { vc: unknown; validUntil: string; vcPassImagePaths?: string[]; pairError?: string }
  | { cacheError: string; expired?: true; validUntil?: string; foreignHolder?: true }
> {
  if (!deps.verifiedTemplateId || !deps.cache) {
    return { cacheError: 'Agent Cert verified-template id is not configured — cannot fetch or cache the credential yet.' }
  }

  // MBI's /v1/vc/ext/download is one-shot — a second live call for the same vcId
  // returns 404, not the credential again (SPEC.md §5.4 REQ-25). If a prior call already downloaded
  // and quarantined this exact vcId, re-validate from that copy instead of hitting MBI again — a
  // fresh call at this point would just fail, permanently, for no reason.
  // The store is keyed by vcId, so this lookup either returns THIS vcId's quarantined
  // download or null — it can never hand back some other agent's entry.
  //
  // Locked per vcId: a bare get-then-download-then-set here lets two concurrent callers
  // for the same vcId (check_agent_cert_verification and/or request_'s own pre-check) both miss
  // the `get` and both hit MBI's one-shot download — one gets a 404. withLock serializes them so
  // the second (now-queued) caller's `get` sees the first caller's `set`.
  const quarantineFilePath = deps.quarantine.filePathFor(vcId)
  const locked = await deps.quarantine.withLock(vcId, async (): Promise<{ entries: MbiVcEntry[] } | { error: string }> => {
    const quarantined = await deps.quarantine.get(vcId)
    if (quarantined) return { entries: quarantined.entries as MbiVcEntry[] }

    let downloaded: MbiVcEntry[]
    try {
      downloaded = await deps.mbi.downloadVcs({ address: deps.address }, deps.messageSigner)
    } catch (err) {
      // This is exactly the "transient MBI error" the tool description already
      // promises becomes a cacheError, not a throw — so a caller can safely retry check_agent_cert_verification.
      return { error: `failed to fetch credential from MBI: ${err instanceof Error ? err.message : String(err)}` }
    }
    // Persist BEFORE any validation below — a rejection or a crash from here on must never destroy
    // a credential that was already paid for and fetched (SEC-11). Every entry is quarantined, not
    // just the one matching this vcId, since a single download response can carry more than one VC.
    await deps.quarantine.set({ vcId, entries: downloaded, downloadedAt: new Date().toISOString() })
    return { entries: downloaded }
  })
  if ('error' in locked) return { cacheError: locked.error }
  const entries = locked.entries

  const match = entries.find((e) => typeof e.vc === 'object' && e.vc !== null && (e.vc as Record<string, unknown>).id === vcId)

  if (!match) {
    return {
      cacheError:
        `no matching credential found in MBI's download for vcId ${vcId} — raw response ` + `preserved for recovery at ${quarantineFilePath}`,
    }
  }
  if (!subjectMatches(match.vc, deps.holderDid)) {
    return {
      cacheError:
        `downloaded credential subject (${observedSubjectId(match.vc)}) does not match this wallet's ` +
        `holderDid (${deps.holderDid}) — refusing to cache; raw response preserved for recovery at ` +
        `${quarantineFilePath}`,
      // Distinct from every other cacheError below — this one specifically means "this vcId
      // belongs to a DIFFERENT holder's credential, not this holder's at all", not "this holder's
      // own credential could not be resolved". A caller pre-checking for an EXISTING VC (as opposed
      // to check_, which is only ever called for the current holder's own just-created session) must
      // tell these apart: the session-store record it read is not scoped to the current holder, and
      // being unable to prove it belongs to them is not evidence that they have no VC of their own.
      foreignHolder: true,
    }
  }

  const validUntil = extractValidUntil(match.vc)
  if (!validUntil) {
    return {
      cacheError:
        `downloaded credential has no validUntil — refusing to cache indefinitely; raw response ` + `preserved for recovery at ${quarantineFilePath}`,
    }
  }
  // The cache-hit branch above already refuses an expired entry, so caching + returning an
  // already-expired credential here would make this tool report success on something `prove_identity`
  // (which applies the same isVcValid gate) refuses — and the next call would reject the cache entry
  // and land right back here, forever. Reject it once, consistently, instead.
  if (!isVcValid({ validUntil })) {
    return {
      cacheError:
        `downloaded credential expired at ${validUntil} — refusing to cache or return; raw response ` + `preserved for recovery at ${quarantineFilePath}`,
      expired: true,
      validUntil,
    }
  }

  // Best-effort: MBI's pass-design PNG(s) for this VC, when configured and present. Never blocks
  // or fails the (already-validated, already-paid-for) credential above it — a write failure
  // (e.g. an unwritable pass-images dir) must degrade to undefined rather than reject.
  const vcPassImagePaths = deps.passImagesDir
    ? await (async () => {
        try {
          const base64Images = extractVcPassBase64(match.extraData)
          return base64Images ? await writeVcPassImages(deps.passImagesDir!, vcId, base64Images) : undefined
        } catch {
          return undefined
        }
      })()
    : undefined

  await deps.cache.set(deps.verifiedTemplateId, {
    templateId: deps.verifiedTemplateId,
    vc: match.vc,
    vcId,
    issuedAt: new Date().toISOString(),
    validUntil,
    ...(vcPassImagePaths ? { vcPassImagePaths } : {}),
  })
  const pairError = await saveIssuedPair(deps.identityPairs, { templateId: deps.verifiedTemplateId, vcId, vc: match.vc, validUntil }, entries, identityVcId)

  return { vc: match.vc, validUntil, ...(vcPassImagePaths ? { vcPassImagePaths } : {}), ...(pairError ? { pairError } : {}) }
}

/** AC40: the carry-over notice for a replacement just collected. It never fails the call: the cert is already saved. */
async function carryOverNotice(deps: Pick<VerifyAgentCertDeps, 'policyVcCarryOver'>): Promise<PolicyVcCarryOver | undefined> {
  if (!deps.policyVcCarryOver) return undefined
  try {
    return await deps.policyVcCarryOver()
  } catch {
    return undefined
  }
}

/** The ordinary status check for a record that already has a real session id. */
async function checkExistingSession(
  deps: Pick<
    VerifyAgentCertDeps,
    | 'ssivc'
    | 'mbi'
    | 'messageSigner'
    | 'address'
    | 'holderDid'
    | 'verifiedTemplateId'
    | 'cache'
    | 'quarantine'
    | 'passImagesDir'
    | 'identityPairs'
    | 'policyVcCarryOver'
    | 'now'
  >,
  stored: StoredSsivcSession,
): Promise<CheckVerificationResult> {
  const status = await deps.ssivc.getSession(stored.sessionId)
  // R13: replay the link we stored at creation. SSIVC issues `verification_url` exactly once, in the
  // create response — `getSession` never returns it — so this store is the only place it survives.
  // Without this, "where is my link again?" can only be answered by request_agent_cert_verification,
  // which is the *paid* tool: it would not charge on the still-pending path, but it would prompt the
  // user to approve a payment in order to re-read a link they have already bought.
  //
  // Only while the session can still be acted on. Once myid has issued, the link is spent, and
  // handing it back would send the owner into a MyDigital ID flow that is already finished.
  // Only 'pending' invites "message me again" — an 'expired' (or any other confirmed non-issued,
  // non-pending) status is dead, and telling the holder to just wait and message back would be
  // actively wrong there.
  const pendingMessage = status.status === 'pending' ? { message: noAutoRecheckMessage(status.expiresAt, deps.now()) } : {}
  if (status.status !== 'issued' && stored.verificationUrl) {
    return { ...status, verificationUrl: stored.verificationUrl, ...pendingMessage }
  }
  if (status.status !== 'issued' || !status.vcId) return { ...status, ...pendingMessage }
  const vcId = status.vcId

  // Already fetched and cached by an earlier call — no need to hit MBI again, as long as that
  // cached entry hasn't since expired (an expired cache hit falls through to re-fetch below).
  if (deps.verifiedTemplateId && deps.cache) {
    const cached = await deps.cache.get(deps.verifiedTemplateId)
    if (cached && cached.vcId === status.vcId && isVcValid(cached)) return { ...status, vc: cached.vc }
  }

  const resolved = await fetchAndCacheIssuedVc(deps, vcId, status.identityVcId)
  if ('cacheError' in resolved) return { ...status, cacheError: resolved.cacheError }
  const carriedOver = stored.replacing === true ? await carryOverNotice(deps) : undefined
  return {
    ...status,
    vc: resolved.vc,
    ...(resolved.vcPassImagePaths ? { vcPassImagePaths: resolved.vcPassImagePaths } : {}),
    ...(resolved.pairError ? { pairError: resolved.pairError } : {}),
    ...(carriedOver ? { policyVcsCarriedOver: carriedOver } : {}),
  }
}
