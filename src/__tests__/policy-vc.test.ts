import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFsPolicyVcStore, type HeldPolicyVcRecord, type PolicyVcStore } from '../clients/policy-vc-store.js'
import type { CardPolicy, HeldPolicyVc, PolicyVcSubject } from '../card-policy.js'
import { MbiError } from '../clients/mbi-client.js'
import { zetrixHexStringToBytes } from '../zetrix-hex.js'
import {
  issuePolicyVc,
  policyVcExpiry,
  withServiceLock,
  runPendingPolicyVc,
  settleFailedRevokeOld,
  createPolicyVcRetryScheduler,
  reissuePolicyVcEndDate,
  REVOKE_POLL,
  type PolicyVcDeps,
} from '../orchestrator/policy-vc.js'

const TEMPLATE = 'did:zid:policy-template'
const OLD_TEMPLATE = 'did:zid:policy-template-old'
const SERVICE = 'did:zid:service-a'
const NOW = new Date('2026-12-14T10:00:00.000Z')
const VALID_UNTIL = '2027-06-01T00:00:00.000Z'

const builtFrom: CardPolicy = { templateDid: TEMPLATE, serviceVersion: '1.0.0', tools: [] }
const terms: HeldPolicyVc = { templateId: TEMPLATE, serviceDid: SERVICE, serviceVersion: '1.0.0', ownerDid: 'did:zid:owner', tools: [] }
const subject = {
  templateId: TEMPLATE,
  serviceDid: SERVICE,
  serviceVersion: '1.0.0',
  ownerDid: 'did:zid:owner',
  tier0: '[]',
  tier1: '[]',
  tier2: '[]',
  tier3: '[]',
  tier4: '[]',
} as PolicyVcSubject

function heldRecord(vcId: string): HeldPolicyVcRecord {
  return { vc: { id: vcId }, vcId, issuedAt: '2026-12-01T00:00:00.000Z', validUntil: '2027-01-01T00:00:00.000Z', terms, subject, builtFrom }
}

let root: string
let store: PolicyVcStore
let calls: string[]
let sleeps: number[]

function makeDeps(over: Record<string, unknown> = {}) {
  const mbi: Record<'quote' | 'revoke' | 'revokeStatus' | 'applyChallenge', Mock<any[], any>> = {
    quote: vi.fn(async () => {
      calls.push('quote')
      return { accepts: [], paymentRequired: false }
    }),
    revoke: vi.fn(async () => {
      calls.push('revoke')
      return { eventId: 'e1' }
    }),
    revokeStatus: vi.fn(async () => {
      calls.push('revokeStatus')
      return { revoked: true }
    }),
    applyChallenge: vi.fn(async () => {
      calls.push('applyChallenge')
      return { x402Version: 1, accepts: [], issued: { vcId: 'vc-new', verifiableCredential: { id: 'vc-new' } } }
    }),
    ...(over as Record<string, Mock<any[], any>>),
  }
  const signBlob = vi.fn(async (_hex: string) => ({ signBlob: 'sig', publicKey: 'pk' }))
  const signRequest = vi.fn(async (_m: string) => ({ signBlob: 'rsig', publicKey: 'pk' }))
  const deps: PolicyVcDeps = {
    mbi: mbi as unknown as PolicyVcDeps['mbi'],
    signBlob,
    signRequest,
    store,
    now: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
  }
  return { deps, mbi, signBlob }
}

const input = (held?: HeldPolicyVcRecord & { templateDid: string }) => ({
  templateDid: TEMPLATE,
  serviceDid: SERVICE,
  subject,
  terms,
  validUntil: VALID_UNTIL,
  builtFrom,
  ...(held ? { held } : {}),
})

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'policy-vc-test-'))
  store = createFsPolicyVcStore(join(root, 'policy-vc', 'holder'), () => NOW)
  calls = []
  sleeps = []
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('issuePolicyVc', () => {
  it('first issue applies with expirationDate and stores it held', async () => {
    const { deps, mbi, signBlob } = makeDeps()
    const out = await issuePolicyVc(deps, input())
    expect(out).toEqual({ status: 'issued', vcId: 'vc-new', validUntil: VALID_UNTIL })
    expect(mbi.revoke).not.toHaveBeenCalled()
    const body = mbi.applyChallenge.mock.calls[0]![0] as { data: string; signData: string; publicKey: string; expirationDate: string }
    expect(JSON.parse(body.data)).toEqual([{ templateId: TEMPLATE, metadata: subject }])
    expect(body.expirationDate).toBe(VALID_UNTIL)
    expect(body.signData).toBe('sig')
    expect(signBlob).toHaveBeenCalledWith(zetrixHexStringToBytes(body.data).toString('hex'))
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-new')
    expect(rec?.held?.builtFrom).toEqual(builtFrom)
    expect(rec?.held?.validUntil).toBe(VALID_UNTIL)
    expect(rec?.pending).toBeUndefined()
  })

  it('change revokes, waits for revoked, then issues', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldRecord('vc-old'))
    let polls = 0
    const { deps } = makeDeps({
      revokeStatus: vi.fn(async () => {
        calls.push('revokeStatus')
        return { revoked: ++polls >= 3 }
      }),
    } )
    const out = await issuePolicyVc(deps, input({ ...heldRecord('vc-old'), templateDid: TEMPLATE }))
    expect(out).toEqual({ status: 'issued', vcId: 'vc-new', validUntil: VALID_UNTIL, revokedVcId: 'vc-old' })
    expect(calls).toEqual(['quote', 'revoke', 'revokeStatus', 'revokeStatus', 'revokeStatus', 'applyChallenge'])
    expect(sleeps).toEqual([REVOKE_POLL.intervalMs, REVOKE_POLL.intervalMs])
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-new')
    expect(rec?.history.find((h) => h.vcId === 'vc-old')?.revokedAt).toBe(NOW.toISOString())
  })

  it('retires a PolicyVC held under an older template and files the new one under the new template', async () => {
    await store.putHeld(OLD_TEMPLATE, SERVICE, heldRecord('vc-old'))
    const { deps } = makeDeps()
    const out = await issuePolicyVc(deps, input({ ...heldRecord('vc-old'), templateDid: OLD_TEMPLATE }))
    expect(out.status).toBe('issued')
    const old = await store.get(OLD_TEMPLATE, SERVICE)
    expect(old?.held).toBeUndefined()
    expect(old?.history.find((h) => h.vcId === 'vc-old')?.revokedAt).toBe(NOW.toISOString())
    expect((await store.get(TEMPLATE, SERVICE))?.held?.vcId).toBe('vc-new')
  })

  it('revoke not confirmed in 60 s: no issue, old one kept', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldRecord('vc-old'))
    const { deps, mbi } = makeDeps({ revokeStatus: vi.fn(async () => ({ revoked: false })) } )
    const out = await issuePolicyVc(deps, input({ ...heldRecord('vc-old'), templateDid: TEMPLATE }))
    expect(out.status).toBe('revoke_pending')
    if (out.status !== 'revoke_pending') throw new Error('unreachable')
    expect(out.heldVcId).toBe('vc-old')
    expect(out.nextAt).toBe(new Date(NOW.getTime() + 60_000).toISOString())
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(REVOKE_POLL.timeoutMs)
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-old')
    expect(rec?.pending).toMatchObject({ op: 'replace', stage: 'revoking', oldVcId: 'vc-old', attempts: 1, nextAt: out.nextAt })
  })

  it('revoke 404 is not treated as revoked', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldRecord('vc-old'))
    const { deps, mbi } = makeDeps({
      revoke: vi.fn(async () => {
        throw new MbiError('credential not found or not ours', 404)
      }),
    } )
    const out = await issuePolicyVc(deps, input({ ...heldRecord('vc-old'), templateDid: TEMPLATE }))
    expect(out.status).toBe('revoke_pending')
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    expect((await store.get(TEMPLATE, SERVICE))?.held?.vcId).toBe('vc-old')
  })

  it('revoked, issue fails: pending issuing, none held', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldRecord('vc-old'))
    const { deps } = makeDeps({
      applyChallenge: vi.fn(async () => {
        throw new MbiError('boom', 500)
      }),
    } )
    const out = await issuePolicyVc(deps, input({ ...heldRecord('vc-old'), templateDid: TEMPLATE }))
    expect(out.status).toBe('issue_pending')
    if (out.status !== 'issue_pending') throw new Error('unreachable')
    expect(out.revokedVcId).toBe('vc-old')
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held).toBeUndefined()
    expect(rec?.pending).toMatchObject({ op: 'replace', stage: 'issuing', attempts: 1, builtFrom })
  })

  it('402 with empty accepts reports not free and retries', async () => {
    const { deps } = makeDeps({ applyChallenge: vi.fn(async () => ({ x402Version: 1, accepts: [] })) } )
    const out = await issuePolicyVc(deps, input())
    expect(out).toMatchObject({ status: 'issue_pending', reason: 'MBI did not issue for free' })
    expect((await store.get(TEMPLATE, SERVICE))?.pending).toMatchObject({ stage: 'issuing', attempts: 1 })
  })

  it('a paid 402 after the old one was revoked marks pending failed and says none is held', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldRecord('vc-old'))
    const { deps } = makeDeps({
      applyChallenge: vi.fn(async () => ({ x402Version: 1, accepts: [{ maxAmountRequired: '5' }] })),
    } )
    const out = await issuePolicyVc(deps, input({ ...heldRecord('vc-old'), templateDid: TEMPLATE }))
    expect(out.status).toBe('refused_paid')
    if (out.status !== 'refused_paid') throw new Error('unreachable')
    expect(out.reason).toMatch(/no PolicyVC is held/i)
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.pending?.failed).toBe(true)
    expect(rec?.held).toBeUndefined()
  })

  it('non-zero quote is refused before anything is revoked', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldRecord('vc-old'))
    const { deps, mbi } = makeDeps({
      quote: vi.fn(async () => ({ accepts: [{ maxAmountRequired: '100' }], paymentRequired: true })),
    } )
    const out = await issuePolicyVc(deps, input({ ...heldRecord('vc-old'), templateDid: TEMPLATE }))
    expect(out.status).toBe('refused_paid')
    expect(mbi.revoke).not.toHaveBeenCalled()
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-old')
    expect(rec?.pending).toBeUndefined()
  })

  it.each([
    ['a zero amount', [{ maxAmountRequired: '0' }]],
    ['no amount', [{}]],
    ['no accepts at all', []],
  ])('a payment-required quote with %s is refused before anything is revoked', async (_name, accepts) => {
    await store.putHeld(TEMPLATE, SERVICE, heldRecord('vc-old'))
    const { deps, mbi } = makeDeps({ quote: vi.fn(async () => ({ accepts, paymentRequired: true })) })
    const out = await issuePolicyVc(deps, input({ ...heldRecord('vc-old'), templateDid: TEMPLATE }))
    expect(out.status).toBe('refused_paid')
    expect(mbi.revoke).not.toHaveBeenCalled()
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-old')
    expect(rec?.pending).toBeUndefined()
  })

  it.each([
    ['a zero amount', [{ maxAmountRequired: '0' }]],
    ['no amount', [{}]],
  ])('a 402 with %s at the issue stage is final: failed, no retry', async (_name, accepts) => {
    await store.putHeld(TEMPLATE, SERVICE, heldRecord('vc-old'))
    const { deps, mbi } = makeDeps({ applyChallenge: vi.fn(async () => ({ x402Version: 1, accepts })) })
    const out = await issuePolicyVc(deps, input({ ...heldRecord('vc-old'), templateDid: TEMPLATE }))
    expect(out.status).toBe('refused_paid')
    expect(mbi.applyChallenge).toHaveBeenCalledTimes(1)
    expect((await store.get(TEMPLATE, SERVICE))?.pending).toMatchObject({ stage: 'issuing', failed: true })
  })

  it('a priced quote with paymentRequired false or absent still proceeds', async () => {
    const { deps, mbi } = makeDeps({
      quote: vi.fn(async () => ({ accepts: [{ maxAmountRequired: '100' }], paymentRequired: false })),
    } )
    expect((await issuePolicyVc(deps, input())).status).toBe('issued')
    expect(mbi.applyChallenge).toHaveBeenCalledTimes(1)
  })
})

describe('policyVcExpiry', () => {
  it('no cert is not_verified', () => {
    expect(policyVcExpiry(undefined, NOW)).toEqual({ ok: false, reason: 'not_verified' })
  })
  it('expired flag is expired', () => {
    expect(policyVcExpiry({ label: 'x', validUntil: '2030-01-01T00:00:00Z', expired: true }, NOW)).toEqual({ ok: false, reason: 'expired' })
  })
  it('validUntil in the past (or equal to now) is expired', () => {
    expect(policyVcExpiry({ label: 'x', validUntil: '2026-12-01T00:00:00Z' }, NOW)).toEqual({ ok: false, reason: 'expired' })
    expect(policyVcExpiry({ label: 'x', validUntil: NOW.toISOString() }, NOW)).toEqual({ ok: false, reason: 'expired' })
  })
  it('missing or unparseable validUntil is no_valid_until', () => {
    expect(policyVcExpiry({ label: 'x' }, NOW)).toEqual({ ok: false, reason: 'no_valid_until' })
    expect(policyVcExpiry({ label: 'x', validUntil: 'soon' }, NOW)).toEqual({ ok: false, reason: 'no_valid_until' })
  })
  it('a future validUntil is returned', () => {
    expect(policyVcExpiry({ label: 'x', validUntil: '2027-01-01T00:00:00Z' }, NOW)).toEqual({ ok: true, validUntil: '2027-01-01T00:00:00Z' })
  })
})

describe('withServiceLock', () => {
  it('same-service calls run one at a time', async () => {
    const order: string[] = []
    const task = (name: string, ms: number) => async () => {
      order.push(`${name}:start`)
      await new Promise((r) => setTimeout(r, ms))
      order.push(`${name}:end`)
    }
    await Promise.all([withServiceLock(SERVICE, task('a', 20)), withServiceLock(SERVICE, task('b', 0))])
    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])
  })
  it('different services do not wait on each other', async () => {
    const order: string[] = []
    await Promise.all([
      withServiceLock('s1', async () => {
        await new Promise((r) => setTimeout(r, 20))
        order.push('s1')
      }),
      withServiceLock('s2', async () => {
        order.push('s2')
      }),
    ])
    expect(order).toEqual(['s2', 's1'])
  })
})

const failingApply = () =>
  vi.fn(async () => {
    calls.push('applyChallenge')
    throw new Error('MBI down')
  })

describe('runPendingPolicyVc', () => {
  it('retries at 1, 5 and 15 minutes, then gives up', async () => {
    const { deps: base } = makeDeps({ applyChallenge: failingApply() })
    let clock = NOW
    const deps: PolicyVcDeps = { ...base, now: () => clock }
    expect((await issuePolicyVc(deps, input())).status).toBe('issue_pending')
    const nextAtOf = async () => Date.parse((await store.get(TEMPLATE, SERVICE))!.pending!.nextAt)
    expect((await nextAtOf()) - clock.getTime()).toBe(60_000)
    expect(await runPendingPolicyVc(deps, TEMPLATE, SERVICE)).toBeNull() // not due yet

    for (const delta of [300_000, 900_000]) {
      clock = new Date(await nextAtOf())
      const out = await runPendingPolicyVc(deps, TEMPLATE, SERVICE)
      expect(out?.status).toBe('issue_pending')
      expect((await nextAtOf()) - clock.getTime()).toBe(delta)
    }
    const lastNextAt = await nextAtOf()
    clock = new Date(lastNextAt)
    const out = await runPendingPolicyVc(deps, TEMPLATE, SERVICE)
    expect(out).toMatchObject({ status: 'failed', stage: 'issuing' })
    const pending = (await store.get(TEMPLATE, SERVICE))!.pending!
    expect(pending.failed).toBe(true)
    expect(Date.parse(pending.nextAt)).toBe(lastNextAt)
    expect(await runPendingPolicyVc(deps, TEMPLATE, SERVICE)).toBeNull()
  })

  it('a pending revoking replace issues once the revoke confirms', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldRecord('vc-old'))
    const revokeStatus = vi.fn(async () => ({ revoked: false }))
    const { deps: base, mbi } = makeDeps({ revokeStatus })
    let clock = NOW
    const deps: PolicyVcDeps = { ...base, now: () => clock }
    expect((await issuePolicyVc(deps, input({ ...heldRecord('vc-old'), templateDid: TEMPLATE }))).status).toBe('revoke_pending')
    expect(mbi.applyChallenge).not.toHaveBeenCalled()

    revokeStatus.mockResolvedValue({ revoked: true })
    clock = new Date(clock.getTime() + 60_000)
    const out = await runPendingPolicyVc(deps, TEMPLATE, SERVICE)
    expect(out).toEqual({ status: 'issued', vcId: 'vc-new', validUntil: VALID_UNTIL, revokedVcId: 'vc-old' })
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-new')
    expect(rec?.held?.builtFrom).toEqual(builtFrom)
    expect(rec?.pending).toBeUndefined()
    expect(rec?.history.find((h) => h.vcId === 'vc-old')?.revokedAt).toBeDefined()
  })

  it('a pending issuing replace that meets a paid 402 fails as refused_paid', async () => {
    await store.setPending(TEMPLATE, SERVICE, {
      op: 'replace', stage: 'issuing', oldVcId: 'vc-old', subject, terms, validUntil: VALID_UNTIL, builtFrom, attempts: 1, nextAt: NOW.toISOString(),
    })
    const { deps, mbi } = makeDeps({
      applyChallenge: vi.fn(async () => ({ x402Version: 1, accepts: [{ maxAmountRequired: '5' }] })),
    })
    const out = await runPendingPolicyVc(deps, TEMPLATE, SERVICE)
    expect(out?.status).toBe('refused_paid')
    expect(out).toMatchObject({ reason: expect.stringContaining('no PolicyVC is held') })
    expect((await store.get(TEMPLATE, SERVICE))?.pending?.failed).toBe(true)
    expect(mbi.revoke).not.toHaveBeenCalled()
  })

  it('a pending issuing replace that meets a zero-amount 402 is final: failed, not retried', async () => {
    await store.setPending(TEMPLATE, SERVICE, {
      op: 'replace', stage: 'issuing', oldVcId: 'vc-old', subject, terms, validUntil: VALID_UNTIL, builtFrom, attempts: 1, nextAt: NOW.toISOString(),
    })
    const { deps, mbi } = makeDeps({ applyChallenge: vi.fn(async () => ({ x402Version: 1, accepts: [{ maxAmountRequired: '0' }] })) })
    expect((await runPendingPolicyVc(deps, TEMPLATE, SERVICE))?.status).toBe('refused_paid')
    expect((await store.get(TEMPLATE, SERVICE))?.pending?.failed).toBe(true)
    expect(mbi.applyChallenge).toHaveBeenCalledTimes(1)
  })

  it('a pending revoke_old revokes and clears', async () => {
    await store.setPending(TEMPLATE, SERVICE, { op: 'revoke_old', vcId: 'vc-old', attempts: 1, nextAt: NOW.toISOString() })
    const { deps, mbi } = makeDeps()
    expect(await runPendingPolicyVc(deps, TEMPLATE, SERVICE)).toEqual({ status: 'revoked', vcId: 'vc-old' })
    expect(mbi.revoke).toHaveBeenCalledWith('vc-old', expect.any(String), deps.signRequest)
    expect((await store.get(TEMPLATE, SERVICE))?.pending).toBeUndefined()
  })

  it('a revoke_old naming several PolicyVCs keeps only the ones still not confirmed', async () => {
    await store.setPending(TEMPLATE, SERVICE, { op: 'revoke_old', vcId: 'vc-a', alsoVcIds: ['vc-b', 'vc-c'], attempts: 1, nextAt: NOW.toISOString() })
    const { deps } = makeDeps({ revokeStatus: vi.fn(async (vcId: string) => ({ revoked: vcId === 'vc-b' })) })
    const out = await runPendingPolicyVc(deps, TEMPLATE, SERVICE)
    expect(out?.status).toBe('revoke_pending')
    expect((await store.get(TEMPLATE, SERVICE))?.pending).toMatchObject({ op: 'revoke_old', vcId: 'vc-a', alsoVcIds: ['vc-c'], attempts: 2 })
  })

  it('a revoke_old naming several PolicyVCs clears once all are confirmed', async () => {
    await store.setPending(TEMPLATE, SERVICE, { op: 'revoke_old', vcId: 'vc-a', alsoVcIds: ['vc-b'], attempts: 1, nextAt: NOW.toISOString() })
    const { deps, mbi } = makeDeps()
    expect((await runPendingPolicyVc(deps, TEMPLATE, SERVICE))?.status).toBe('revoked')
    expect(mbi.revoke).toHaveBeenCalledTimes(2)
    expect((await store.get(TEMPLATE, SERVICE))?.pending).toBeUndefined()
  })

  it('settling a failed revoke_old keeps the PolicyVCs not yet confirmed and reports not settled', async () => {
    await store.setPending(TEMPLATE, SERVICE, { op: 'revoke_old', vcId: 'vc-a', alsoVcIds: ['vc-b'], attempts: 4, nextAt: NOW.toISOString(), failed: true })
    const { deps } = makeDeps({ revokeStatus: vi.fn(async (vcId: string) => ({ revoked: vcId === 'vc-a' })) })
    expect(await settleFailedRevokeOld(deps, TEMPLATE, SERVICE, ['vc-a', 'vc-b'])).toBe(false)
    expect((await store.get(TEMPLATE, SERVICE))?.pending).toMatchObject({ op: 'revoke_old', vcId: 'vc-b', failed: true })
    expect((await store.get(TEMPLATE, SERVICE))?.pending).not.toHaveProperty('alsoVcIds')
  })

  it('a resumed revoke_old stamps revokedAt on the old PolicyVC in history', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldRecord('vc-old'))
    await store.putHeld(TEMPLATE, SERVICE, heldRecord('vc-new'))
    await store.setPending(TEMPLATE, SERVICE, { op: 'revoke_old', vcId: 'vc-old', attempts: 1, nextAt: NOW.toISOString() })
    const { deps } = makeDeps()
    await runPendingPolicyVc(deps, TEMPLATE, SERVICE)
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-new')
    expect(rec?.history.find((h) => h.vcId === 'vc-old')?.revokedAt).toBe(NOW.toISOString())
  })
})

describe('createPolicyVcRetryScheduler', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resumeAll schedules records left by a previous process', async () => {
    const previous = createFsPolicyVcStore(join(root, 'policy-vc', 'holder'), () => NOW)
    await previous.setPending(TEMPLATE, SERVICE, {
      op: 'replace', stage: 'issuing', subject, terms, validUntil: VALID_UNTIL, builtFrom, attempts: 1, nextAt: '2026-12-14T09:00:00.000Z',
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { deps, mbi } = makeDeps()
    const scheduler = createPolicyVcRetryScheduler(deps)
    await scheduler.resumeAll()
    await vi.runAllTimersAsync()
    await vi.waitFor(() => expect(mbi.applyChallenge).toHaveBeenCalledTimes(1))
    await vi.waitFor(async () => expect((await store.get(TEMPLATE, SERVICE))?.held?.vcId).toBe('vc-new'))
    scheduler.stop()
  })

  it('a run that throws is logged and re-armed instead of dropped', async () => {
    await store.setPending(TEMPLATE, SERVICE, {
      op: 'replace', stage: 'issuing', subject, terms, validUntil: VALID_UNTIL, builtFrom, attempts: 1, nextAt: '2026-12-14T09:00:00.000Z',
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let failures = 1
    const flaky: PolicyVcStore = {
      ...store,
      get: async (t, s) => {
        if (failures-- > 0) throw new Error('disk fault')
        return store.get(t, s)
      },
    }
    const { deps, mbi } = makeDeps()
    const log = vi.fn()
    const scheduler = createPolicyVcRetryScheduler({ ...deps, store: flaky, log })
    scheduler.schedule(TEMPLATE, SERVICE, '2026-12-14T09:00:00.000Z')
    await vi.advanceTimersByTimeAsync(0)
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1))
    expect(String(log.mock.calls[0]![0])).toContain('disk fault')
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    // the re-arm follows a real file read: keep advancing until its timer exists and fires
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mbi.applyChallenge).toHaveBeenCalledTimes(1)
    })
    scheduler.stop()
  })

  it('an early-firing timer re-arms at the record nextAt instead of stranding it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(NOW)
    await store.setPending(TEMPLATE, SERVICE, {
      op: 'replace', stage: 'issuing', subject, terms, validUntil: VALID_UNTIL, builtFrom, attempts: 1,
      nextAt: new Date(NOW.getTime() + 600_000).toISOString(),
    })
    const { deps, mbi } = makeDeps()
    let reads = 0
    const counting: PolicyVcStore = {
      ...store,
      get: async (t, s) => {
        const rec = await store.get(t, s)
        reads++
        return rec
      },
    }
    const scheduler = createPolicyVcRetryScheduler({ ...deps, store: counting, now: () => new Date() })
    scheduler.schedule(TEMPLATE, SERVICE, NOW.toISOString()) // fires before the record is due
    await vi.advanceTimersByTimeAsync(0)
    await vi.waitFor(() => expect(reads).toBe(2))
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) // let the early run finish for real
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(600_000)
    await vi.waitFor(() => expect(mbi.applyChallenge).toHaveBeenCalledTimes(1))
    scheduler.stop()
  })

  it('failed records are not scheduled', async () => {
    await store.setPending(TEMPLATE, SERVICE, {
      op: 'revoke_old', vcId: 'vc-old', attempts: 4, nextAt: NOW.toISOString(), failed: true,
    })
    const setTimeoutSpy = vi.fn(() => ({ unref() {} }) as unknown as NodeJS.Timeout)
    const { deps } = makeDeps()
    const scheduler = createPolicyVcRetryScheduler(deps, { setTimeout: setTimeoutSpy as unknown as typeof setTimeout, clearTimeout })
    await scheduler.resumeAll()
    expect(setTimeoutSpy).not.toHaveBeenCalled()
  })

  it('a re-schedule replaces the old timer and stop clears it', () => {
    const cleared: unknown[] = []
    const handles: unknown[] = []
    const timers = {
      setTimeout: (() => {
        const h = { unref() {} }
        handles.push(h)
        return h
      }) as unknown as typeof setTimeout,
      clearTimeout: ((h: unknown) => cleared.push(h)) as unknown as typeof clearTimeout,
    }
    const { deps } = makeDeps()
    const scheduler = createPolicyVcRetryScheduler(deps, timers)
    scheduler.schedule(TEMPLATE, SERVICE, NOW.toISOString())
    scheduler.schedule(TEMPLATE, SERVICE, NOW.toISOString())
    expect(cleared).toEqual([handles[0]])
    scheduler.stop()
    expect(cleared).toEqual([handles[0], handles[1]])
  })
})

describe('reissuePolicyVcEndDate', () => {
  const NEW_END = '2027-09-01T00:00:00.000Z'
  const heldValid = (): HeldPolicyVcRecord => ({ ...heldRecord('vc-old'), validUntil: '2027-01-01T00:00:00.000Z' })
  const args = { templateDid: TEMPLATE, serviceDid: SERVICE, validUntil: NEW_END }

  it('end-date reissue issues first, then revokes', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldValid())
    const revokeStatus = vi
      .fn()
      .mockResolvedValueOnce({ revoked: false })
      .mockResolvedValue({ revoked: true })
    const { deps, mbi } = makeDeps({ revokeStatus })
    const out = await reissuePolicyVcEndDate(deps, args)
    expect(out).toEqual({ status: 'issued', vcId: 'vc-new', validUntil: NEW_END, revokedVcId: 'vc-old' })
    expect(calls.indexOf('applyChallenge')).toBeLessThan(calls.indexOf('revoke'))
    const body = mbi.applyChallenge.mock.calls[0]![0] as { data: string; expirationDate: string }
    expect(body.expirationDate).toBe(NEW_END)
    expect(JSON.parse(body.data)).toEqual([{ templateId: TEMPLATE, metadata: subject }])
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-new')
    expect(rec?.held?.terms).toEqual(terms)
    expect(rec?.held?.builtFrom).toEqual(builtFrom)
    expect(rec?.pending).toBeUndefined()
    expect(rec?.history.find((h) => h.vcId === 'vc-old')?.revokedAt).toBe(NOW.toISOString())
  })

  it('end-date revoke failure goes pending revoke_old and keeps the new one', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldValid())
    const revoke = vi.fn(async () => {
      throw new Error('revoke down')
    })
    const revokeStatus = vi.fn().mockResolvedValueOnce({ revoked: false })
    const { deps } = makeDeps({ revoke, revokeStatus })
    const out = await reissuePolicyVcEndDate(deps, args)
    expect(out).toEqual({ status: 'issued', vcId: 'vc-new', validUntil: NEW_END })
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-new')
    expect(rec?.pending).toMatchObject({ op: 'revoke_old', vcId: 'vc-old', attempts: 1, nextAt: new Date(NOW.getTime() + 60_000).toISOString() })
  })

  it('an expired or revoked PolicyVC is not reissued', async () => {
    await store.putHeld(TEMPLATE, SERVICE, { ...heldRecord('vc-old'), validUntil: '2026-12-01T00:00:00.000Z' })
    const a = makeDeps()
    expect(await reissuePolicyVcEndDate(a.deps, args)).toEqual({ status: 'not_reissued', reason: 'not_valid' })
    await store.putHeld(TEMPLATE, SERVICE, heldValid())
    const b = makeDeps() // default revokeStatus says revoked: true
    expect(await reissuePolicyVcEndDate(b.deps, args)).toEqual({ status: 'not_reissued', reason: 'not_valid' })
    expect(a.mbi.applyChallenge).not.toHaveBeenCalled()
    expect(b.mbi.applyChallenge).not.toHaveBeenCalled()
  })

  it('a pending operation that is not failed refuses the re-date and is left untouched', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldValid())
    const op = { op: 'revoke_old' as const, vcId: 'vc-older', attempts: 1, nextAt: NOW.toISOString() }
    await store.setPending(TEMPLATE, SERVICE, op)
    const { deps, mbi } = makeDeps({ revokeStatus: vi.fn(async () => ({ revoked: false })) })
    const out = await reissuePolicyVcEndDate(deps, args)
    expect(out).toEqual({ status: 'not_reissued', reason: 'pending_change' })
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    expect((await store.get(TEMPLATE, SERVICE))?.pending).toEqual(op)
  })

  it('a pending operation under another template also refuses the re-date', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldValid())
    await store.setPending(OLD_TEMPLATE, SERVICE, { op: 'revoke_old', vcId: 'vc-older', attempts: 1, nextAt: NOW.toISOString() })
    const { deps, mbi } = makeDeps({ revokeStatus: vi.fn(async () => ({ revoked: false })) })
    expect(await reissuePolicyVcEndDate(deps, args)).toEqual({ status: 'not_reissued', reason: 'pending_change' })
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
  })

  it('a failed revoke_old is revoked and cleared before the re-date', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldValid())
    await store.setPending(OLD_TEMPLATE, SERVICE, { op: 'revoke_old', vcId: 'vc-older', attempts: 3, nextAt: NOW.toISOString(), failed: true })
    const { deps, mbi } = makeDeps({ revokeStatus: vi.fn().mockResolvedValueOnce({ revoked: false }).mockResolvedValue({ revoked: true }) })
    expect(await reissuePolicyVcEndDate(deps, args)).toEqual({ status: 'issued', vcId: 'vc-new', validUntil: NEW_END, revokedVcId: 'vc-old' })
    expect(mbi.revoke.mock.calls.map((c) => c[0])).toEqual(['vc-older', 'vc-old'])
    expect((await store.get(OLD_TEMPLATE, SERVICE))?.pending).toBeUndefined()
  })

  it('a failed revoke_old that still cannot be revoked refuses the re-date and is kept', async () => {
    await store.putHeld(TEMPLATE, SERVICE, heldValid())
    const op = { op: 'revoke_old' as const, vcId: 'vc-older', attempts: 3, nextAt: NOW.toISOString(), failed: true as const }
    await store.setPending(TEMPLATE, SERVICE, op)
    const revoke = vi.fn(async () => {
      throw new Error('revoke down')
    })
    const { deps, mbi } = makeDeps({ revoke, revokeStatus: vi.fn(async () => ({ revoked: false })) })
    expect(await reissuePolicyVcEndDate(deps, args)).toEqual({ status: 'not_reissued', reason: 'old_still_live' })
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.pending).toEqual(op)
    expect(rec?.held?.vcId).toBe('vc-old')
  })

  it('nothing held is none_held', async () => {
    const { deps } = makeDeps()
    expect(await reissuePolicyVcEndDate(deps, args)).toEqual({ status: 'not_reissued', reason: 'none_held' })
  })
})
