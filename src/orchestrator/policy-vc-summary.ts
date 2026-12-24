/**
 * What the owner is shown before a PolicyVC is issued, and the id that binds their yes to exactly those choices.
 * Pure: no I/O. The card's descriptions are written by the service, so they are cleaned before they reach the owner.
 */
import { createHash } from 'node:crypto'
import { canonicalizeJson } from '../canonical-json.js'
import { POLICY_TIERS, type CardPolicy, type CardTool, type HeldTool, type OwnerSetting, type PolicyTier } from '../card-policy.js'
import { boundText } from '../clients/policy-vocabulary-client.js'

const MAX_TEXT = 300

/** Untrusted card text as it may be shown: one line, no control characters, no backticks, at most 300 characters. */
function clean(text: string): string {
  return boundText(text.replace(/`/g, ''), MAX_TEXT)
}

/** Binds a yes to this service, card version, set of choices, held PolicyVC and owner. */
export function policyConfirmId(input: {
  serviceDid: string
  templateDid: string
  serviceVersion: string
  tools: readonly HeldTool[]
  heldVcId: string | null
  ownerDid: string
}): string {
  const tools = [...input.tools].sort((a, b) => (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0))
  return createHash('sha256').update(canonicalizeJson({ ...input, tools }), 'utf8').digest('hex').slice(0, 16)
}

export interface PolicySummary {
  byTier: Array<{ tier: PolicyTier; enabled: Array<{ tool: string; settings: string[] }>; notEnabled: string[] }>
  notes: string[]
  effect: string
}

function settingValue(setting: OwnerSetting, value: unknown): string {
  if (Array.isArray(value)) return clean(value.map((v) => String(v)).join(', '))
  const text = clean(String(value))
  return setting.kind === 'number' && setting.currency ? `${text} ${clean(setting.currency)}` : text
}

function settingLines(cardTool: CardTool | undefined, held: HeldTool): string[] {
  const lines: string[] = []
  for (const setting of cardTool?.ownerSettings ?? []) {
    if (!(setting.key in held.policy)) continue
    lines.push(`${clean(setting.description)}: ${settingValue(setting, held.policy[setting.key])}`)
  }
  return lines
}

export function summarizePolicyChoices(card: CardPolicy, tools: readonly HeldTool[], replacing: boolean): PolicySummary {
  const cardTools = new Map(card.tools.map((t) => [t.tool, t]))
  const byTier: PolicySummary['byTier'] = []
  const notes: string[] = []
  for (const tier of POLICY_TIERS) {
    const inTier = tools.filter((t) => t.tier === tier)
    if (inTier.length === 0) continue
    const enabled: PolicySummary['byTier'][number]['enabled'] = []
    const notEnabled: string[] = []
    for (const held of inTier) {
      if (!held.enable) {
        notEnabled.push(held.tool)
        continue
      }
      const cardTool = cardTools.get(held.tool)
      enabled.push({ tool: held.tool, settings: settingLines(cardTool, held) })
      if (tier === '4') notes.push(`${held.tool} asks the owner on every call`)
      if (tier === '3' || tier === '4') {
        const hasLimit = (cardTool?.ownerSettings ?? []).some((s) => s.kind === 'number' && s.currency !== undefined)
        if (!hasLimit) notes.push(`${held.tool} has no owner amount limit`)
      }
    }
    byTier.push({ tier, enabled, notEnabled })
  }
  const effect = replacing
    ? 'The current PolicyVC is revoked first; the service cannot be used until the new one is issued.'
    : 'A PolicyVC is issued with these choices.'
  return { byTier, notes, effect }
}
