/**
 * payAndFetch — x402 pay-per-use orchestrator.
 *
 * Thin, testable seam over an injected x402 payer: fetch a URL, auto-pay on 402,
 * return the body. The real `payer` is wired in index.ts from
 * x402-zetrix-client — `createX402Fetch` / `PaymentEngine.pay(…, signerFn)` with a
 * Wallet-BE signer (self-pay via Wallet BE HSM). Keeping it injected here
 * means the orchestrator unit-tests without a live node or signer.
 */

import { PaymentReadinessError, type PaymentShortfall } from '../payment-readiness.js'
import { describePolicyRefusal, policyRefusalFlags, toPaymentPolicyError } from '../policy-refusal.js'
import type { PayRequirement } from '../clients/mbi-client.js'
import { formatHumanAmount, type TokenInfo } from '../clients/token-info-client.js'
import { ProveRefusal } from './prove-refusal.js'
import { createGuardedFetch, isDestinationRefusal, isRedirect, type LookupAll } from '../fetch-guard.js'

export interface PayRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
}

export interface PayResult {
  status: number
  body: string
  paymentMade: boolean
  amountPaid: string
  amountPaidHuman: string
  asset: string
  /** Set instead of paying when the wallet lacks funds for gas or the resource payment. See payment-readiness.ts. */
  insufficientFunds?: PaymentShortfall
  /**
   * Wallet BE refused to sign the payment because the owner's spending policy DENIED it. A decision, not a failure:
   * retrying will not help. Nothing was signed or paid. See policy-refusal.ts.
   */
  policyDenied?: true
  /**
   * Wallet BE could not complete the policy check, so it refused to sign and nothing was paid. Transient: trying
   * again shortly is right.
   */
  policyCheckUnavailable?: true
  /**
   * Set with `policyDenied` / `policyCheckUnavailable`, or after a payment whose answer was a redirect that was not followed
   * (see PayOptions): what happened and what to do, in words.
   */
  reason?: string
}

export interface PayOptions {
  /**
   * The URL was checked against a Registry service's verified endpoints, so a redirect must not take the request (or the
   * payment) to an address that was not checked. A redirect on the first request is refused before anything is paid; one on
   * the paid retry is not followed and is reported with the payment.
   */
  noRedirects?: boolean
}

export type PayFetch = (req: PayRequest, opts?: PayOptions) => Promise<PayResult>

export function payAndFetch(payer: PayFetch, req: PayRequest, opts?: PayOptions): Promise<PayResult> {
  return opts ? payer(req, opts) : payer(req)
}

export interface PayerDeps {
  /** Builds the X-PAYMENT header for one accept — the capped payer. Signing happens inside it. */
  pay: (accept: PayRequirement) => Promise<string>
  /**
   * The real token symbol and decimals for an `asset` (a ZTP20 contract address, or "ZTX"), for the result. Must not throw:
   * an unreadable token comes back with `decimalsReadable: false` (see token-info-client.ts `resolveAssetInfo`).
   */
  resolveAsset: (asset: string) => Promise<TokenInfo>
  fetchFn: typeof fetch
  /**
   * Resolves a host name to every address it has (`dns.promises.lookup(name, { all: true })`). Every request and redirect
   * hop is checked against it before it is sent, so the URL cannot lead to this machine or a private address.
   */
  lookup: LookupAll
  /**
   * Returns a reason to refuse this URL outright, or undefined. Used to keep `pay_and_fetch` from paying the policy-write
   * service, whose fee is only to be paid through `write_policy` after a person has confirmed. Best effort: a URL
   * the prefix check does not recognise is not refused. The destination check (fetch-guard.ts) runs after it either way.
   */
  refuseUrl?: (url: string) => string | undefined
}

/**
 * The refusal for a URL under the policy-write service's paid paths, or undefined. Case-insensitive on the whole URL, and
 * tolerant of a trailing slash on the configured base. Not a security boundary on its own (a redirect or a different host
 * name for the same service is not caught).
 */
export function policyWriteUrlRefusal(policyWriteUrl: string | undefined): (url: string) => string | undefined {
  if (!policyWriteUrl) return () => undefined
  const prefix = `${policyWriteUrl.replace(/\/+$/, '').toLowerCase()}/pay/policy/`
  return (url) =>
    String(url).trim().toLowerCase().startsWith(prefix)
      ? 'pay_and_fetch does not pay the policy-write service. A policy is a spending limit: use write_policy, which asks the user to confirm.'
      : undefined
}

/**
 * pay_and_fetch: fetch → on 402, pay → retry.
 *
 * A refusal to sign is reported as a RESULT, like insufficient funds, and not thrown: it arrives at the signature,
 * which is the last step before the X-PAYMENT header exists, so the wallet sent one unpaid request and paid nothing
 * — and which of the two kinds it is (a decision, or a check that could not complete) decides whether trying again
 * can help. Every other failure still throws, as before.
 *
 * Every request, and every redirect hop, goes through the destination check (fetch-guard.ts): https only, and never this
 * machine or a private address. A refusal before the payment throws DESTINATION_NOT_ALLOWED with nothing fetched or
 * paid; one on a redirect after the payment was sent is reported with the payment, like a redirect under noRedirects.
 */
export function createPayer(deps: PayerDeps): PayFetch {
  const guardedFetch = createGuardedFetch({ fetchFn: deps.fetchFn, lookup: deps.lookup })
  return async (req, opts) => {
    const refusal = deps.refuseUrl?.(req.url)
    if (refusal) throw new Error(refusal)
    const followRedirects = !opts?.noRedirects
    const init: RequestInit = { method: req.method ?? 'GET', headers: req.headers, body: req.body }
    const res = await guardedFetch(req.url, init, { followRedirects })
    if (opts?.noRedirects && isRedirect(res)) {
      throw new ProveRefusal(
        'ENDPOINT_NOT_VERIFIED',
        'The verified URL answered with a redirect to another address, and the wallet does not follow redirects for a Registry service. Do not call the other address. Nothing was paid.',
        'stop',
      )
    }
    if (res.status !== 402) {
      return { status: res.status, body: await res.text(), paymentMade: false, amountPaid: '', amountPaidHuman: '', asset: '' }
    }
    const parsed = (await res.json()) as { accepts?: PayRequirement[] }
    const accept = parsed.accepts?.[0]
    if (!accept) throw new Error('pay_and_fetch: 402 had no accepts[]')
    let xPayment: string
    try {
      xPayment = await deps.pay(accept)
    } catch (err) {
      if (err instanceof PaymentReadinessError) {
        return { status: 402, body: '', paymentMade: false, amountPaid: '', amountPaidHuman: '', asset: '', insufficientFunds: err.shortfall }
      }
      const refusal = toPaymentPolicyError(err)
      if (refusal) {
        return {
          status: 402, body: '', paymentMade: false, amountPaid: '', amountPaidHuman: '', asset: '',
          ...policyRefusalFlags(refusal),
          reason: describePolicyRefusal(refusal, 'The URL asked for payment and the wallet did not pay it.'),
        }
      }
      throw err
    }
    let retry: Response | undefined
    let redirectRefusal: string | undefined
    try {
      retry = await guardedFetch(req.url, { ...init, headers: { ...(req.headers ?? {}), 'x-payment': xPayment } }, { followRedirects })
    } catch (err) {
      // Refused before the paid request went out (the name now resolves somewhere else): the signed payment never left the
      // wallet, so this is the same refusal as on the first request. Refused at a redirect AFTER the paid request was sent:
      // the server has the payment, so report it with the payment rather than throwing it away.
      if (!isDestinationRefusal(err)) throw err
      if (err.requestsSent === 0) {
        throw new ProveRefusal('DESTINATION_NOT_ALLOWED', `${err.why} The paid request was not sent, so nothing was paid.`, 'stop')
      }
      redirectRefusal = err.why
    }
    // Report the real token symbol (resolved from the ZTP20 contract's contractInfo),
    // not the raw contract address the 402 challenge carries in `asset`.
    const info = await deps.resolveAsset(String(accept.asset ?? ''))
    const amountPaid = String(accept.maxAmountRequired ?? '')
    const paid = { paymentMade: true, amountPaid, amountPaidHuman: humanAmountPaid(amountPaid, info), asset: info.symbol }
    if (retry === undefined) {
      return {
        status: 0, body: '', ...paid,
        reason: `The payment was sent to the URL, which then redirected. ${redirectRefusal} The wallet did not call that address: do not call it, and tell the owner.`,
      }
    }
    if (opts?.noRedirects && isRedirect(retry)) {
      return {
        status: retry.status, body: '', ...paid,
        reason: 'The payment was sent to the verified URL, which then answered with a redirect to another address. The wallet did not follow it: do not call the other address, and tell the owner.',
      }
    }
    return { status: retry.status, body: await retry.text(), ...paid }
  }
}

/**
 * The amount paid as the user would read it: whole tokens with the symbol ("0.0001 JMYR"), the same rendering as
 * wallet_status's `display`. When the token's decimals cannot be read, the raw count is labelled as base units rather
 * than shown bare, since a bare count beside a ticker reads as whole tokens. Never empty after a payment.
 */
export function humanAmountPaid(raw: string, info: TokenInfo): string {
  const label = info.symbol || '(unknown asset)'
  if (!info.decimalsReadable) return `${raw} base units of ${label}`
  return `${formatHumanAmount(raw, info.decimals)} ${label}`
}
