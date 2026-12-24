/**
 * credential_preflight — one read-only answer to "can this wallet buy this credential, and what
 * will it cost?", assembled before a single application field is collected.
 *
 * Nothing here signs a transaction or moves funds. Every input is either a free chain read or a
 * phase-1 quote, which servers issue without a payment header.
 *
 * The problem it exists for: cost used to be discovered only by attempting to pay, and the two
 * things that can block a payment — the balance and the spending cap — were separate, sequential
 * failures. A user topped up, retried, and only then met the cap. Preflight reports **every**
 * blocker at once, so one round of fixes is enough.
 *
 * What it deliberately does NOT do is claim more certainty than it has. `notChecked` names the
 * things no amount of preflight can settle — chiefly whether the agent name is still free, which
 * myid only decides at issuance. A preflight that implied otherwise would turn a surprising
 * duplicate charge into one the wallet had promised would not happen.
 */

import { agentCertChoice, type AgentCertKind } from './agent-cert-choice.js'
import type { NextStep } from './next-step.js'
import { aiBirthcertRetiredPreflightMessage, type HeldAiBirthcert } from '../retired-ai-birthcert.js'
import { capRaiseHintShort, describePaymentCap, describePolicyGovernedCap, type PaymentCapDescription } from '../payment-guard.js'
import type { TokenBalanceResult } from '../clients/token-balance-client.js'

/** The Verified Agent Cert (myid SSIVC), as opposed to a template-issued credential. */
export const VERIFIED_AGENT_CERT = 'verified_agent_cert'
/** The value's name before the Agent Cert rename. Still accepted everywhere the Verified one is, never advertised. */
export const LEGACY_VERIFIED_AGENT_CERT = 'verified_ai_birthcert'

/** True for the exact Verified Agent Cert credential value, current or legacy. Loose names are agentCertKindOfName's job. */
export function isVerifiedAgentCertCredential(value: unknown): boolean {
  return value === VERIFIED_AGENT_CERT || value === LEGACY_VERIFIED_AGENT_CERT
}

/** Native gas is quoted under this asset code, never a contract address. */
const NATIVE = 'ZTX'

export interface PreflightFee {
  /** Native `ZTX` or a ZTP20 contract address — read it rather than assuming. */
  asset: string
  /** Raw base units, the unit the cap compares in. */
  maxAmountRequired: string
  payTo?: string
  /** Which side pays network gas. Absent when the server quoted no gas model. */
  gasModel?: 'sponsored' | 'self'
  /**
   * The fee in whole tokens with its symbol. When the balance read could not resolve decimals it is
   * the raw count labelled "base units of <symbol>" instead — never a bare number, which would read
   * as whole tokens and overstate the amount by 10^decimals.
   */
  display?: string
  /**
   * Whether MBI will actually charge `maxAmountRequired`.
   *
   * `false` means issuance is currently free: the amount above is indicative — what it WOULD cost
   * if payment were switched back on — and none of the balance, the cap or gas gates it: no payment is
   * made, so no transaction is sent. A missing ZTX balance is then only a note in `notChecked`.
   *
   * ABSENT means unknown (an older MBI deployment without this field) and is treated exactly like
   * chargeable. Reading silence as "free" would under-report a real cost.
   */
  paymentRequired?: boolean
}

/** A valid credential the wallet already holds, as preflight reports it. Names what it is; carries no personal data. */
export interface HeldCredential {
  label: string
  vcId?: string
  validUntil?: string
  /** Verified only: the held one has expired. Not "held" for preflight; a new one replaces it, priced as a replacement. */
  expired?: true
}

export interface PreflightResult {
  credential: string
  /**
   * Set when the wallet already holds a valid copy of this credential. Without `replacing` that stops preflight (nothing
   * is priced and `ready` is false); with it, preflight carries on and this says what would be replaced.
   */
  alreadyHeld?: HeldCredential & { replacing?: true }
  /**
   * Verified only: the wallet holds an expired one, which a new one would replace. Nothing stops on it, and the fee is
   * read as a replacement's (BR-07); request_agent_cert_verification still asks the user before replacing it (BR-13).
   */
  replacesExpired?: { label: string; vcId?: string; validUntil?: string }
  /**
   * Set when nothing valid of this Agent Cert kind is held but an old AI Birthcert of that kind is: it is no longer accepted, so a
   * new one is a first issuance. `message` starts with AI_BIRTHCERT_RETIRED. Nothing else in the result depends on it.
   */
  retiredHeld?: { vcId?: string; message: string }
  /** True only when nothing in `blockers` stands in the way. */
  ready: boolean
  fee?: PreflightFee
  /** The fee asset, plus native ZTX whenever this wallet would pay its own gas. */
  balances: TokenBalanceResult[]
  cap?: PaymentCapDescription
  /** A template's declared attributes, when the credential is template-issued. */
  schema?: { required: string[]; optional: string[] }
  /** Everything standing in the way, together — never one at a time. */
  blockers: string[]
  /** What preflight could not verify, so a clean result is not mistaken for a guarantee. */
  notChecked: string[]
  /** What to do next, as a field. See next-step.ts. */
  nextStep?: NextStep
  /**
   * Verified only: an earlier payment no credential has used up yet. The next request reuses it, so the fee
   * does not gate (`ready` ignores balance and cap) and `note` tells the agent not to ask the user to agree to a fee.
   */
  unusedPayment?: { agentName: string; linkOpen: boolean; settling?: true; note: string }
  /**
   * Present on every Agent Cert result (either kind): what the agent must do when the user did not say Basic or
   * Verified. Guidance only; nothing priced or reported ready depends on it.
   */
  choice?: string
}

export interface PreflightInput {
  /** `VERIFIED_AGENT_CERT`, or a templateId / known template name. */
  credential: string
  /**
   * Only used for the Verified path, and only to satisfy the server — the fee does not depend on
   * it. A caller pricing the credential before the user has chosen a name may omit it, and must not
   * present the placeholder as the name that will be used.
   */
  agentName?: string
  /**
   * Set ONLY when the user has said they want a replacement for the credential they already hold. It is an instruction
   * to the agent like `confirm`, never to be passed on its own judgement; without exactly `true`, a held credential
   * stops preflight.
   */
  replacing?: boolean
}

export interface PreflightDeps {
  /** True when `credential` names the Basic Agent Cert (by name or template id). Optional: absent, only the Verified one is recognised. */
  isBasicAgentCert?: (credential: string) => boolean
  /** Whether the wallet already holds a valid copy of the credential, answered locally. Optional: absent, nothing is checked. */
  findHeld?: (credential: string) => Promise<HeldCredential | undefined>
  /** An old AI Birthcert of this Agent Cert kind the wallet still holds. Optional: absent, nothing is said about one. */
  findRetiredHeld?: (kind: AgentCertKind) => Promise<HeldAiBirthcert | undefined>
  /** `requestAgentCertVerification` with `dryRun`, returning `{ quote }` or `{ error }`. */
  quoteVerified: (input: { agentName: string; dryRun: true; replacing?: true }) => Promise<Record<string, unknown>>
  /** `subscribeAndIssue` with `dryRun`, returning `{ quote, schema? }` or `{ reason }`. */
  quoteTemplate: (templateId: string) => Promise<Record<string, unknown>>
  queryTokenBalance: (token: string) => Promise<TokenBalanceResult>
  caps: Record<string, string> | undefined
  /** True when the owner's spending policy governs the asset, so the default cap is not applied. */
  policyGoverns?: (asset: string) => Promise<boolean>
  /**
   * Verified only: an earlier payment the next request would reuse (`findUnusedVerificationPayment`). Optional:
   * absent, nothing is checked. Throws when it cannot tell.
   */
  findUnusedPayment?: () => Promise<{ agentName: string; linkOpen: boolean; settling?: true } | undefined>
  /**
   * Why this credential cannot be issued at all (a legacy Agent Cert template), or undefined. Asked after the free
   * held-credential check, so "you already have one" still answers, and before anything is priced.
   */
  issuanceRefusal?: (credential: string) => string | undefined
}

/**
 * A name that is obviously provisional. The server rejects a body without one, but the fee is
 * name-independent, so pricing before the user has chosen is legitimate — provided nothing ever
 * shows this string to them or reuses it at issuance.
 */
function placeholderAgentName(): string {
  return `preflight-quote-only-${Date.now()}`
}

export async function credentialPreflight(deps: PreflightDeps, input: PreflightInput): Promise<PreflightResult> {
  const out = await preflightOf(deps, input)
  // Nothing of this kind counted as held: say so when what the wallet still has is an old AI Birthcert, so "none held" is not the
  // whole story. Only improves wording; a failed lookup says nothing.
  if (out.alreadyHeld || out.replacesExpired || !deps.findRetiredHeld) return out
  const kind: AgentCertKind | undefined = isVerifiedAgentCertCredential(input.credential) ? 'verified' : deps.isBasicAgentCert?.(input.credential) ? 'basic' : undefined
  const retired = kind ? await deps.findRetiredHeld(kind).catch(() => undefined) : undefined
  if (!retired) return out
  return { ...out, retiredHeld: { ...(retired.vcId ? { vcId: retired.vcId } : {}), message: aiBirthcertRetiredPreflightMessage(retired) } }
}

async function preflightOf(deps: PreflightDeps, input: PreflightInput): Promise<PreflightResult> {
  const blockers: string[] = []
  const notChecked: string[] = []
  const isVerified = isVerifiedAgentCertCredential(input.credential)
  const kind: AgentCertKind | undefined = isVerified ? 'verified' : deps.isBasicAgentCert?.(input.credential) ? 'basic' : undefined
  const choice = kind ? { choice: agentCertChoice(kind) } : {}

  // FIRST, and free: if the wallet already holds this credential, nothing below matters. The paid call has its own guard
  // against replacing a valid credential, but by then the agent has already walked the user through choosing a name.
  let alreadyHeld: PreflightResult['alreadyHeld']
  let replacesExpired: PreflightResult['replacesExpired']
  if (deps.findHeld) {
    try {
      const found = await deps.findHeld(input.credential)
      if (found?.expired) {
        // Priced as the replacement it would be, so the fee shown is the one the request will ask for.
        const { expired: _expired, ...rest } = found
        replacesExpired = rest
        const until = found.validUntil ? `, expired ${found.validUntil.slice(0, 10)}` : ''
        notChecked.push(
          `This wallet holds an expired ${found.label}${found.vcId ? ` (${found.vcId}${until})` : ''}. A new one replaces it, so the fee ` +
            'below is the price of a replacement. The request itself will stop and ask the user to agree to replacing it, naming it.',
        )
      } else if (found) {
        const replacing = input.replacing === true
        alreadyHeld = { ...found, ...(replacing ? { replacing: true as const } : {}) }
        if (!replacing) {
          const until = found.validUntil ? ` (valid until ${found.validUntil.slice(0, 10)})` : ''
          return {
            credential: input.credential,
            ready: false,
            alreadyHeld,
            balances: [],
            blockers: [
              `This wallet already holds a valid ${found.label}${until}${found.vcId ? `, ${found.vcId}` : ''}. Tell the user, and do not start another: ` +
                `a new one would REPLACE it (the wallet keeps one per template) and costs the fee. Only if the user explicitly says they want a ` +
                `replacement, run this check again with replacing: true.`,
            ],
            notChecked: [],
            nextStep: 'tell_user_already_held',
            ...choice,
          }
        }
      } else {
        notChecked.push(
          'Preflight only looks at credentials this wallet has already saved. A credential that was paid for and issued but not yet collected with ' +
            'check_agent_cert_verification would not show here.',
        )
      }
    } catch (e) {
      // Never "nothing is held": the lookup failing says nothing about what the wallet holds.
      notChecked.push(
        `Whether this wallet already holds one could not be checked (${e instanceof Error ? e.message : String(e)}), so do not assume it does not.`,
      )
    }
  }

  // Not issuable at all: say so instead of pricing it, so nothing (not even a quote) is asked of the issuer.
  const refusal = deps.issuanceRefusal?.(input.credential)
  if (refusal) {
    return {
      credential: input.credential,
      ready: false,
      ...(alreadyHeld ? { alreadyHeld } : {}),
      ...(replacesExpired ? { replacesExpired } : {}),
      balances: [],
      blockers: [refusal],
      notChecked,
      nextStep: 'follow_message',
      ...choice,
    }
  }

  // Verified only. Checked before the price so that the price, when shown, is not read as what the next link costs.
  let unusedPayment: PreflightResult['unusedPayment']
  if (isVerified && deps.findUnusedPayment) {
    try {
      const found = await deps.findUnusedPayment()
      if (found) {
        unusedPayment = { ...found, note: unusedPaymentNote(found) }
        notChecked.push(
          'Whether the service still accepts the earlier payment. If it refuses the earlier payment, request_agent_cert_verification ' +
            'says so and pays nothing; a new link would then cost the fee again, and the user must agree to that first.',
        )
      }
    } catch (e) {
      notChecked.push(
        `Whether an earlier payment could be reused could not be checked (${e instanceof Error ? e.message : String(e)}), so the fee below is ` +
          'what a new link would cost if there is none.',
      )
    }
  }

  const quoted = isVerified
    ? await deps.quoteVerified({
        agentName: input.agentName?.trim() || placeholderAgentName(),
        dryRun: true,
        // The price of a replacement is asked for as one, and only when there is a held cert to replace.
        ...(alreadyHeld?.replacing || replacesExpired ? { replacing: true as const } : {}),
      })
    : await deps.quoteTemplate(input.credential)

  const quote = quoted.quote as
    | { asset?: string; maxAmountRequired?: string; payTo?: string; gasModel?: string; paymentRequired?: boolean }
    | undefined
  const schema = quoted.schema as PreflightResult['schema'] | undefined

  if (!quote) {
    // A quote is free, so failing to get one is a real blocker rather than a reason to guess a price.
    const why = String(quoted.error ?? quoted.reason ?? 'the price could not be read')
    // Unless the next link reuses an earlier payment: then no price is charged, so it cannot block (review R1).
    if (unusedPayment) {
      return {
        credential: input.credential,
        ready: true,
        balances: [],
        unusedPayment,
        ...(replacesExpired ? { replacesExpired } : {}),
        nextStep: 'confirm_kind_then_collect_details',
        blockers: [],
        notChecked: [
          ...notChecked,
          `The price could not be read (${why}). It only matters if the earlier payment is refused.`,
          ...uncheckable(isVerified),
        ],
        ...choice,
      }
    }
    return {
      credential: input.credential,
      ready: false,
      balances: [],
      ...(alreadyHeld ? { alreadyHeld } : {}),
      ...(replacesExpired ? { replacesExpired } : {}),
      ...(schema ? { schema } : {}),
      blockers: [`Could not price this credential: ${why}`],
      notChecked: [...notChecked, ...uncheckable(isVerified)],
      nextStep: 'resolve_blockers',
      ...choice,
    }
  }

  const asset = String(quote.asset ?? '')
  const requiredRaw = String(quote.maxAmountRequired ?? '0')
  const gasModel = quote.gasModel === 'sponsored' || quote.gasModel === 'self' ? quote.gasModel : undefined

  // Native gas is only this wallet's problem when it self-pays. Asking for it under sponsorship
  // would report a blocker the paymaster is about to cover — which is what sponsorship is for.
  const selfPaysGas = gasModel !== 'sponsored'
  const wanted = asset === NATIVE || !selfPaysGas ? [asset] : [asset, NATIVE]

  // Independent reads — run concurrently so the user gets every blocker in one round trip,
  // not the fee balance now and the gas balance only after that resolves.
  //
  // `queryTokenBalance` is contracted to report failure as `{ error }` rather than throwing, which
  // is what makes Promise.all safe here: with a throwing implementation it would surface whichever
  // read rejected first instead of the fee asset's error specifically, and reject the whole
  // preflight rather than reporting a partial answer. If that contract ever loosens, this needs
  // allSettled.
  const balances: TokenBalanceResult[] = await Promise.all(wanted.map((token) => deps.queryTokenBalance(token)))

  // MBI reports free-vs-paid separately from the amount: in free mode `accepts[]` still
  // carries a full price nobody will be charged. Gating on that price sends the user to fund a
  // credential this same call already knows is free — which happened live in practice, a real
  // top-up that was never spent. Strictly `=== false`: an absent flag is an older MBI without this field,
  // i.e. unknown, and unknown must keep behaving as chargeable rather than be read as free.
  const isFree = quote.paymentRequired === false
  // Neither the balance nor the cap can stand in the way of a payment that will not be made.
  const noPaymentDue = isFree || unusedPayment !== undefined

  const feeBalance = balances[0]
  if ('error' in feeBalance) {
    // Worth reporting even when free: the same read backs the gas check and the `display` amount,
    // and a silent failure there would make a clean result look better verified than it is.
    blockers.push(`Could not read the ${asset} balance (${feeBalance.error}) — retry before paying.`)
  } else if (!noPaymentDue && BigInt(feeBalance.balance) < BigInt(requiredRaw)) {
    blockers.push(`Not enough ${feeBalance.token}: the fee is ${renderAmount(requiredRaw, feeBalance)}, the balance is ${renderAmount(feeBalance.balance, feeBalance)}.`)
  }

  // Gas is separate from the fee, but it is only spent when a transaction is sent, and a free issuance
  // sends none. So it blocks only a chargeable credential; on a free one it is a note, for the case where
  // payment is switched back on before the apply (see `uncheckable`).
  const gasNotes: string[] = []
  if (selfPaysGas && asset !== NATIVE) {
    const gas = balances[1]
    if (gas && 'error' in gas) {
      const msg = `Could not read the ZTX balance (${gas.error}) — ZTX pays network gas and is separate from the fee.`
      if (isFree) gasNotes.push(`${msg} Issuance is free right now, so none is needed unless it becomes chargeable.`)
      else if (unusedPayment) gasNotes.push(`${msg} The next link reuses an earlier payment, so none is needed for it.`)
      else blockers.push(msg)
    } else if (gas && BigInt(gas.balance) === 0n) {
      if (isFree) {
        gasNotes.push(
          'This wallet holds no ZTX. Issuance is free right now, so no payment is made and no gas is needed; if it becomes chargeable and this wallet pays its own gas, it will need ZTX.',
        )
      } else if (unusedPayment) {
        gasNotes.push('This wallet holds no ZTX. The next link reuses an earlier payment, so no transaction is sent and no gas is needed for it.')
      } else {
        blockers.push(`No ZTX for network gas. ZTX is separate from the ${feeBalance.token ?? asset} fee and is needed for every transaction.`)
      }
    }
  }

  // The cap limits what may be SPENT, so it cannot stand in the way of spending nothing. Still
  // described in the result (headroom is worth seeing) — it just raises no blocker when free.
  const cap =
    deps.policyGoverns && (await deps.policyGoverns(asset))
      ? describePolicyGovernedCap(asset)
      : describePaymentCap(asset, requiredRaw, deps.caps)
  if (!cap.wouldPass && !noPaymentDue) blockers.push(renderCapBlocker(cap, requiredRaw, feeBalance))

  return {
    credential: input.credential,
    ready: blockers.length === 0,
    fee: {
      asset,
      maxAmountRequired: requiredRaw,
      ...(quote.payTo ? { payTo: String(quote.payTo) } : {}),
      ...(gasModel ? { gasModel } : {}),
      ...('error' in feeBalance ? {} : { display: renderAmount(requiredRaw, feeBalance) }),
      ...(quote.paymentRequired === undefined ? {} : { paymentRequired: quote.paymentRequired }),
    },
    balances,
    cap,
    ...(alreadyHeld ? { alreadyHeld } : {}),
    ...(replacesExpired ? { replacesExpired } : {}),
    ...(unusedPayment ? { unusedPayment } : {}),
    ...(schema ? { schema } : {}),
    blockers,
    notChecked: [...notChecked, ...gasNotes, ...uncheckable(isVerified, isFree)],
    // An Agent Cert carries the `choice` question; a bare collect_details made weaker models skip it (review R1).
    nextStep: blockers.length > 0 ? 'resolve_blockers' : kind ? 'confirm_kind_then_collect_details' : 'collect_details',
    ...choice,
  }
}

/** What the agent is told about an earlier payment the next link reuses. Verdict first, so a summary keeps it. */
function unusedPaymentNote(found: { agentName: string; linkOpen: boolean; settling?: true }): string {
  if (found.settling) {
    return (
      'No new payment is needed for the next verification link: an earlier payment is still being settled, and ' +
      'request_agent_cert_verification follows that payment rather than paying again. Do not ask the user to agree to a fee ' +
      'for it. Its outcome is not known yet, so do not tell the user it succeeded; call check_agent_cert_verification to ' +
      `follow it (it was for the name "${found.agentName}").`
    )
  }
  const head =
    'No new payment is needed for the next verification link: an earlier payment has not been used yet (it is only used up once ' +
    'the credential is issued), and request_agent_cert_verification reuses it. Do not ask the user to agree to a fee for it, and do ' +
    'not count it as another payment. The fee below is what a link costs when there is no earlier payment.'
  return found.linkOpen
    ? `${head} Its link is still open: calling with the same name, "${found.agentName}", hands back that same link, and a different ` +
        'name is refused until it ends.'
    : `${head} Its link has ended, so the next link can use any name the user chooses.`
}

/**
 * Render a raw amount using the decimals the balance read already resolved. When decimals could not
 * be read the amount cannot be shown as whole tokens, so it is labelled as base units rather than
 * returned bare: a bare count beside a ticker reads as whole tokens and is off by 10^decimals.
 */
export function renderAmount(raw: string, balance: TokenBalanceResult): string {
  if ('error' in balance) return raw
  if (balance.decimals === null) return `${raw} base units of ${balance.token}`
  const d = BigInt(10) ** BigInt(balance.decimals)
  const whole = BigInt(raw) / d
  const frac = (BigInt(raw) % d).toString().padStart(balance.decimals, '0').replace(/0+$/, '')
  return `${whole}${frac ? `.${frac}` : ''} ${balance.token}`
}

/**
 * `feeBalance` came from a query FOR `cap.asset` (`requiredRaw`'s asset), so its `decimals`/`token`
 * apply equally to `cap.capRaw` — same asset, just a different raw amount. Rendering both through
 * it (like the balance blocker above) is what keeps this message consistent with the rest of
 * preflight's output — reported live: a caller relaying "the fee is 1 JMYR, wallet holds 0 JMYR"
 * alongside "issuance requires 1,000,000" (this function, unrendered) had no way to tell that
 * second number was already the same unit, not a distinct raw count needing its own conversion.
 */
export function renderCapBlocker(cap: PaymentCapDescription, requiredRaw: string, feeBalance: TokenBalanceResult): string {
  const requiredHuman = renderAmount(requiredRaw, feeBalance)
  const hint = capRaiseHintShort(cap.asset)
  if (cap.capRaw === null) {
    return `No spending limit applies to ${cap.asset}, and limits are configured — so this payment would be refused. Set a limit keyed by "${cap.asset}". ${hint}`
  }
  const capHuman = renderAmount(cap.capRaw, feeBalance)
  const misKeyed = cap.matchedKey !== cap.asset
  return misKeyed
    ? `The spending limit that applies is ${capHuman} (from the "*" fallback — no limit is set for ${cap.asset}), and this needs ${requiredHuman}. ${hint}`
    : `The spending limit for ${cap.asset} is ${capHuman}, and this needs ${requiredHuman}. ${hint}`
}

/**
 * Stated on every result, success included. A preflight that reported only problems would let a
 * clean answer read as a guarantee.
 */
function uncheckable(isVerified: boolean, isFree = false): string[] {
  const items = [
    'Whether the wallet address is activated on chain — a never-funded address fails differently from a low balance.',
  ]
  if (isVerified) {
    items.unshift(
      'Whether the agent name is still free. myid checks uniqueness at issuance, not now, so a name in use still prices normally and is only refused at issuance, which is after the fee when there is one.',
    )
  }
  // `paymentRequired` is a service-wide MBI setting, not a property of this
  // template, and suppressing the balance and cap blockers on it is what lets preflight return
  // `ready: true` for a wallet holding nothing. If payment is switched back on between this quote
  // and the apply, that answer was wrong and the user finds out at issuance. The suppression is
  // still right — the whole point of this design is to stop treating a nominal price as a
  // charge — but this is exactly the kind of caveat `notChecked` exists to carry.
  if (isFree) {
    items.unshift(
      'Whether issuance is still free at apply time — whether the service charges is a service-wide setting and can change between this quote and issuance.',
    )
  }
  return items
}
