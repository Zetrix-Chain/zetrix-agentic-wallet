/**
 * subscribeAndIssue — MBI x402 VC-issuance orchestrator.
 *
 * Full paid flow (payment-required=true, `/quote` skipped — build `data` deterministically):
 *   1. data = canonical VC payload  [{ templateId, metadata }]
 *   2. holder-sign `data` (Ed25519 via Wallet BE)              → { signData, publicKey }
 *   3. MBI applyChallenge { data, signData, publicKey }        → 402 { accepts, paymentId }
 *   4. self-pay the x402 challenge (Wallet BE signer)          → X-PAYMENT
 *   5. MBI applySettle { …, paymentId } + X-PAYMENT            → issued VC
 * MBI verifies/settles on-chain and issues the VC itself; the wallet returns it to the
 * client (client-held).
 *
 * `sign` and `pay` are injected (wired to Wallet BE + x402 in index.ts), so this
 * unit-tests without a live signer or node.
 *
 * The asset in step 3's 402 challenge is not fixed — MBI may quote the native ZETRIX
 * token (asset code `ZTX`) or a ZTP20 token (e.g. `JMYR`); never assume which one before
 * reading `accepts[0].asset`.
 *
 * `opts.dryRun` does NOT run the flow above at all. It prices via `/v1/vc/pay/quote`
 * and returns before step 2, so it never signs and never reaches `applyChallenge`. That matters
 * because step 3 is not always just a quote: against a template MBI issues for free,
 * `applyChallenge` IS the real synchronous issuance, so stopping "after phase 1" would mean
 * stopping after the credential already exists. `/quote` cannot issue, which is why pricing goes
 * there instead.
 *
 * The `data` field sent to MBI is the **raw canonical JSON string** `[{templateId, metadata}]`,
 * NOT hex. MBI is self-consistent on this: it issues via `objectMapper.readTree(data)` AND both
 * signs and verifies the holder
 * signature over `HexFormat.hexStringToBytes(data)` — a LENIENT decode of the raw-JSON string
 * (see src/zetrix-hex.ts), NOT `utf8(data)`.
 *
 * So the holder must sign exactly those `hexStringToBytes(data)` bytes. Wallet BE `/sign-blob`
 * signs `hexStringToBytes(blob)`, so we pass the **canonical hex of the pre-computed bytes** as the
 * blob → the HSM signs the same bytes MBI verifies, regardless of the HSM's own hex leniency.
 * (Two earlier misfires: hex-encoding the whole `data` field broke issuance `readTree`; signing
 * `utf8(data)` gave `401 X402_SIGNATURE_INVALID`.) `data`'s key order `{templateId, metadata}`
 * must be byte-identical to MBI's `constructSignData`.
 */

import type { NextStep } from './next-step.js'
import {
  asPriceConfirmation,
  defaultQuoteBook,
  gasNote,
  priceMismatch,
  quoteOf,
  quoteVerdictLead,
  QUOTE_TERMS,
  type QuoteBinding,
  type QuoteBook,
} from '../price-confirmation.js'
import { canonicalizeJson } from '../canonical-json.js'
import {
  MbiError,
  MBI_SETTLEMENT_INDETERMINATE,
  type MbiClient,
  type MbiApplyBody,
  type MbiVcEntry,
  type MbiRequestSigner,
  type PayRequirement,
} from '../clients/mbi-client.js'
import { isSponsored } from '../accept-selection.js'
import { isLegacyAiBirthcert } from '../agent-cert-templates.js'
import { zetrixHexStringToBytes } from '../zetrix-hex.js'
import { type VcCacheStore, isVcValid, extractValidUntil, extractAttributeKeys } from '../clients/vc-cache.js'
import type { TemplateFields } from '../clients/template-info-client.js'
import { PaymentReadinessError, type PaymentShortfall } from '../payment-readiness.js'
import { describePolicyRefusal, policyRefusalFlags, toPaymentPolicyError } from '../policy-refusal.js'
import type { DownloadQuarantineStore } from '../clients/ssivc-download-quarantine-store.js'
import { extractVcPassBase64, writeVcPassImages } from '../clients/vc-pass-image.js'

export interface SubscribeDeps {
  /**
   * `getStatus` is optional: without it an indeterminate settle is reported but not
   * investigated (the prior behaviour). With it, the orchestrator polls
   * `/v1/vc/pay/status/{paymentId}` to find out whether the payment actually landed.
   */
  /**
   * `quote` is optional and is NOT used by the issuance flow — `credential_preflight` reads it to
   * price a template without the risk `applyChallenge` carries (a free template issues there).
   */
  mbi: Pick<MbiClient, 'applyChallenge' | 'applySettle'> & Partial<Pick<MbiClient, 'getStatus' | 'quote' | 'downloadVcs'>>
  /** Holder-signs the canonical VC-payload `data` (Ed25519 via Wallet BE). */
  sign: (data: string) => Promise<{ signBlob: string; publicKey: string }>
  /** Self-pay the x402 challenge and return the `X-PAYMENT` header value. */
  pay: (accept: PayRequirement) => Promise<string>
  /**
   * Resolve the paid asset's display symbol from chain (a ZTP20 contract address →
   * its `contractInfo.symbol`; `"ZTX"` passes through). Optional — when omitted, the
   * raw `accept.asset` string is reported as-is.
   */
  resolveSymbol?: (asset: string) => Promise<string>
  /** Renders a raw amount in whole tokens with its symbol, for the price an unconfirmed paid issuance asks about. */
  formatAssetAmount?: (asset: string, raw: string) => Promise<string>
  /**
   * What the credential is, in words, for the price question: "Basic Agent Cert (self-declared, not
   * identity-verified)". A yes to "this credential" could be a yes to the wrong kind. Absent: "this credential".
   */
  credentialLabel?: string
  /** The quotes this wallet has given. Absent: the process-wide book. */
  quoteBook?: QuoteBook
  /**
   * The wallet's own resolved holder DID. Auto-filled into `attributes.agentDid` when the
   * caller omits it AND `resolveTemplateFields` confirms the template declares `agentDid` as a
   * valid key — the wallet already knows this from onboarding (resolve-holder.ts), so the caller
   * shouldn't have to guess it. See `resolveTemplateFields` below for why this auto-fill is
   * gated on the template's declared schema rather than unconditional.
   */
  holderDid: string
  /**
   * Resolve a template's declared attribute keys from chain (the issuer-registered `applyFormat`,
   * read via the node's getAccountMetaData) — both the mandatory subset and the full declared key
   * set. Optional — when omitted, or when it returns `null` (node error / template not found /
   * malformed), the missing-required-field check below is skipped (fail-open; MBI stays the
   * validation backstop). The `agentDid` auto-fill above, however, is fail-CLOSED on this same
   * `null`: MBI rejects unknown attribute keys (but only after payment settles), so auto-filling
   * `agentDid` on an unconfirmed guess would burn funds on a guaranteed failure for any template
   * that doesn't declare it — confirmed live against the legacy Agent Cert template. See
   * template-info-client.ts.
   */
  resolveTemplateFields?: (templateId: string) => Promise<TemplateFields | null>
  /**
   * Local cache of previously-issued VCs, keyed by templateId. Optional — when omitted,
   * every call pays and issues fresh (the prior behaviour). When present, a still-valid
   * cached VC is returned instead of paying again; a fresh issuance is written back to it.
   */
  cache?: VcCacheStore
  /** Delay between recovery polls. Injectable so tests don't wait in real time. */
  sleep?: (ms: number) => Promise<void>
  /**
   * MBI "pass design" id to request for this issuance, sent as `passDesignId` in the signed
   * `data` payload right after `templateId`. Optional — when unset, `passDesignId` is omitted
   * from `data` entirely rather than sent as null/empty, which would change the exact bytes the
   * holder signs (see the `data` construction below). See config.ts's `passDesignId` for the
   * confirmed per-network default.
   */
  passDesignId?: string
  /**
   * VC pass image (extraData.vcPassBase64), fetched from `/v1/vc/ext/download` after a successful
   * basic issuance and written to disk as PNG(s). All four of `signRequest`/`address`/`quarantine`/
   * `passImagesDir` and `mbi.downloadVcs` must be wired for this to run; when any is missing the
   * step is skipped silently — the VC issuance itself never depends on it. See mbi-client.ts's
   * `downloadVcs` docstring: this download is one-shot per vcId, so `quarantine` guards against a
   * retry burning it (mirrors verify-agent-cert.ts's use of the same store).
   */
  signRequest?: MbiRequestSigner
  address?: string
  quarantine?: DownloadQuarantineStore
  passImagesDir?: string
}

export interface SubscribeOpts {
  templateId: string
  attributes: Record<string, unknown>
  expirationDate?: string
  /**
   * Price the credential via `/v1/vc/pay/quote` and return, without signing, paying or issuing.
   * Does not reach `applyChallenge` — against a free template that call issues synchronously
   * so it is not a safe way to ask a price.
   */
  dryRun?: boolean
  /**
   * Alone, this does NOT pay again — if a valid VC is already cached it is a request to be SHOWN
   * that credential (not consent to replace it; see `confirmReplaceExistingVc`), so nothing is paid
   * and no new credential is issued. The same holds for an EXPIRED cached VC: it is
   * replaced only with `confirmReplaceExistingVc` too. Has no effect when nothing is cached.
   */
  forceReissue?: boolean
  /**
   * Exact `vcId` of a cached VC, still valid or expired, that the holder wants replaced. Required,
   * together with `forceReissue: true`, to actually pay and reissue over a cached VC —
   * the same "must echo the id you were shown" pattern as
   * `request_agent_cert_verification`'s field of the same name, so a caller cannot decide to
   * replace a credential without the holder having actually seen it first. Ignored (and
   * unnecessary) when nothing is cached, or when `forceReissue` is not set.
   */
  confirmReplaceExistingVc?: string
  /**
   * The user's explicit yes to the price: the `quote` object a `needsConfirmation` result returned, echoed back
   * unchanged (review R1, option A). Anything else (absent, `true`, a partial object) stops a chargeable issuance at the
   * price with nothing signed, paid or issued. A confirmed call pays only if the issuer's payment request matches the
   * quote field for field (token, amount, payee, gas model); otherwise it stops and returns the new price. Not needed
   * for a free issuance or a credential already held, which pay nothing.
   */
  confirm?: unknown
}

export interface Quote {
  /** The asset MBI is actually charging for this template — native ZETRIX ("ZTX") or a ZTP20 token (e.g. "JMYR"). Not fixed; read this rather than assuming. */
  asset?: string
  maxAmountRequired?: string
  payTo?: string
  /** Which side pays network gas — always stated, so a missing value is never mistaken for self-pay. */
  gasModel?: 'sponsored' | 'self'
  /**
   * Whether MBI will actually charge `maxAmountRequired`. `false` means issuance is
   * currently free and the amount above will not be taken.
   *
   * ABSENT means unknown — an older MBI deployment without this field — and must be reported as an
   * unconfirmed amount, never as free. Three states, not a boolean with a default.
   */
  paymentRequired?: boolean
}

/** The template's full declared schema (from chain) — both what's required and what's merely available. */
export interface TemplateSchema {
  required: string[]
  optional: string[]
}

export interface SubscribeResult {
  issued: boolean
  vcId?: string
  vc?: unknown
  txHash?: string
  reason?: string
  /** The `/v1/vc/pay/quote` price — present when `dryRun` is set (asset symbol resolved from chain). */
  quote?: Quote
  /** The fee asset actually paid — the on-chain token symbol (e.g. `JMYR`), not the contract address. */
  paidAsset?: string
  /** The fee amount paid, in the asset's smallest raw unit. */
  amountPaid?: string
  /** True when this VC was served from the local cache — no payment was made on this call. */
  fromCache?: boolean
  /**
   * A chargeable issuance asked for without `confirm: true`: nothing was signed, paid or issued, and `quote`
   * carries the price to ask the user about.
   */
  needsConfirmation?: true
  /** What to do next, as a field. See next-step.ts. */
  nextStep?: NextStep
  /** The question to put to the user, when there is one. */
  askUser?: string
  /**
   * Set on a plain cache hit: the wallet already holds a valid one, so nothing was paid and nothing new was
   * issued — `issued` is false. Before this the hit said `issued: true`, and in QA the agent told the user a new
   * credential had been issued under a username they had just given, while the one returned carried the old username.
   */
  alreadyHeld?: true
  /** On a cache hit: the requested attribute values the held credential does not carry. Absent when none differ. */
  differsFromRequest?: { attribute: string; held: unknown; requested: unknown }[]
  /**
   * What the *original* issuance of a cached VC cost, when known. Only set alongside
   * `fromCache` — deliberately kept out of `txHash`/`paidAsset`/`amountPaid` so a free cache
   * hit can never be mistaken for (or summed as) a fresh charge.
   */
  originalPayment?: { txHash?: string; asset?: string; amount?: string }
  /**
   * Set when the wallet holds this credential but it has EXPIRED, and the call stopped to ask before replacing it:
   * `vcId` names it, nothing was paid. Replacing it takes `forceReissue: true` plus
   * `confirmReplaceExistingVc` set to exactly that `vcId`, as for a still-valid one.
   */
  expired?: true
  /** With `expired`: the expired credential's validity end, when known. */
  validUntil?: string
  /**
   * The payment that had already been made when issuance failed. Phase 2 (`applySettle`) runs
   * *after* the x402 payment is on chain, so a failure there — e.g. MBI 4006 "Facilitator
   * settlement failed: timeout" — still costs real funds while returning no VC. MBI's error
   * body carries no amount or txHash, so without this the debit is invisible to the caller.
   * Never set for a phase-1 failure, which happens before anything is paid.
   *
   * `paymentId` is the handle for MBI's idempotent recovery endpoint
   * (`GET /v1/vc/pay/status/{paymentId}`) — without it the debit cannot be reconciled at all.
   */
  paymentAttempted?: { asset?: string; amount?: string; paymentId?: string }
  /**
   * Outcome of polling MBI's `/status` after an *indeterminate* settle (4012). `ISSUED` means
   * the payment landed and the credential exists after all — note `/status` returns only its
   * `vcId`, not the credential body, so `vc` stays unset and the VC must be fetched separately.
   * `FAILED` is MBI's own terminal verdict. `REQUIRED`/`SETTLED` mean still unresolved when the
   * poll budget ran out, and `UNKNOWN` means `/status` itself could not be reached.
   */
  recovery?: { status: string; txHash?: string; vcId?: string; polls: number }
  /**
   * Set on a cache hit when the held VC no longer lines up with the template's currently-declared
   * schema — `missing` are required attributes it hasn't got, `dropped` are attributes it carries
   * that the template no longer declares. Absent when the held VC still satisfies the template,
   * and absent when the schema can't be read (fail-open).
   *
   * `isVcValid` only answers "has it expired?", so without this a stale VC looks perfectly good
   * and the caller finds out only by attempting an issuance and being rejected.
   */
  staleAttributes?: { missing: string[]; dropped: string[] }
  /** Set instead of issuing when the wallet lacks funds for gas or the resource payment. See payment-readiness.ts. */
  insufficientFunds?: PaymentShortfall
  /**
   * Wallet BE refused to sign the fee payment because the owner's spending policy DENIED it. A decision, not a
   * failure: retrying will not help. Nothing was signed or paid and no credential was issued. See policy-refusal.ts.
   */
  policyDenied?: true
  /**
   * Wallet BE could not complete the policy check, so it refused to sign; nothing was paid and no credential was
   * issued. Transient: trying again shortly is right.
   */
  policyCheckUnavailable?: true
  /**
   * The template's full declared schema (from chain) — attached whenever `resolveTemplateFields`
   * resolves it, on every outcome (success, dry-run quote, or missing-attribute error), so the
   * caller always sees the complete required+optional field list rather than only what went wrong.
   */
  schema?: TemplateSchema
  /** The HTTP status MBI returned, set when `reason` comes from a caught MbiError (e.g. 404 template not found/inactive, 400 validation). */
  httpStatus?: number
  /**
   * Local file paths of the MBI "pass design" PNG(s) for this VC, when available — see
   * `SubscribeDeps.passImagesDir`. Absent when the pass-image deps aren't wired, MBI reported no
   * `extraData.vcPassBase64` for this template, or the (best-effort) fetch failed; never blocks or
   * fails the issuance itself.
   */
  vcPassImagePaths?: string[]
}

/**
 * Compare a held VC's actual claim keys against the template's currently-declared schema.
 * Returns `undefined` when the VC still satisfies the template, so the caller only ever sees
 * this field when there is genuinely something to act on.
 *
 * `missing` is what a reissue would need supplied that the held VC hasn't got — the signal that
 * would have saved the reported failed attempt. `dropped` is what the VC carries that the
 * template no longer declares; harmless to hold, but it explains *why* a reissue is needed and
 * is exactly the "what changed" list an agent otherwise has to derive by hand.
 */
function diffAgainstTemplate(
  vc: unknown,
  fields: TemplateFields,
): { missing: string[]; dropped: string[] } | undefined {
  const held = new Set(extractAttributeKeys(vc))
  const missing = fields.required.filter((k) => !held.has(k))
  const dropped = [...held].filter((k) => !fields.allKeys.includes(k))
  return missing.length > 0 || dropped.length > 0 ? { missing, dropped } : undefined
}

/** `/status` values that settle the question — anything else is still in flight. */
const TERMINAL_SETTLEMENT_STATUSES = new Set(['ISSUED', 'FAILED'])
/** Poll budget for an indeterminate settle. Bounded: this runs inside a single tool call. */
const RECOVERY_MAX_POLLS = 5
const RECOVERY_POLL_DELAY_MS = 2_000

/**
 * Ask MBI what actually happened to a payment whose settle came back indeterminate. Polls
 * `GET /v1/vc/pay/status/{paymentId}` until it reports a terminal outcome or the budget runs
 * out. Never throws: a `/status` that is itself unreachable reports `UNKNOWN` rather than
 * masking the (already known) fact that funds moved.
 */
async function pollSettlementOutcome(
  deps: SubscribeDeps,
  paymentId: string,
): Promise<{ status: string; txHash?: string; vcId?: string; polls: number } | undefined> {
  if (!deps.mbi.getStatus) return undefined
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  let last: { status: string; txHash?: string; vcId?: string } | undefined
  for (let polls = 1; polls <= RECOVERY_MAX_POLLS; polls++) {
    let status
    try {
      status = await deps.mbi.getStatus(paymentId)
    } catch {
      return { status: 'UNKNOWN', ...(last ? { txHash: last.txHash, vcId: last.vcId } : {}), polls }
    }
    last = { status: status.status, txHash: status.txHash, vcId: status.vcId }
    if (TERMINAL_SETTLEMENT_STATUSES.has(status.status)) {
      return { status: status.status, txHash: status.txHash, vcId: status.vcId, polls }
    }
    if (polls < RECOVERY_MAX_POLLS) await sleep(RECOVERY_POLL_DELAY_MS)
  }
  return { ...last!, polls: RECOVERY_MAX_POLLS }
}

/**
 * Best-effort fetch of the MBI "pass design" PNG(s) for a just-issued VC. Never throws — a
 * download failure or a template with no configured pass design must not turn an already-paid,
 * already-issued credential into a reported failure. Returns undefined whenever there's nothing to
 * show (feature unwired, no vcPassBase64, or the download errored).
 *
 * `deps.quarantine` is checked first (SEC-11/REQ-25): `/v1/vc/ext/download` is one-shot per vcId, so
 * re-hitting MBI for a vcId this process already downloaded (e.g. a retried subscribe_and_issue
 * call) would 404 instead of returning the credential again.
 */
async function resolveVcPassImagePaths(deps: SubscribeDeps, vcId: string): Promise<string[] | undefined> {
  const downloadVcs = deps.mbi.downloadVcs?.bind(deps.mbi)
  const signRequest = deps.signRequest
  const address = deps.address
  const quarantine = deps.quarantine
  const passImagesDir = deps.passImagesDir
  if (!downloadVcs || !signRequest || !address || !quarantine || !passImagesDir) return undefined

  // Everything below this point runs after the one-shot download may already have been consumed,
  // so a failure here (a full quarantine store, an unwritable pass-images dir) must degrade to
  // undefined rather than reject — the docblock's "never throws" promise covers the whole body,
  // not just the network call, or a filesystem error turns an already-paid issuance into a
  // reported failure.
  try {
    // Locked per vcId: without this, two concurrent calls for the same vcId can both miss
    // the quarantine `get` below and both hit MBI's one-shot download, so one gets a 404. Serializing
    // here means the second (now-queued) caller's `get` sees the first caller's `set`.
    const entries = await quarantine.withLock(vcId, async (): Promise<MbiVcEntry[] | undefined> => {
      const quarantined = await quarantine.get(vcId)
      if (quarantined) return quarantined.entries as MbiVcEntry[]

      let downloaded: MbiVcEntry[]
      try {
        downloaded = await downloadVcs({ address }, signRequest)
      } catch {
        return undefined
      }
      await quarantine.set({ vcId, entries: downloaded, downloadedAt: new Date().toISOString() })
      return downloaded
    })
    if (!entries) return undefined

    const match = entries.find((e) => typeof e.vc === 'object' && e.vc !== null && (e.vc as Record<string, unknown>).id === vcId)
    if (!match) return undefined
    const base64Images = extractVcPassBase64(match.extraData)
    if (!base64Images) return undefined
    return await writeVcPassImages(passImagesDir, vcId, base64Images)
  } catch {
    return undefined
  }
}

/**
 * The requested attribute values a held credential does not carry, including an attribute it does not have
 * at all (an older credential with agentName where agentUsername is asked for; review R1). Only plain values the caller
 * actually gave are compared; `id` and `agentDid` are skipped because the wallet fills them in itself.
 */
function differsFromRequest(vc: unknown, requested: Record<string, unknown> | undefined): SubscribeResult['differsFromRequest'] {
  const subject = (vc as { credentialSubject?: unknown } | null)?.credentialSubject
  if (!requested || typeof subject !== 'object' || subject === null) return undefined
  const held = subject as Record<string, unknown>
  const out: { attribute: string; held: unknown; requested: unknown }[] = []
  for (const [attribute, value] of Object.entries(requested)) {
    if (attribute === 'id' || attribute === 'agentDid') continue
    if (value === undefined || value === null || value === '' || typeof value === 'object') continue
    const current = held[attribute]
    if (current === undefined || current === null || String(current) !== String(value)) {
      out.push({ attribute, held: current ?? undefined, requested: value })
    }
  }
  return out.length > 0 ? out : undefined
}

/** A price in whole tokens when the wallet can resolve decimals; never a bare base-unit number presented as tokens. */
async function renderPrice(deps: SubscribeDeps, asset: string, raw: string, symbol: string): Promise<string> {
  if (raw === '') return `an amount the issuer did not state (${symbol})`
  if (deps.formatAssetAmount) {
    try {
      return await deps.formatAssetAmount(asset, raw)
    } catch {
      // Falls through to the raw form below, which says what it is.
    }
  }
  return `${raw} base units of ${symbol}`
}

/**
 * The price, and the question to ask, for a chargeable issuance asked for without `confirm: true`. Nothing has
 * been signed, paid or issued when this is returned.
 */
async function askToConfirmPayment(
  deps: SubscribeDeps,
  accepted: PayRequirement,
  schema: TemplateSchema | undefined,
  binding: QuoteBinding,
  options: { lead?: string; chargeUnknown?: boolean } = {},
): Promise<SubscribeResult> {
  const raw = String(accepted.asset ?? '')
  const symbol = deps.resolveSymbol ? await deps.resolveSymbol(raw) : raw
  // The raw asset is what confirm echoes and what is compared: two contracts can share a symbol (review R2). The symbol
  // rides along for display only. Every price stop gives a fresh quote id, bound to this request.
  const price = quoteOf(accepted)
  const { quoteId } = (deps.quoteBook ?? defaultQuoteBook).issue(binding, price)
  const quote = { ...price, assetSymbol: symbol, quoteId }
  const display = (await renderPrice(deps, raw, quote.maxAmountRequired, symbol)) + gasNote(quote)
  // An older MBI does not say whether it charges at all, so the question names the most it may cost (review R1 nit).
  const cost = options.chargeUnknown ? `may cost up to ${display} (this issuer does not say whether it charges)` : `costs ${display}`
  return {
    issued: false,
    needsConfirmation: true,
    quote,
    nextStep: 'ask_user_to_confirm_payment',
    askUser: `Issuing this ${deps.credentialLabel ?? 'credential'} ${cost}. Shall I go ahead?`,
    reason:
      `NOT PAID YET: ${options.lead ?? ''}issuing this ${deps.credentialLabel ?? 'credential'} ${cost}, and nothing has been paid or issued. Tell the user ` +
      `the price and ask. Only after their explicit yes to this payment, call again with confirm set to this exact quote ` +
      `object (asset, maxAmountRequired, payTo, gasModel, quoteId, unchanged), keeping every other argument the same (forceReissue ` +
      `and confirmReplaceExistingVc too, if you sent them). ${QUOTE_TERMS} confirm: true is not accepted.`,
    ...(schema ? { schema } : {}),
  }
}

/** A held value in words: missing or empty reads as "not set", never as "undefined" or "null". */
function describeHeld(d: { attribute: string; held: unknown }): string {
  return d.held === undefined || d.held === null ? `${d.attribute} not set` : `${d.attribute} "${String(d.held)}"`
}

/** One difference, in words. */
function describeDifference(d: { attribute: string; held: unknown; requested: unknown }): string {
  return `${describeHeld(d)}, not the "${String(d.requested)}" asked for`
}

/**
 * The id a caller must echo back to replace a cached VC: its `vcId`, else the VC document's own `id`, else none. A cache
 * entry with no usable `vcId` (an older record, a writer that omitted it, or a non-string/empty value) falls back to the
 * `id` every VC carries (mirrors resolveVcPassImagePaths's own use of `vcId` for quarantine lookups).
 */
function confirmableVcIdOf(cached: { vcId?: unknown; vc?: unknown }): string | undefined {
  const cachedVcId = typeof cached.vcId === 'string' && cached.vcId ? cached.vcId : undefined
  const rawBodyId = typeof cached.vc === 'object' && cached.vc !== null ? (cached.vc as { id?: unknown }).id : undefined
  return cachedVcId ?? (typeof rawBodyId === 'string' && rawBodyId ? rawBodyId : undefined)
}

/**
 * The next step for every result: an issued credential is shown; a result that did not go ahead is relayed.
 * A result that already says (a price stop, a credential already held) keeps its own, and a dry run carries none: the
 * caller asked only for the price.
 */
export async function subscribeAndIssue(deps: SubscribeDeps, opts: SubscribeOpts): Promise<SubscribeResult> {
  // One issuance of a template at a time: two confirmed calls arriving together used to both pay. The second
  // now waits, then finds the first one's credential in the cache instead of paying again. A dry run cannot pay.
  const result = opts.dryRun
    ? await subscribeAndIssueInner(deps, opts)
    : await withTemplateLock(opts.templateId, () => subscribeAndIssueInner(deps, opts))
  if (result.nextStep || (opts.dryRun && result.quote)) return result
  return { ...result, nextStep: result.issued ? 'show_credential' : 'follow_message' }
}

/** Tails of the per-template issuance chains: each call waits for the one before it on the same template. */
const templateLocks = new Map<string, Promise<unknown>>()

async function withTemplateLock<T>(templateId: string, fn: () => Promise<T>): Promise<T> {
  const before = templateLocks.get(templateId) ?? Promise.resolve()
  const run = before.then(fn, fn)
  const tail = run.catch(() => undefined)
  templateLocks.set(templateId, tail)
  try {
    return await run
  } finally {
    if (templateLocks.get(templateId) === tail) templateLocks.delete(templateId)
  }
}

/** What a subscribe_and_issue quote is for: this template, with these attributes. */
function subscribeBinding(opts: SubscribeOpts): QuoteBinding {
  return { tool: 'subscribe_and_issue', subject: opts.templateId, details: canonicalizeJson(opts.attributes ?? {}) }
}

async function subscribeAndIssueInner(deps: SubscribeDeps, opts: SubscribeOpts): Promise<SubscribeResult> {
  // MBI settles payment in applySettle *before* checking the template exists, so a bad
  // templateId (e.g. a DCQL requirementsId label like "agent-identity" instead of the real
  // credential-definition DID) burns real x402 funds for a guaranteed failure. Every real MBI
  // templateId observed is a `did:zid:...` string — reject anything else before paying.
  if (!/^did:zid:/.test(opts.templateId)) {
    return { issued: false, reason: `templateId must be a did:zid:... credential-definition id, got "${opts.templateId}"` }
  }

  // Read the template's declared attributes from chain BEFORE anything else — the agentDid
  // auto-fill and the required-fields guard below both need it, and so does the cache hit: a held
  // VC whose fields no longer match the template is invisible to isVcValid, which only checks
  // expiry. Reported live — an agent reissued using the fields it already had and discovered a
  // newly-required attribute only by failing an issuance first.
  const fields = deps.resolveTemplateFields ? await deps.resolveTemplateFields(opts.templateId) : null

  // The template's full declared schema — attached to every return below so the caller always
  // sees the complete required+optional field list, not just what happened to go wrong. Absent
  // when resolveTemplateFields is unwired or fails (fields === null); fail-open like the guard below.
  const schema: TemplateSchema | undefined = fields
    ? { required: fields.required, optional: fields.allKeys.filter((k) => !fields.required.includes(k)) }
    : undefined

  // Reuse a still-valid previously-issued VC instead of paying + issuing again. Skipped only by
  // dryRun (quoting a fresh price is independent of, and free relative to, whatever happens to be
  // cached) — NOT by forceReissue, which now merely EXPRESSES intent to replace a valid VC rather
  // than immediately acting on it (see below): a caller must still be shown what it would replace.
  if (deps.cache && !opts.dryRun) {
    // A legacy AI Birthcert can sit under the current template's entry; it is retired, so it is not held: not reused, not
    // offered for replacement, and a new Agent Cert is issued over it, as credential_preflight already says.
    const held = await deps.cache.get(opts.templateId)
    const cached = held && !isLegacyAiBirthcert(held.vc) ? held : null
    // An EXPIRED held credential is not reissued over silently either (PRD v1.3.2 BR-13): the new one replaces it, so the
    // owner is asked first, naming it, with the same forceReissue + exact-id confirmation a still-valid one needs. One with
    // no id at all cannot be named or confirmed; it is dead and is reissued as before.
    if (cached && !isVcValid(cached)) {
      const expiredVcId = confirmableVcIdOf(cached)
      if (expiredVcId && !(opts.forceReissue && opts.confirmReplaceExistingVc === expiredVcId)) {
        const date = cached.validUntil ? cached.validUntil.slice(0, 10) : undefined
        return {
          issued: false,
          expired: true,
          vcId: expiredVcId,
          ...(cached.validUntil ? { validUntil: cached.validUntil } : {}),
          reason:
            `This wallet holds a credential for this template that has expired` +
            (cached.validUntil ? ` (valid until ${cached.validUntil})` : '') +
            ` (credential id ${expiredVcId}). Nothing was paid and no new credential was issued. A new one replaces it, so ` +
            `ask the user first, naming this credential. Call subscribe_and_issue again with forceReissue set to true AND ` +
            `confirmReplaceExistingVc set to exactly "${expiredVcId}" only if the user explicitly agrees to replace it.`,
          nextStep: 'ask_user_whether_to_replace',
          askUser:
            `You have this credential already (credential id ${expiredVcId}), but it ` +
            (date ? `expired on ${date}` : 'has expired') +
            `. A new one replaces it. Do you want to replace it?`,
          ...(schema ? { schema } : {}),
        }
      }
      // else: confirmed (or nothing nameable) — fall through to pay + issue fresh.
    }
    if (cached && isVcValid(cached)) {
      // Serving from cache costs nothing, so txHash/paidAsset/amountPaid stay unset — they
      // describe the original issuance, not this call, and reporting them at the top level
      // made a free hit look like a fresh charge. They move under originalPayment instead.
      const originalPayment = { txHash: cached.txHash, asset: cached.paidAsset, amount: cached.amountPaid }
      // A free template caches paidAsset:'none'/amountPaid:'0' rather than leaving them unset
      // (see the challenge.issued branch below), so an undefined-check alone would report an
      // originalPayment for a VC nobody paid for. Keyed on the amount: no amount, or a zero
      // one, means no charge to report.
      const paidOriginally = cached.amountPaid !== undefined && cached.amountPaid !== '0'
      const staleAttributes = fields ? diffAgainstTemplate(cached.vc, fields) : undefined
      // Shared by every cache-derived return below — built once so a field added to one shape
      // (e.g. vcPassImagePaths) cannot be forgotten on the other.
      const cacheHitFields = {
        vcId: cached.vcId,
        vc: cached.vc,
        fromCache: true as const,
        ...(paidOriginally ? { originalPayment } : {}),
        ...(schema ? { schema } : {}),
        ...(staleAttributes ? { staleAttributes } : {}),
        ...(cached.vcPassImagePaths ? { vcPassImagePaths: cached.vcPassImagePaths } : {}),
      }

      // forceReissue alone is not consent: a caller could set it on its own judgement without the
      // holder ever having seen the credential it would replace.
      if (opts.forceReissue) {
        // A cache entry with no usable `vcId` (an older record, a writer that omitted it, or a
        // non-string/empty value) must NOT fail open into paying without confirmation — fall back
        // to the VC document's own `id` (the same fallback identifier every VC carries; mirrors
        // resolveVcPassImagePaths's own use of `vcId` for quarantine lookups), and if even THAT is
        // unavailable, refuse to replace it automatically at all rather than silently spend over an
        // unconfirmable credential.
        const confirmableVcId = confirmableVcIdOf(cached)

        if (!confirmableVcId) {
          return {
            issued: false,
            reason:
              `A credential for this template already exists and is still valid` +
              (cached.validUntil ? ` until ${cached.validUntil}` : '') +
              `, but it has no confirmable credential id. Nothing was paid and no new credential was ` +
              `issued — replacing it automatically is refused because there is nothing to safely ` +
              `confirm against. Show the existing credential to the user; there is no supported way ` +
              `to replace it until this is resolved, so quote this to support if a fresh credential ` +
              `is genuinely needed.`,
            ...cacheHitFields,
          }
        }

        // Only proceed to pay a second time once confirmReplaceExistingVc echoes back this EXACT
        // id — the same "must have been shown the id" pattern request_agent_cert_verification uses.
        if (opts.confirmReplaceExistingVc !== confirmableVcId) {
          return {
            issued: false,
            reason:
              `A credential for this template already exists and is still valid` +
              (cached.validUntil ? ` until ${cached.validUntil}` : '') +
              ` (credential id ${confirmableVcId}). Nothing was paid and no new credential was issued. ` +
              `Show this to the user before doing anything else. Call subscribe_and_issue again with ` +
              `forceReissue set to true AND confirmReplaceExistingVc set to exactly "${confirmableVcId}" ` +
              `only if the user explicitly wants to replace it.`,
            nextStep: 'ask_user_whether_to_replace',
            askUser: `You already have this credential (credential id ${confirmableVcId}), and it is still valid. Do you want to replace it?`,
            ...cacheHitFields,
            // Overrides cacheHitFields.vcId (which may be absent/non-string on the fallback path
            // above) with the exact id the message just told the caller to echo back.
            vcId: confirmableVcId,
          }
        }
        // else: confirmed — fall through to pay + issue fresh.
      } else {
        const differs = differsFromRequest(cached.vc, opts.attributes)
        const until = cached.validUntil ? ` until ${cached.validUntil}` : ''
        const id = typeof cached.vcId === 'string' && cached.vcId ? ` (credential id ${cached.vcId})` : ''
        return {
          issued: false,
          alreadyHeld: true,
          reason:
            `Already held: this wallet already has a valid credential for this template${until}${id}. Nothing was paid and no ` +
            `new credential was issued. Tell the user they already have it; do not tell the user it was just issued.` +
            (differs
              ? ` It differs from what was asked for: it has ${differs.map(describeDifference).join('; ')}. ` +
                `Ask the user whether to keep it or replace it. Replacing it is a new issuance at the current price (credential_preflight ` +
                `with replacing: true shows it): call again with forceReissue set to true to see what would be replaced, and confirm ` +
                `only on the user's explicit yes.`
              : ''),
          ...(differs ? { differsFromRequest: differs } : {}),
          ...(differs
            ? {
                nextStep: 'ask_user_whether_to_replace' as const,
                askUser:
                  `You already have this credential, with ${differs.map(describeHeld).join(', ')}. ` +
                  `Do you want to keep it, or replace it?`,
              }
            : { nextStep: 'tell_user_already_held' as const }),
          ...cacheHitFields,
        }
      }
    }
  }

  // agentDid is the credential's self-referential subject — the wallet already knows its own
  // holderDid, so auto-fill it rather than making the caller guess. But MBI rejects unknown
  // attribute keys (only in applySettle, i.e. after payment), so auto-filling agentDid for a
  // template that doesn't declare it would burn funds on a guaranteed failure — confirmed live
  // against the legacy Agent Cert template, whose schema has no agentDid at all. So: auto-fill ONLY
  // when the lookup positively confirms `agentDid` is a declared key. A failed/unavailable lookup
  // (`fields === null`) does NOT default to auto-filling — unlike the required-fields guard below,
  // this specific check is fail-CLOSED, since guessing wrong here is exactly the bug being fixed.
  // A truthy caller-supplied value always wins regardless of what the template declares; a
  // missing/empty one is treated as not-supplied (opts.attributes itself may be omitted by a
  // non-schema-compliant caller, so normalize it first rather than risk a raw TypeError).
  const { agentDid, ...rest } = opts.attributes ?? {}
  const shouldAutoFillAgentDid = !agentDid && fields !== null && fields.allKeys.includes('agentDid')
  const attributes = shouldAutoFillAgentDid ? { agentDid: deps.holderDid, ...rest } : (opts.attributes ?? {})

  // Check the template's mandatory attributes are present BEFORE ever calling MBI — MBI validates
  // required fields only inside applyChallenge/applySettle, and for a free template applyChallenge
  // IS the real (synchronous, on-chain) issuance, not a preview — so this must run for dryRun too,
  // not just the real path, or a dry run against a free template with a missing field would trigger
  // a genuine failed issuance attempt instead of a clean local check. Fail-open: a null `fields`
  // (node down, template not found, malformed applyFormat) falls through to the normal flow — this
  // guard can only prevent a spend/attempt, never cause a bad one (unlike the agentDid auto-fill
  // above, which is fail-closed). The guard runs against `attributes`, so an auto-filled agentDid
  // already satisfies its own requirement when applicable.
  if (fields) {
    const attrs = attributes as Record<string, unknown>
    const missing = fields.required.filter((k) => attrs[k] === undefined || attrs[k] === null || attrs[k] === '')
    if (missing.length > 0) {
      return {
        issued: false,
        reason: `template requires attribute(s) not supplied: ${missing.join(', ')} — no payment made`,
        ...(schema ? { schema } : {}),
      }
    }
  }

  // A dry run prices via `/v1/vc/pay/quote` and stops here — it must never reach
  // `applyChallenge` below. For a FREE template `applyChallenge` is the real synchronous issuance,
  // so pricing through it mints a permanent VC, spends one of the holder's rate-limited free-mode
  // issuances, and evicts whatever this template's cache slot held — all as the side effect of
  // asking what something costs. `/quote` cannot issue, which is the whole reason it is used here.
  // It also needs no holder signature, so a dry run never touches the signing key.
  if (opts.dryRun) {
    // Falling back to `applyChallenge` without a quote client would reintroduce exactly the bug
    // this branch exists to prevent, so an unavailable quote client fails the dry run instead.
    if (!deps.mbi.quote) {
      return {
        issued: false,
        reason:
          'dry run unavailable — this wallet has no MBI quote client, and pricing any other way risks issuing the credential',
        ...(schema ? { schema } : {}),
      }
    }

    let quoted
    try {
      quoted = await deps.mbi.quote(opts.templateId, attributes as Record<string, unknown>)
    } catch (err) {
      if (err instanceof MbiError) {
        return { issued: false, reason: err.message, httpStatus: err.httpStatus, ...(schema ? { schema } : {}) }
      }
      throw err
    }

    const quotedAccept = quoted.accepts?.[0]
    if (!quotedAccept) {
      return { issued: false, reason: 'MBI quoted no payment options', ...(schema ? { schema } : {}) }
    }

    const quotedRaw = String(quotedAccept.asset ?? '')
    const quotedAsset = deps.resolveSymbol ? await deps.resolveSymbol(quotedRaw) : quotedRaw
    // Three distinct states, deliberately not collapsed: charged, free, and unknown. Reporting an
    // An older MBI without this field as "free" would be a guess; reporting it as a certain charge is
    // an overstatement this design avoids. So say the amount is unconfirmed.
    const reason =
      quoted.paymentRequired === false
        ? 'dry run — issuance is free right now, no payment required'
        : quoted.paymentRequired === true
          ? 'dry run — quoted only, no payment made'
          : 'dry run — quoted only, no payment made. This MBI does not report whether issuance is free, so the quoted amount may not actually be charged.'

    return {
      issued: false,
      reason,
      quote: {
        asset: quotedAsset,
        maxAmountRequired: quotedAccept.maxAmountRequired,
        payTo: quotedAccept.payTo,
        // credential_preflight reads a missing gasModel as self-pay (preflight.ts), so a
        // sponsored template credential must say so explicitly rather than fall through as absent.
        gasModel: isSponsored(quotedAccept) ? 'sponsored' : 'self',
        ...(quoted.paymentRequired === undefined ? {} : { paymentRequired: quoted.paymentRequired }),
      },
      ...(schema ? { schema } : {}),
    }
  }

  // a chargeable issuance stops at the price unless the user has said yes. Asked of /quote, which cannot issue
  // and needs no signature, so an unconfirmed call signs nothing. A free one goes ahead: nothing is paid. Absent
  // paymentRequired (an older MBI) counts as chargeable. Without a quote client the check happens after the free payment
  // request below instead, still before anything is paid.
  // only a quote this wallet gave, for this template and these attributes, unexpired, unused and unchanged.
  const book = deps.quoteBook ?? defaultQuoteBook
  const binding = subscribeBinding(opts)
  const confirmed = asPriceConfirmation(opts.confirm)
  const verdict = confirmed ? book.check(confirmed.quoteId, binding, confirmed) : 'none'
  const quoteLead = verdict === 'none' || verdict === 'ok' ? undefined : quoteVerdictLead(verdict)
  if (verdict !== 'ok' && deps.mbi.quote) {
    let quoted
    try {
      quoted = await deps.mbi.quote(opts.templateId, attributes as Record<string, unknown>)
    } catch (err) {
      if (err instanceof MbiError) {
        return { issued: false, reason: err.message, httpStatus: err.httpStatus, ...(schema ? { schema } : {}) }
      }
      throw err
    }
    if (quoted.paymentRequired !== false) {
      const quotedAccept = quoted.accepts?.[0]
      if (!quotedAccept) return { issued: false, reason: 'MBI quoted no payment options', ...(schema ? { schema } : {}) }
      return askToConfirmPayment(deps, quotedAccept, schema, binding, {
        chargeUnknown: quoted.paymentRequired === undefined,
        ...(quoteLead ? { lead: quoteLead } : {}),
      })
    }
  }

  // `data` on the wire is the raw canonical JSON (MBI JSON-parses it during issuance).
  // passDesignId sits between templateId and metadata only when configured — key order here must
  // match MBI's own constructSignData exactly, and omitting the key (rather than sending it as
  // null) keeps the signed bytes unchanged for every deployment that hasn't been given an id yet.
  const data = JSON.stringify([
    deps.passDesignId
      ? { templateId: opts.templateId, passDesignId: deps.passDesignId, metadata: attributes }
      : { templateId: opts.templateId, metadata: attributes },
  ])
  // MBI verifies the holder signature over HexFormat.hexStringToBytes(data). /sign-blob signs
  // hexStringToBytes(blob), so blob = canonical hex of those exact bytes → HSM signs what MBI checks.
  const blob = zetrixHexStringToBytes(data).toString('hex')

  const { signBlob: signData, publicKey } = await deps.sign(blob)

  const body: MbiApplyBody = { data, signData, publicKey }
  if (opts.expirationDate) body.expirationDate = opts.expirationDate

  let challenge
  try {
    challenge = await deps.mbi.applyChallenge(body)
  } catch (err) {
    // MBI validates the template itself (exists/active/right issuer) and the attributes
    // (unknown/missing keys) inside applyChallenge — for a free template this is also where
    // real synchronous issuance happens, so a bad templateId or a schema mismatch our own
    // fail-open `fields` lookup didn't catch surfaces here. Report it as a clean result instead
    // of an uncaught exception blowing up as a raw MCP error.
    if (err instanceof MbiError) {
      return { issued: false, reason: err.message, httpStatus: err.httpStatus, ...(schema ? { schema } : {}) }
    }
    throw err
  }

  // Free template — MBI issued synchronously inside phase 1 (no 402, no phase-2 settle).
  // This has already happened on chain by the time we observe it. Unreachable from a dry run
  // those return from the `/quote` branch above, well before applyChallenge.
  if (challenge.issued) {
    const issued = challenge.issued
    const vcPassImagePaths = issued.vcId ? await resolveVcPassImagePaths(deps, issued.vcId) : undefined
    if (deps.cache) {
      await deps.cache.set(opts.templateId, {
        templateId: opts.templateId,
        vc: issued.verifiableCredential,
        vcId: issued.vcId,
        txHash: issued.txHash,
        paidAsset: 'none',
        amountPaid: '0',
        issuedAt: new Date().toISOString(),
        validUntil: extractValidUntil(issued.verifiableCredential, opts.expirationDate),
        ...(vcPassImagePaths ? { vcPassImagePaths } : {}),
      })
    }
    return {
      issued: true,
      vcId: issued.vcId,
      vc: issued.verifiableCredential,
      txHash: issued.txHash,
      paidAsset: 'none',
      amountPaid: '0',
      ...(schema ? { schema } : {}),
      ...(vcPassImagePaths ? { vcPassImagePaths } : {}),
    }
  }

  const accept = challenge.accepts[0]
  if (!accept) return { issued: false, reason: 'MBI 402 returned no payment options', ...(schema ? { schema } : {}) }
  // the last point before money moves. Reached unconfirmed without a quote client, or when /quote said free and
  // the issuer asked for payment anyway.
  if (verdict !== 'ok' || !confirmed) return askToConfirmPayment(deps, accept, schema, binding, quoteLead ? { lead: quoteLead } : {})
  // Option A (review R1): pay only the price the user agreed to, compared on the raw asset (review R2).
  const difference = priceMismatch(confirmed, quoteOf(accept))
  if (difference) {
    return askToConfirmPayment(deps, accept, schema, binding, {
      lead: `the issuer's payment request is not what the user agreed to (${difference}), so nothing was paid. The new price: `,
    })
  }

  let xPayment: string
  try {
    xPayment = await deps.pay(accept)
    // The quote is spent once the payment is signed: from then on money can move, so it is never paid twice. A
    // refusal before that (funds, cap, spending policy) leaves it usable, so the user need not be asked again.
    book.consume(confirmed.quoteId)
  } catch (err) {
    if (err instanceof PaymentReadinessError) {
      return { issued: false, reason: `insufficient funds: ${err.message}`, insufficientFunds: err.shortfall }
    }
    // The signature is the last step before the X-PAYMENT header exists, so a refusal there means no money moved and
    // nothing was issued; what DID happen is the holder signature and the issuer's payment request, neither of which
    // moves money. Everything else still throws, as before.
    const refusal = toPaymentPolicyError(err)
    if (refusal) {
      return {
        issued: false,
        ...policyRefusalFlags(refusal),
        reason: describePolicyRefusal(
          refusal,
          'No credential was issued. The issuer was asked for a payment request, which moves no money.',
        ),
        ...(schema ? { schema } : {}),
      }
    }
    throw err
  }

  // Report the real fee asset: an `accept.asset` is either "ZTX" or a ZTP20 contract
  // address — resolve the latter to its on-chain symbol so the caller isn't shown a
  // raw address (or left to guess). Falls back to the raw string if unresolved.
  // Resolved BEFORE applySettle so the failure path below can name what was already paid.
  const rawAsset = String(accept.asset ?? '')
  const paidAsset = deps.resolveSymbol ? await deps.resolveSymbol(rawAsset) : rawAsset
  const amountPaid = String(accept.maxAmountRequired ?? '')

  let issued
  try {
    issued = await deps.mbi.applySettle({ ...body, paymentId: challenge.paymentId }, xPayment)
  } catch (err) {
    if (err instanceof MbiError) {
      // deps.pay already put the payment on chain above, so funds have moved regardless of the
      // error. Surface what was paid AND the paymentId — MBI's error body carries neither, and
      // the paymentId is the only handle its /status recovery endpoint accepts.
      const paymentAttempted = { asset: paidAsset, amount: amountPaid, paymentId: challenge.paymentId }
      // 4012 means the settle outcome was UNKNOWN, not failed: MBI leaves the row recoverable
      // precisely so we can ask. Giving up here would discard a VC already paid for.
      const recovery =
        err.mbiStatus === MBI_SETTLEMENT_INDETERMINATE && challenge.paymentId
          ? await pollSettlementOutcome(deps, challenge.paymentId)
          : undefined
      return {
        issued: false,
        reason: err.message,
        httpStatus: err.httpStatus,
        ...(schema ? { schema } : {}),
        paymentAttempted,
        ...(recovery ? { recovery } : {}),
      }
    }
    throw err
  }

  const vcPassImagePaths = issued.vcId ? await resolveVcPassImagePaths(deps, issued.vcId) : undefined

  if (deps.cache) {
    await deps.cache.set(opts.templateId, {
      templateId: opts.templateId,
      vc: issued.verifiableCredential,
      vcId: issued.vcId,
      txHash: issued.txHash,
      paidAsset,
      amountPaid,
      issuedAt: new Date().toISOString(),
      validUntil: extractValidUntil(issued.verifiableCredential, opts.expirationDate),
      ...(vcPassImagePaths ? { vcPassImagePaths } : {}),
    })
  }

  return {
    issued: true,
    vcId: issued.vcId,
    vc: issued.verifiableCredential,
    txHash: issued.txHash,
    paidAsset,
    amountPaid,
    ...(schema ? { schema } : {}),
    ...(vcPassImagePaths ? { vcPassImagePaths } : {}),
  }
}
