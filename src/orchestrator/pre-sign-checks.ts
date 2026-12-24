/**
 * What the owner's PolicyVC must allow before the wallet signs an x401 version 2 answer, and the Tier 4 question.
 *
 * The gateway and the service read the PolicyVC too, but the wallet does not sign for a call the owner has not allowed:
 * - the PolicyVC for this service is held and in date (Tier 1 to 4 always; Tier 0 only when one is held, since a Basic
 *   agent has none and an owner who set nothing has only the public Tier 0 tools);
 * - it enables the called tool at the tier the card lists it under, with the endpoint the card lists;
 * - it holds a valid value for every owner setting the card gives that tool.
 * The PolicyVC is compared with the current card the way `untilReview` does (BR-17): until the owner reviews a changed
 * service, the old PolicyVC applies, so a new or re-tiered tool stays off and a tool whose endpoint or settings changed is
 * not called.
 *
 * A Tier 4 call is asked of the owner on every call. The question is bound to the challenge, so a yes is never kept for a
 * later call.
 *
 * A card with no `zetrix.policy` (from before the registry carried one), or one that cannot be read, is refused: the
 * wallet cannot tell what the owner allowed.
 */
import type { CallAmount } from 'x401-zetrix-client'
import { parsePolicyVcTerms, untilReview, type CardPolicyRead, type HeldPolicyVc } from '../card-policy.js'
import { claimRootOf } from '../claim-root.js'
import { PolicyVcStoreError, type PolicyVcStore } from '../clients/policy-vc-store.js'
import { extractValidUntil, isVcValid } from '../clients/vc-cache.js'
import { ProveRefusal, type ProveRefusalCode } from './prove-refusal.js'

export interface PreSignInput {
  /** The challenge's tier. The x401 client has already checked it is the tier the card lists the tool under. */
  tier: number
  tool: string
  /** The card's `zetrix.policy` as the registry client read it; null when the card has none. */
  policy: CardPolicyRead | null
  serviceDid: string
  policyVcs?: PolicyVcStore
  now: Date
}

const refuse = (code: ProveRefusalCode, message: string) => new ProveRefusal(code, message, 'stop')

const SET_UP = 'Show the owner the permissions with get_service_policy and let them choose with set_service_policy.'

/** The held PolicyVC's terms: from the credential itself, else the copy the wallet kept when it was issued. */
function termsOf(held: { vc: unknown; terms?: HeldPolicyVc }): HeldPolicyVc | undefined {
  const root = claimRootOf(held.vc)
  const read = root ? parsePolicyVcTerms(root.claims) : undefined
  if (read?.ok) return read.terms
  return held.terms && Array.isArray(held.terms.tools) ? held.terms : undefined
}

/** Refuses, with a code that says what the owner must do, unless the owner's PolicyVC allows this call. Reads only. */
export async function checkPolicyBeforeSigning(input: PreSignInput): Promise<void> {
  const { tool, tier } = input
  if (input.policy === null) {
    throw refuse(
      'SERVICE_POLICY_MISSING',
      "The service's Registry card lists no tool permissions, so the wallet cannot check what the owner allowed. Nothing was sent. Tell the owner; the service must publish its tool permissions first.",
    )
  }
  if (!input.policy.ok) {
    throw refuse('SERVICE_POLICY_UNREADABLE', "The tool permissions on the service's Registry card cannot be read, so the wallet cannot check what the owner allowed. Nothing was sent. Tell the owner.")
  }
  const card = input.policy.policy
  const onCard = card.tools.find((t) => t.tool === tool)
  if (!onCard || onCard.tier === 'recovery') {
    throw refuse('SERVICE_NOT_LISTED', "The service's card does not list this tool for agents, so it must not be called. Nothing was sent.")
  }

  let held
  try {
    held = (await input.policyVcs?.findHeld(input.serviceDid))?.held
  } catch (err) {
    if (err instanceof PolicyVcStoreError) throw refuse('CREDENTIAL_UNREADABLE', `${err.message} Nothing was sent. Tell the owner.`)
    throw err
  }
  if (!held) {
    if (tier === 0) return
    throw refuse('POLICY_VC_NOT_HELD', `The owner has not set this service's permissions (no PolicyVC is held), so ${tool} may not be called. Nothing was sent. ${SET_UP}`)
  }
  if (!isVcValid(held, input.now) || !isVcValid({ validUntil: extractValidUntil(held.vc) }, input.now)) {
    throw refuse('POLICY_VC_EXPIRED', `The owner's PolicyVC for this service has expired, so nothing was sent. ${SET_UP} A new one is issued when they confirm.`)
  }
  const terms = termsOf(held)
  if (!terms || terms.serviceDid !== input.serviceDid) {
    throw refuse('CREDENTIAL_UNREADABLE', "The wallet cannot read the owner's choices in the PolicyVC it holds for this service, so nothing was sent. Tell the owner; it may need to be set again with set_service_policy.")
  }

  const allowed = untilReview(card, terms)
  if (allowed.enabled.includes(tool)) return
  const off = allowed.notEnabled.find((t) => t.tool === tool)
  if (off?.reason === 'not_enabled') {
    throw refuse('TOOL_NOT_ENABLED', `The owner has not enabled ${tool} for this service, so nothing was sent. Do not call it. If the owner wants it, ${SET_UP}`)
  }
  const blocked = allowed.blocked.find((t) => t.tool === tool)
  if (blocked?.reason === 'setting_without_value') {
    throw refuse(
      'OWNER_SETTINGS_MISSING',
      `${tool} is enabled, but the owner's PolicyVC has no valid value for: ${blocked.keys.join(', ')}. Nothing was sent. ${SET_UP}`,
    )
  }
  // A tool added or re-tiered since the PolicyVC, or one whose endpoint changed: off until the owner reviews.
  throw refuse('POLICY_REVIEW_NEEDED', `The service changed ${tool} since the owner set its permissions, so it stays off until the owner reviews them. Nothing was sent. ${SET_UP}`)
}

export interface CallToApprove {
  tool: string
  tier: 4
  amount?: CallAmount
  destination?: string
}

/** A Tier 4 call always needs the owner's yes; other tiers need none. */
export function callToApprove(tier: number, call: { tool: string; amount?: CallAmount; destination?: string }): CallToApprove | undefined {
  if (tier !== 4) return undefined
  return { tool: call.tool, tier: 4, ...(call.amount !== undefined ? { amount: call.amount } : {}), ...(call.destination !== undefined ? { destination: call.destination } : {}) }
}

/** What binds a yes to this call, besides the challenge. */
export function approvalMaterial(call: CallToApprove): string {
  return JSON.stringify(['tier4', call.tool, call.amount ?? null, call.destination ?? null])
}

const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f"`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100)

/**
 * The question for a Tier 4 call, word for word. `sharing` is the list of personal details the service also asks to see
 * (as the disclosure question words it), when it asks for any.
 */
export function approvalQuestion(serviceName: string, call: CallToApprove, sharing?: string): string {
  const amount = call.amount && 'value' in call.amount ? ` for ${clean(call.amount.value)} ${clean(call.amount.currency)}` : ''
  const to = call.destination !== undefined ? ` to ${clean(call.destination)}` : ''
  const ask = `"${serviceName}" asks your agent to run ${clean(call.tool)}${amount}${to}. This kind of call needs your yes every time.`
  return sharing
    ? `${ask} It also asks to see ${sharing}. Do you approve this call and sharing these details? (yes or no)`
    : `${ask} Do you approve this call? (yes or no)`
}
