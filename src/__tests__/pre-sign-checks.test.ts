import { describe, expect, it } from 'vitest'
import type { CardPolicy } from '../card-policy.js'
import { PolicyVcStoreError, type PolicyVcStore } from '../clients/policy-vc-store.js'
import { approvalQuestion, callToApprove, checkPolicyBeforeSigning } from '../orchestrator/pre-sign-checks.js'

const SERVICE = `did:zid:${'aa'.repeat(32)}`
const TEMPLATE = `did:zid:${'bb'.repeat(32)}`
const NOW = new Date('2026-12-18T00:00:00Z')

const card: CardPolicy = {
  templateDid: TEMPLATE,
  serviceVersion: '1.0.0',
  tools: [
    { tool: 'Read', tier: '1', endpoint: '/read', description: 'Read', ownerSettings: [] },
    { tool: 'Stop', tier: 'recovery', endpoint: '/stop', description: 'Stop', ownerSettings: [] },
  ],
}

const store = (held: unknown, fail = false) =>
  ({
    findHeld: async () => {
      if (fail) throw new PolicyVcStoreError(new Error('bad file'))
      return held ? { held } : null
    },
  }) as unknown as PolicyVcStore

const heldWithTerms = (enable: boolean) => ({
  vc: { id: 'vc-policy' },
  validUntil: '2099-01-01T00:00:00Z',
  terms: { templateId: TEMPLATE, serviceDid: SERVICE, serviceVersion: '1.0.0', ownerDid: null, tools: [{ tool: 'Read', tier: '1', endpoint: '/read', enable, policy: {} }] },
})

const check = (over: Partial<Parameters<typeof checkPolicyBeforeSigning>[0]>) =>
  checkPolicyBeforeSigning({ tier: 1, tool: 'Read', policy: { ok: true, policy: card }, serviceDid: SERVICE, now: NOW, ...over })

describe('checkPolicyBeforeSigning', () => {
  it('refuses a card with no tool permissions (an older card), on every tier', async () => {
    for (const tier of [0, 1, 4]) await expect(check({ tier, policy: null })).rejects.toMatchObject({ code: 'SERVICE_POLICY_MISSING' })
  })

  it('refuses a recovery tool', async () => {
    await expect(check({ tool: 'Stop', policyVcs: store(heldWithTerms(true)) })).rejects.toMatchObject({ code: 'SERVICE_NOT_LISTED' })
  })

  it('refuses when the PolicyVC store cannot be read', async () => {
    await expect(check({ policyVcs: store(null, true) })).rejects.toMatchObject({ code: 'CREDENTIAL_UNREADABLE' })
  })

  it('falls back to the terms kept at issue when the credential cannot be read', async () => {
    await expect(check({ policyVcs: store(heldWithTerms(true)) })).resolves.toBeUndefined()
    await expect(check({ policyVcs: store(heldWithTerms(false)) })).rejects.toMatchObject({ code: 'TOOL_NOT_ENABLED' })
  })

  it('refuses Tier 1 to 4 with no store at all', async () => {
    await expect(check({})).rejects.toMatchObject({ code: 'POLICY_VC_NOT_HELD' })
  })
})

describe('Tier 4 approval', () => {
  it('is asked only on Tier 4', () => {
    expect(callToApprove(3, { tool: 'Buy' })).toBeUndefined()
    expect(callToApprove(4, { tool: 'Pay', amount: { valued: false } })).toEqual({ tool: 'Pay', tier: 4, amount: { valued: false } })
  })

  it('keeps text from the service out of the question\'s quoting', () => {
    expect(approvalQuestion('Svc', { tool: 'Pay', tier: 4, destination: 'A"`\nB' })).toBe('"Svc" asks your agent to run Pay to A B. This kind of call needs your yes every time. Do you approve this call? (yes or no)')
  })
})
