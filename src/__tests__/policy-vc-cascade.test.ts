import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFsPolicyVcStore, type HeldPolicyVcRecord, type PolicyVcStore } from '../clients/policy-vc-store.js'
import type { CardPolicy, HeldPolicyVc, PolicyVcSubject } from '../card-policy.js'
import type { PolicyVcDeps } from '../orchestrator/policy-vc.js'
import {
  createPolicyVcCascade,
  isReplacementOpen,
  listHeldVerifiedCerts,
  notifyOnVerifiedCertSaved,
  reconcilePolicyVcs,
  type HeldAgentCert,
  type PolicyVcCascadeDeps,
} from '../orchestrator/policy-vc-cascade.js'
import { createFsCascadeOwedStore } from '../clients/cascade-owed-store.js'

const TEMPLATE = 'did:zid:policy-template'
const SERVICE_A = 'did:zid:service-a'
const SERVICE_B = 'did:zid:service-b'
const NOW = new Date('2026-12-21T10:00:00.000Z')
const CERT_END = '2027-06-01T00:00:00.000Z'
const LATER_END = '2027-12-01T00:00:00.000Z'
const EARLIER_END = '2027-03-01T00:00:00.000Z'

const builtFrom: CardPolicy = { templateDid: TEMPLATE, serviceVersion: '1.0.0', tools: [] }
const terms = (serviceDid: string): HeldPolicyVc => ({ templateId: TEMPLATE, serviceDid, serviceVersion: '1.0.0', ownerDid: 'did:zid:owner', tools: [] })
const subject = (serviceDid: string) => ({ templateId: TEMPLATE, serviceDid, serviceVersion: '1.0.0', ownerDid: 'did:zid:owner' }) as unknown as PolicyVcSubject

function heldRecord(vcId: string, serviceDid: string, validUntil = CERT_END): HeldPolicyVcRecord {
  return { vc: { id: vcId }, vcId, issuedAt: '2026-12-01T00:00:00.000Z', validUntil, terms: terms(serviceDid), subject: subject(serviceDid), builtFrom }
}

let root: string
let store: PolicyVcStore
let calls: string[]
let revokedIds: Set<string>
let issued: number

function makeDeps(over: Partial<PolicyVcCascadeDeps> & { certs?: HeldAgentCert[]; certRevoked?: string[]; revokeSticks?: boolean } = {}) {
  const mbi = {
    quote: vi.fn(async () => ({ accepts: [], paymentRequired: false })),
    revoke: vi.fn(async (vcId: string, reason: string) => {
      calls.push(`revoke:${vcId}:${reason}`)
      if (over.revokeSticks !== false) revokedIds.add(vcId)
      return { eventId: 'e' }
    }),
    revokeStatus: vi.fn(async (vcId: string) => ({ revoked: revokedIds.has(vcId) })),
    applyChallenge: vi.fn(async (body: { expirationDate: string }) => {
      issued += 1
      const vcId = `vc-new-${issued}`
      calls.push(`apply:${body.expirationDate}`)
      return { x402Version: 1, accepts: [], issued: { vcId, verifiableCredential: { id: vcId, validUntil: body.expirationDate } } }
    }),
  }
  const policyVc: PolicyVcDeps = {
    mbi: mbi as unknown as PolicyVcDeps['mbi'],
    signBlob: async () => ({ signBlob: 'sig', publicKey: 'pk' }),
    signRequest: async () => ({ signBlob: 'rsig', publicKey: 'pk' }),
    store,
    now: () => NOW,
    sleep: async () => undefined,
  }
  const certRevoked = new Set(over.certRevoked ?? [])
  const scheduler = { schedule: vi.fn() }
  const log = vi.fn()
  const deps: PolicyVcCascadeDeps = {
    policyVc,
    scheduler,
    listAgentCerts: async () => over.certs ?? [{ vcId: 'cert-1', validUntil: CERT_END }],
    listIdentityVcIds: async () => ['idvc-1'],
    certStatus: async (vcId) => ({ revoked: certRevoked.has(vcId) }),
    log,
    ...over,
  }
  return { deps, mbi, scheduler, log }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'policy-vc-cascade-test-'))
  store = createFsPolicyVcStore(join(root, 'policy-vc', 'holder'), () => NOW)
  calls = []
  revokedIds = new Set()
  issued = 0
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('reconcilePolicyVcs: no valid Verified Agent Cert left', () => {
  it('revokes every held PolicyVC through MBI holder revoke after a chat revoke of the only cert', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    await store.putHeld(TEMPLATE, SERVICE_B, heldRecord('pvc-b', SERVICE_B))
    const { deps } = makeDeps()
    const out = await reconcilePolicyVcs(deps, { trigger: 'cert_revoked', revokedVcId: 'cert-1' })
    expect(out.action).toBe('revoke_all')
    expect([...calls].sort()).toEqual(['revoke:pvc-a:Verified Agent Cert revoked', 'revoke:pvc-b:Verified Agent Cert revoked'])
    expect((await store.get(TEMPLATE, SERVICE_A))?.held).toBeUndefined()
    expect((await store.get(TEMPLATE, SERVICE_B))?.history.at(-1)).toEqual({ vcId: 'pvc-b', revokedAt: NOW.toISOString() })
  })

  it('treats a chat-revoked cert as revoked even when it is no longer held locally', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const { deps } = makeDeps({ certs: [] })
    expect((await reconcilePolicyVcs(deps, { trigger: 'cert_revoked', revokedVcId: 'cert-1' })).action).toBe('revoke_all')
  })

  it('daily check: a cert revoked by anyone else cascades the same way', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const { deps } = makeDeps({ certRevoked: ['cert-1'] })
    const out = await reconcilePolicyVcs(deps, { trigger: 'daily_check' })
    expect(out.action).toBe('revoke_all')
    expect(calls).toEqual(['revoke:pvc-a:Verified Agent Cert revoked'])
  })

  it('does nothing when the certs only ran out (none revoked): the PolicyVCs end with them', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const { deps } = makeDeps({ certs: [{ vcId: 'cert-1', validUntil: '2026-12-01T00:00:00.000Z' }] })
    expect(await reconcilePolicyVcs(deps, { trigger: 'daily_check' })).toEqual({ action: 'none', reason: 'no_valid_cert_none_revoked' })
    expect(calls).toEqual([])
  })

  it('defers, and revokes nothing, when a cert status cannot be read', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const { deps } = makeDeps({
      certs: [
        { vcId: 'cert-1', validUntil: CERT_END },
        { vcId: 'cert-2', validUntil: LATER_END },
      ],
      certRevoked: ['cert-1'],
      certStatus: async (vcId) => {
        if (vcId === 'cert-2') throw new Error('MBI down')
        return { revoked: true }
      },
    })
    const out = await reconcilePolicyVcs(deps, { trigger: 'daily_check' })
    expect(out.action).toBe('deferred')
    expect(calls).toEqual([])
  })

  it('daily check skips the cert being replaced while its replacement is open, and logs it', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const { deps, log } = makeDeps({ certRevoked: ['cert-1'], replacedCertVcId: async () => 'cert-1' })
    expect(await reconcilePolicyVcs(deps, { trigger: 'daily_check' })).toEqual({ action: 'none', reason: 'in_line' })
    expect(calls).toEqual([])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('cert-1'))
  })

  it('while a replacement is open, a revoked cert other than the one being replaced still cascades', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const { deps } = makeDeps({ certRevoked: ['cert-2'], certs: [{ vcId: 'cert-2', validUntil: CERT_END }], replacedCertVcId: async () => 'cert-1' })
    expect((await reconcilePolicyVcs(deps, { trigger: 'daily_check' })).action).toBe('revoke_all')
    expect(calls).toEqual(['revoke:pvc-a:Verified Agent Cert revoked'])
  })

  it('keeps every unconfirmed PolicyVC in the retry record: the held one and an older one still owed', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    await store.setPending(TEMPLATE, SERVICE_A, { op: 'revoke_old', vcId: 'pvc-old', attempts: 2, nextAt: NOW.toISOString() })
    const { deps } = makeDeps({ revokeSticks: false })
    await reconcilePolicyVcs(deps, { trigger: 'cert_revoked', revokedVcId: 'cert-1' })
    const pending = (await store.get(TEMPLATE, SERVICE_A))?.pending
    expect(pending).toMatchObject({ op: 'revoke_old', vcId: 'pvc-a', alsoVcIds: ['pvc-old'], attempts: 1 })
  })

  it('leaves a durable revoke_old pending and arms its retry when MBI does not confirm', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const { deps, scheduler } = makeDeps({ revokeSticks: false })
    const out = await reconcilePolicyVcs(deps, { trigger: 'cert_revoked', revokedVcId: 'cert-1' })
    const nextAt = new Date(NOW.getTime() + 60_000).toISOString()
    expect(out).toMatchObject({ action: 'revoke_all', services: [{ status: 'revoke_pending', vcId: 'pvc-a', nextAt }] })
    expect((await store.get(TEMPLATE, SERVICE_A))?.pending).toMatchObject({ op: 'revoke_old', vcId: 'pvc-a', attempts: 1, nextAt })
    expect(scheduler.schedule).toHaveBeenCalledWith(TEMPLATE, SERVICE_A, nextAt)
  })

  it('stops a replace still waiting to issue, so no PolicyVC comes back without a cert', async () => {
    await store.setPending(TEMPLATE, SERVICE_A, {
      op: 'replace',
      stage: 'issuing',
      subject: subject(SERVICE_A),
      terms: terms(SERVICE_A),
      validUntil: CERT_END,
      builtFrom,
      attempts: 1,
      nextAt: NOW.toISOString(),
    })
    await store.putHeld(TEMPLATE, SERVICE_B, heldRecord('pvc-b', SERVICE_B))
    const { deps } = makeDeps()
    await reconcilePolicyVcs(deps, { trigger: 'cert_revoked', revokedVcId: 'cert-1' })
    expect((await store.get(TEMPLATE, SERVICE_A))?.pending).toMatchObject({ failed: true, lastError: expect.stringContaining('no valid Verified Agent Cert') })
  })
})

describe('reconcilePolicyVcs: another valid cert left', () => {
  it('re-issues each PolicyVC with the end date of the latest remaining cert: new first, then the old revoked', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A, LATER_END))
    const { deps } = makeDeps({
      certs: [
        { vcId: 'cert-1', validUntil: LATER_END },
        { vcId: 'cert-2', validUntil: EARLIER_END },
      ],
    })
    const out = await reconcilePolicyVcs(deps, { trigger: 'cert_revoked', revokedVcId: 'cert-1' })
    expect(out).toMatchObject({ action: 'redate', validUntil: EARLIER_END, services: [{ status: 'reissued', vcId: 'vc-new-1', revokedVcId: 'pvc-a' }] })
    expect(calls).toEqual([`apply:${EARLIER_END}`, 'revoke:pvc-a:PolicyVC replaced'])
    expect((await store.get(TEMPLATE, SERVICE_A))?.held).toMatchObject({ vcId: 'vc-new-1', validUntil: EARLIER_END })
  })

  it('a newer cert with a later expiry extends the valid PolicyVCs', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A, CERT_END))
    const { deps } = makeDeps({
      certs: [
        { vcId: 'cert-1', validUntil: CERT_END },
        { vcId: 'cert-2', validUntil: LATER_END },
      ],
    })
    const out = await reconcilePolicyVcs(deps, { trigger: 'cert_arrived' })
    expect(out).toMatchObject({ action: 'redate', validUntil: LATER_END })
    expect(calls).toEqual([`apply:${LATER_END}`, 'revoke:pvc-a:PolicyVC replaced'])
  })

  it('leaves a PolicyVC already in line alone', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A, CERT_END))
    const { deps } = makeDeps()
    expect(await reconcilePolicyVcs(deps, { trigger: 'daily_check' })).toEqual({ action: 'none', reason: 'in_line' })
    expect(calls).toEqual([])
  })

  it('asks for a retry when the re-issue fails, keeping the current PolicyVC', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A, CERT_END))
    const { deps, mbi } = makeDeps({ certs: [{ vcId: 'cert-2', validUntil: LATER_END }] })
    mbi.applyChallenge.mockRejectedValueOnce(new Error('MBI 500'))
    const out = await reconcilePolicyVcs(deps, { trigger: 'cert_arrived' })
    expect(out).toMatchObject({ action: 'redate', services: [{ status: 'retry' }] })
    expect((await store.get(TEMPLATE, SERVICE_A))?.held?.vcId).toBe('pvc-a')
  })
})

describe('createPolicyVcCascade', () => {
  const fakeTimers = () => {
    const queued: Array<{ fn: () => void; ms: number }> = []
    return {
      queued,
      timers: {
        setTimeout: ((fn: () => void, ms: number) => {
          queued.push({ fn, ms })
          return { unref() {} } as unknown as ReturnType<typeof setTimeout>
        }) as unknown as typeof setTimeout,
        clearTimeout: (() => undefined) as typeof clearTimeout,
        setInterval: ((fn: () => void, ms: number) => {
          queued.push({ fn, ms })
          return { unref() {} } as unknown as ReturnType<typeof setInterval>
        }) as unknown as typeof setInterval,
        clearInterval: (() => undefined) as typeof clearInterval,
      },
    }
  }

  it('does nothing for a replacement or for an Identity VC revoke', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const { deps } = makeDeps()
    const cascade = createPolicyVcCascade(deps, fakeTimers().timers)
    expect(await cascade.afterCredentialRevoked({ vcId: 'cert-1', replacement: true })).toEqual({ action: 'none', reason: 'replacement' })
    expect(await cascade.afterCredentialRevoked({ vcId: 'idvc-1' })).toEqual({ action: 'none', reason: 'identity_vc_only' })
    expect(await cascade.afterCredentialRevoked({ vcId: 'x', kind: 'identity_vc' })).toEqual({ action: 'none', reason: 'identity_vc_only' })
    expect(calls).toEqual([])
  })

  it('records a chat-revoked cert as owed until a run finishes, so a later process still cascades it', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const owed = createFsCascadeOwedStore(join(root, 'owed.json'))
    // First process: the run is deferred (MBI down for another cert) and the process exits before any retry.
    const first = makeDeps({
      owed,
      certs: [{ vcId: 'cert-1', validUntil: CERT_END }, { vcId: 'cert-2', validUntil: CERT_END }],
      certStatus: async () => { throw new Error('MBI down') },
    })
    expect((await createPolicyVcCascade(first.deps, fakeTimers().timers).afterCredentialRevoked({ vcId: 'cert-1', kind: 'agent_cert' })).action).toBe('deferred')
    expect(await owed.list()).toEqual(['cert-1'])
    // Next process: the pair is gone and the cache slot no longer holds the cert. The daily check still revokes.
    const next = makeDeps({ owed, certs: [] })
    expect((await createPolicyVcCascade(next.deps, fakeTimers().timers).dailyCheck()).action).toBe('revoke_all')
    expect(calls).toEqual(['revoke:pvc-a:Verified Agent Cert revoked'])
    expect(await owed.list()).toEqual([])
  })

  it('keeps the owed cert until no PolicyVC is held or owed a revoke, and the daily check retries a failed revoke_old', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const owed = createFsCascadeOwedStore(join(root, 'owed.json'))
    // MBI never confirms: the run ends with revoke_pending, so the cert stays owed.
    const first = makeDeps({ owed, revokeSticks: false })
    const out = await createPolicyVcCascade(first.deps, fakeTimers().timers).afterCredentialRevoked({ vcId: 'cert-1', kind: 'agent_cert' })
    expect(out).toMatchObject({ action: 'revoke_all', services: [{ status: 'revoke_pending' }] })
    expect(await owed.list()).toEqual(['cert-1'])
    // The scheduled retries ran out: the revoke_old is failed.
    const pending = (await store.get(TEMPLATE, SERVICE_A))!.pending!
    await store.setPending(TEMPLATE, SERVICE_A, { ...pending, attempts: 4, failed: true })
    // A new process: the pair is gone and the cert is not cached. The daily check still revokes, then clears the record.
    calls = []
    const next = makeDeps({ owed, certs: [] })
    expect((await createPolicyVcCascade(next.deps, fakeTimers().timers).dailyCheck()).action).toBe('revoke_all')
    expect(calls).toEqual(['revoke:pvc-a:Verified Agent Cert revoked'])
    expect((await store.get(TEMPLATE, SERVICE_A))?.pending).toBeUndefined()
    expect(await owed.list()).toEqual([])
  })

  it('a chat revoke of a held cert runs the cascade', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const { deps } = makeDeps()
    const out = await createPolicyVcCascade(deps, fakeTimers().timers).afterCredentialRevoked({ vcId: 'cert-1' })
    expect(out.action).toBe('revoke_all')
  })

  it('retries at +1, +5, +15 minutes, then logs and leaves it to the daily check', async () => {
    await store.putHeld(TEMPLATE, SERVICE_A, heldRecord('pvc-a', SERVICE_A))
    const { deps, log } = makeDeps({
      certStatus: async () => {
        throw new Error('MBI down')
      },
    })
    const { timers, queued } = fakeTimers()
    const cascade = createPolicyVcCascade(deps, timers)
    expect((await cascade.dailyCheck()).action).toBe('deferred')
    const delays: number[] = []
    for (let i = 0; i < 3; i++) {
      const next = queued.shift()!
      delays.push(next.ms)
      next.fn()
      await vi.waitFor(() => expect(queued.length + (i === 2 ? 1 : 0)).toBeGreaterThan(0))
    }
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('still not done after 3 retries')))
    expect(delays).toEqual([60_000, 300_000, 900_000])
    expect(queued).toEqual([])
  })

  it('start() runs the first check shortly after start, then daily', () => {
    const { deps } = makeDeps()
    const { timers, queued } = fakeTimers()
    createPolicyVcCascade(deps, timers).start()
    expect(queued.map((q) => q.ms)).toEqual([60_000, 24 * 60 * 60_000])
  })
})

describe('isReplacementOpen', () => {
  const session = { sessionId: 's', agentName: 'a', createdAt: '2026-12-20T10:00:00.000Z', verificationUrl: 'u', paymentReceipt: 'r', replacing: true as const, holderDid: 'did:h' }

  it('is open while the replacement cert is not collected yet', () => {
    expect(isReplacementOpen(session, { holderDid: 'did:h', now: NOW })).toBe(true)
    expect(isReplacementOpen(session, { holderDid: 'did:h', collectedAt: '2026-12-01T00:00:00.000Z', now: NOW })).toBe(true)
  })

  it('is closed once collected, for another holder, for a non-replacement, or when the session is stale', () => {
    expect(isReplacementOpen(session, { holderDid: 'did:h', collectedAt: '2026-12-20T11:00:00.000Z', now: NOW })).toBe(false)
    expect(isReplacementOpen(session, { holderDid: 'did:other', now: NOW })).toBe(false)
    expect(isReplacementOpen({ ...session, replacing: undefined }, { holderDid: 'did:h', now: NOW })).toBe(false)
    expect(isReplacementOpen(session, { holderDid: 'did:h', now: new Date('2027-01-05T00:00:00.000Z') })).toBe(false)
    expect(isReplacementOpen(null, { holderDid: 'did:h', now: NOW })).toBe(false)
  })
})

describe('listHeldVerifiedCerts and notifyOnVerifiedCertSaved', () => {
  it('lists each pair cert and the cached Verified cert once per vcId', async () => {
    const pairs = {
      list: async () => [
        { agentCert: { vcId: 'cert-1', validUntil: CERT_END } },
        { agentCert: { vcId: 'cert-2' } },
      ],
    } as unknown as Parameters<typeof listHeldVerifiedCerts>[0]
    const cache = { get: async () => ({ templateId: 'T', vc: {}, vcId: 'cert-1', issuedAt: 'x', validUntil: CERT_END }) }
    expect(await listHeldVerifiedCerts(pairs, cache, 'T')).toEqual([{ vcId: 'cert-1', validUntil: CERT_END }, { vcId: 'cert-2' }])
    const cache3 = { get: async () => ({ templateId: 'T', vc: {}, vcId: 'cert-3', issuedAt: 'x', validUntil: LATER_END }) }
    expect((await listHeldVerifiedCerts(pairs, cache3, 'T')).map((c) => c.vcId)).toEqual(['cert-1', 'cert-2', 'cert-3'])
  })

  it('tells the cascade only after a Verified cert is saved', async () => {
    const saved: string[] = []
    const onSaved = vi.fn()
    const cache = notifyOnVerifiedCertSaved({ set: async (t: string, _e: unknown) => void saved.push(t), get: async () => null }, 'T', onSaved)
    await cache.set('other', { templateId: 'other', vc: {}, issuedAt: 'x' })
    expect(onSaved).not.toHaveBeenCalled()
    await cache.set('T', { templateId: 'T', vc: {}, issuedAt: 'x' })
    expect(saved).toEqual(['other', 'T'])
    expect(onSaved).toHaveBeenCalledTimes(1)
  })
})
