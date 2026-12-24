import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  POLICY_VC_HISTORY_KEPT,
  createFsPolicyVcStore,
  policyVcFileName,
  policyVcStoreDir,
  type HeldPolicyVcRecord,
  type PendingPolicyVcOp,
} from '../clients/policy-vc-store'
import type { CardPolicy, HeldPolicyVc, PolicyVcSubject } from '../card-policy'

const TEMPLATE = 'did:zid:policy-template'
const SERVICE = 'did:zid:service-a'

const builtFrom: CardPolicy = {
  templateDid: TEMPLATE,
  serviceVersion: '1.0.0',
  tools: [],
}

function held(vcId: string, issuedAt = '2026-12-01T00:00:00.000Z', serviceDid = SERVICE, templateId = TEMPLATE): HeldPolicyVcRecord {
  const terms: HeldPolicyVc = { templateId, serviceDid, serviceVersion: '1.0.0', ownerDid: 'did:zid:owner', tools: [] }
  const subject = {
    templateId,
    serviceDid,
    serviceVersion: '1.0.0',
    ownerDid: 'did:zid:owner',
    tier0: '[]',
    tier1: '[]',
    tier2: '[]',
    tier3: '[]',
    tier4: '[]',
  } as PolicyVcSubject
  return { vc: { id: vcId }, vcId, issuedAt, validUntil: '2027-12-01T00:00:00.000Z', terms, subject, builtFrom }
}

function pending(): PendingPolicyVcOp {
  return { op: 'revoke_old', vcId: 'vc-old', attempts: 0, nextAt: '2026-12-14T00:00:00.000Z' }
}

let root: string
let dir: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'policy-vc-store-test-'))
  dir = join(root, 'policy-vc', 'holder')
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('createFsPolicyVcStore', () => {
  it('two services under one template do not collide', async () => {
    const store = createFsPolicyVcStore(dir)
    await store.putHeld(TEMPLATE, 'did:zid:s1', held('vc-1', undefined, 'did:zid:s1'))
    await store.putHeld(TEMPLATE, 'did:zid:s2', held('vc-2', undefined, 'did:zid:s2'))
    expect((await store.get(TEMPLATE, 'did:zid:s1'))?.held?.vcId).toBe('vc-1')
    expect((await store.get(TEMPLATE, 'did:zid:s2'))?.held?.vcId).toBe('vc-2')
    expect(await store.get(TEMPLATE, 'did:zid:s3')).toBeNull()
    expect(policyVcFileName(TEMPLATE, 'did:zid:s1')).not.toBe(policyVcFileName(TEMPLATE, 'did:zid:s2'))
  })

  it('policyVcStoreDir is holder scoped', () => {
    const a = policyVcStoreDir(root, 'testnet', 'ZTX1')
    expect(a).not.toBe(policyVcStoreDir(root, 'mainnet', 'ZTX1'))
    expect(a).not.toBe(policyVcStoreDir(root, 'testnet', 'ZTX2'))
    expect(a.replace(/\\/g, '/')).toMatch(/policy-vc\/[0-9a-f]{64}$/)
  })

  it.skipIf(process.platform === 'win32')('writes dir 0700 and file 0600', async () => {
    const store = createFsPolicyVcStore(dir)
    await store.putHeld(TEMPLATE, SERVICE, held('vc-1'))
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, policyVcFileName(TEMPLATE, SERVICE))).mode & 0o777).toBe(0o600)
  })

  it('writes atomically: no temp file left, concurrent writes both land', async () => {
    const store = createFsPolicyVcStore(dir)
    await Promise.all([store.putHeld(TEMPLATE, SERVICE, held('vc-1')), store.setPending(TEMPLATE, SERVICE, pending())])
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-1')
    expect(rec?.pending?.op).toBe('revoke_old')
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('round-trips builtFrom', async () => {
    const store = createFsPolicyVcStore(dir)
    await store.putHeld(TEMPLATE, SERVICE, held('vc-1'))
    expect((await store.get(TEMPLATE, SERVICE))?.held?.builtFrom).toEqual(builtFrom)
    const op: PendingPolicyVcOp = {
      op: 'replace',
      stage: 'issuing',
      subject: held('x').subject,
      terms: held('x').terms,
      validUntil: '2027-12-01T00:00:00.000Z',
      builtFrom,
      attempts: 1,
      nextAt: '2026-12-14T00:00:00.000Z',
    }
    await store.setPending(TEMPLATE, SERVICE, op)
    const pend = (await store.get(TEMPLATE, SERVICE))?.pending
    expect(pend?.op === 'replace' && pend.builtFrom).toEqual(builtFrom)
  })

  it('putHeld moves the old held to history with replacedAt', async () => {
    const store = createFsPolicyVcStore(dir, () => new Date('2026-12-14T00:00:00.000Z'))
    await store.putHeld(TEMPLATE, SERVICE, held('vc-1'))
    await store.putHeld(TEMPLATE, SERVICE, held('vc-2'))
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-2')
    expect(rec?.history).toHaveLength(1)
    expect(rec?.history[0].vcId).toBe('vc-1')
    expect(typeof rec?.history[0].replacedAt).toBe('string')
  })

  it('retireHeld sets revokedAt and clears held; a wrong vcId is a no-op', async () => {
    const store = createFsPolicyVcStore(dir)
    await store.putHeld(TEMPLATE, SERVICE, held('vc-1'))
    await store.retireHeld(TEMPLATE, SERVICE, 'other', '2026-12-14T01:00:00.000Z')
    expect((await store.get(TEMPLATE, SERVICE))?.held?.vcId).toBe('vc-1')
    await store.retireHeld(TEMPLATE, SERVICE, 'vc-1', '2026-12-14T01:00:00.000Z')
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held).toBeUndefined()
    expect(rec?.history).toEqual([{ vcId: 'vc-1', revokedAt: '2026-12-14T01:00:00.000Z' }])
    await store.retireHeld(TEMPLATE, 'did:zid:missing', 'vc-1', '2026-12-14T01:00:00.000Z')
    expect(await store.get(TEMPLATE, 'did:zid:missing')).toBeNull()
  })

  it('retireHeld stamps revokedAt on a history entry whose vcId was already replaced', async () => {
    const store = createFsPolicyVcStore(dir, () => new Date('2026-12-14T00:00:00.000Z'))
    await store.putHeld(TEMPLATE, SERVICE, held('vc-1'))
    await store.putHeld(TEMPLATE, SERVICE, held('vc-2'))
    await store.retireHeld(TEMPLATE, SERVICE, 'vc-1', '2026-12-14T01:00:00.000Z')
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(rec?.held?.vcId).toBe('vc-2')
    expect(rec?.history).toEqual([{ vcId: 'vc-1', replacedAt: '2026-12-14T00:00:00.000Z', revokedAt: '2026-12-14T01:00:00.000Z' }])
    // an entry that already has revokedAt keeps it
    await store.retireHeld(TEMPLATE, SERVICE, 'vc-1', '2026-12-14T09:00:00.000Z')
    expect((await store.get(TEMPLATE, SERVICE))?.history[0]?.revokedAt).toBe('2026-12-14T01:00:00.000Z')
  })

  it('history keeps the newest 10', async () => {
    const store = createFsPolicyVcStore(dir)
    for (let i = 0; i < 15; i++) await store.putHeld(TEMPLATE, SERVICE, held(`vc-${i}`))
    const rec = await store.get(TEMPLATE, SERVICE)
    expect(POLICY_VC_HISTORY_KEPT).toBe(10)
    expect(rec?.held?.vcId).toBe('vc-14')
    expect(rec?.history).toHaveLength(10)
    expect(rec?.history[0].vcId).toBe('vc-4')
    expect(rec?.history[9].vcId).toBe('vc-13')
  })

  it('pending lifecycle', async () => {
    const store = createFsPolicyVcStore(dir)
    expect(await store.listPending()).toEqual([])
    await store.setPending(TEMPLATE, SERVICE, pending())
    expect((await store.listPending()).map((r) => r.serviceDid)).toEqual([SERVICE])
    await store.clearPending(TEMPLATE, SERVICE)
    expect(await store.listPending()).toEqual([])
    expect(await store.list()).toHaveLength(1)
    await store.clearPending(TEMPLATE, 'did:zid:missing')
  })

  it('findHeld finds the PolicyVC under an older template, newest issuedAt first', async () => {
    const store = createFsPolicyVcStore(dir)
    expect(await store.findHeld(SERVICE)).toBeNull()
    await store.putHeld('did:zid:old-template', SERVICE, held('vc-old', '2026-11-01T00:00:00.000Z', SERVICE, 'did:zid:old-template'))
    await store.putHeld('did:zid:other', 'did:zid:other-service', held('vc-x', '2026-12-10T00:00:00.000Z', 'did:zid:other-service'))
    expect((await store.findHeld(SERVICE))?.held?.vcId).toBe('vc-old')
    await store.putHeld('did:zid:new-template', SERVICE, held('vc-new', '2026-12-05T00:00:00.000Z'))
    expect((await store.findHeld(SERVICE))?.held?.vcId).toBe('vc-new')
    await store.setPending('did:zid:p', SERVICE, pending())
    expect((await store.findHeld(SERVICE))?.held?.vcId).toBe('vc-new')
  })

  it('a missing file reads as null, never as an error', async () => {
    const store = createFsPolicyVcStore(dir)
    expect(await store.get(TEMPLATE, SERVICE)).toBeNull()
    expect(await store.findHeld(SERVICE)).toBeNull()
    expect(await store.list()).toEqual([])
  })

  it('a damaged file is an error on every read, and no write replaces it', async () => {
    const store = createFsPolicyVcStore(dir)
    await store.putHeld(TEMPLATE, SERVICE, held('vc-1'))
    const file = join(dir, policyVcFileName(TEMPLATE, SERVICE))
    for (const bad of ['{not json', '{"templateDid":1}', '[]']) {
      writeFileSync(file, bad)
      await expect(store.get(TEMPLATE, SERVICE)).rejects.toThrow(/cannot be read/)
      await expect(store.list()).rejects.toThrow(/cannot be read/)
      await expect(store.findHeld(SERVICE)).rejects.toThrow(/cannot be read/)
      await expect(store.putHeld(TEMPLATE, SERVICE, held('vc-2'))).rejects.toThrow(/cannot be read/)
      await expect(store.setPending(TEMPLATE, SERVICE, pending())).rejects.toThrow(/cannot be read/)
      await expect(store.clearPending(TEMPLATE, SERVICE)).rejects.toThrow(/cannot be read/)
      await expect(store.retireHeld(TEMPLATE, SERVICE, 'vc-1', 'x')).rejects.toThrow(/cannot be read/)
      expect(readFileSync(file, 'utf8')).toBe(bad)
    }
  })
})
