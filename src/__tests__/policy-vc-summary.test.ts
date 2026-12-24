import { describe, it, expect } from 'vitest'
import { policyConfirmId, summarizePolicyChoices } from '../orchestrator/policy-vc-summary'
import type { CardPolicy, HeldTool } from '../card-policy'

const card: CardPolicy = {
  templateDid: 'did:zid:template',
  serviceVersion: '1.0.0',
  tools: [
    { tool: 'read_balance', tier: '1', endpoint: '/balance', description: 'Reads the balance', ownerSettings: [] },
    {
      tool: 'send_money',
      tier: '3',
      endpoint: '/send',
      description: 'Sends money',
      ownerSettings: [
        { key: 'maxAmount', description: 'Largest single payment', kind: 'number', currency: 'MYR' },
        { key: 'payees', description: 'Allowed payees', kind: 'textList' },
      ],
    },
    {
      tool: 'close_account',
      tier: '4',
      endpoint: '/close',
      description: 'Closes the account',
      ownerSettings: [{ key: 'reason', description: 'Reason `shown`\u0007', kind: 'text' }],
    },
    { tool: 'wire_out', tier: '3', endpoint: '/wire', description: 'Wires out', ownerSettings: [] },
  ],
}

const tools: HeldTool[] = [
  { tool: 'read_balance', tier: '1', endpoint: '/balance', enable: true, policy: {} },
  { tool: 'send_money', tier: '3', endpoint: '/send', enable: true, policy: { maxAmount: 500, payees: ['a', 'b'] } },
  { tool: 'close_account', tier: '4', endpoint: '/close', enable: true, policy: { reason: 'x' } },
  { tool: 'wire_out', tier: '3', endpoint: '/wire', enable: false, policy: {} },
]

const base = { serviceDid: 'did:zid:svc', templateDid: 'did:zid:t', serviceVersion: '1.0.0', tools, heldVcId: null, ownerDid: 'did:zid:o' }

describe('policyConfirmId', () => {
  it('is 16 hex chars', () => {
    expect(policyConfirmId(base)).toMatch(/^[0-9a-f]{16}$/)
  })
  it('is stable under tool order', () => {
    expect(policyConfirmId({ ...base, tools: [...tools].reverse() })).toBe(policyConfirmId(base))
  })
  it('changes with the card version, the choices, the held vcId and the ownerDid', () => {
    const id = policyConfirmId(base)
    const changed = [
      { ...base, serviceVersion: '1.0.1' },
      { ...base, tools: tools.map((t) => (t.tool === 'wire_out' ? { ...t, enable: true } : t)) },
      { ...base, tools: tools.map((t) => (t.tool === 'send_money' ? { ...t, policy: { maxAmount: 501, payees: ['a', 'b'] } } : t)) },
      { ...base, heldVcId: 'vc1' },
      { ...base, ownerDid: 'did:zid:other' },
    ].map(policyConfirmId)
    for (const c of changed) expect(c).not.toBe(id)
    expect(new Set(changed).size).toBe(changed.length)
  })
})

describe('summarizePolicyChoices', () => {
  it('lists enabled tools with values, then not enabled, by tier', () => {
    const s = summarizePolicyChoices(card, tools, false)
    expect(s.byTier.map((t) => t.tier)).toEqual(['1', '3', '4'])
    const t3 = s.byTier.find((t) => t.tier === '3')!
    expect(t3.enabled).toEqual([
      { tool: 'send_money', settings: ['Largest single payment: 500 MYR', 'Allowed payees: a, b'] },
    ])
    expect(t3.notEnabled).toEqual(['wire_out'])
  })
  it('strips control characters and backticks from card text', () => {
    const s = summarizePolicyChoices(card, tools, false)
    const t4 = s.byTier.find((t) => t.tier === '4')!
    expect(t4.enabled[0].settings).toEqual(['Reason shown: x'])
  })
  it('notes a Tier 4 tool and a Tier 3 tool with no amount limit', () => {
    const withWire = tools.map((t) => (t.tool === 'wire_out' ? { ...t, enable: true } : t))
    const s = summarizePolicyChoices(card, withWire, false)
    expect(s.notes).toContain('close_account asks the owner on every call')
    expect(s.notes).toContain('close_account has no owner amount limit')
    expect(s.notes).toContain('wire_out has no owner amount limit')
    expect(s.notes.some((n) => n.startsWith('send_money'))).toBe(false)
  })
  it('effect differs for first issue and replace', () => {
    const first = summarizePolicyChoices(card, tools, false).effect
    const replace = summarizePolicyChoices(card, tools, true).effect
    expect(first).not.toBe(replace)
    expect(replace).toBe('The current PolicyVC is revoked first; the service cannot be used until the new one is issued.')
  })
})
