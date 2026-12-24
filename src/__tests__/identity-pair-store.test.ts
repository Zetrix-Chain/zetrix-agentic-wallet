import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  IdentityPairStoreError,
  createFsIdentityPairStore,
  identityPairStoreDir,
  type IdentityPair,
  type PairIdType,
} from '../clients/identity-pair-store'

const AGENT = 'did:zid:agent'
const CERT_TEMPLATE = 'did:zid:verified-agent-cert'

interface PairOverrides {
  certId?: string
  identityId?: string
  holder?: string
  type?: string
  /** The VC id saved next to the Identity VC, when it is not the VC's own. */
  identityVcId?: string
  /** The expiry saved next to the Identity VC; null saves none. */
  identityValidUntil?: string | null
}

const VALID_UNTIL = '2027-12-01T00:00:00Z'

function pair(idType: PairIdType, n = 1, over: PairOverrides = {}): IdentityPair {
  const pairId = `alpha-bot:${idType}`
  const certVcId = `cert-${idType}-${n}`
  const identityVcId = `identity-${idType}-${n}`
  // null builds the pair a damaged or older file would hold, which the type no longer allows.
  const identityValidUntil = (over.identityValidUntil === null ? {} : { validUntil: over.identityValidUntil ?? VALID_UNTIL }) as { validUntil: string }
  return {
    idType,
    pairId,
    agentCert: {
      templateId: CERT_TEMPLATE,
      vcId: certVcId,
      vc: {
        id: certVcId,
        validUntil: VALID_UNTIL,
        credentialSubject: { id: AGENT, '(azw)VerifiedAgentCert': { id: over.certId ?? pairId, agentName: 'alpha-bot', ownerVerified: 'true' } },
      },
      validUntil: VALID_UNTIL,
    },
    identityVc: {
      templateId: `did:zid:${idType}`,
      vcId: over.identityVcId ?? identityVcId,
      vc: {
        id: identityVcId,
        validUntil: VALID_UNTIL,
        credentialSubject: {
          id: over.holder ?? AGENT,
          '(azw)IdentityVc1.0.0': { id: over.identityId ?? pairId, ownerIdType: over.type ?? idType, documentNumber: 'SECRET-123' },
        },
      },
      ...identityValidUntil,
    },
    issuedAt: '2026-12-17T00:00:00Z',
  }
}

let root: string
let dir: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'identity-pair-store-test-'))
  dir = identityPairStoreDir(root, 'zetrix:testnet', 'ZTXagent')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('identity pair store', () => {
  it('holds nothing at first', async () => {
    const store = createFsIdentityPairStore(dir)
    expect(await store.get('PASSPORT')).toBeNull()
    expect(await store.list()).toEqual([])
  })

  it('keeps one pair per ID type, though both certs come from the same template', async () => {
    const store = createFsIdentityPairStore(dir)
    await store.put(pair('PASSPORT'))
    await store.put(pair('NATIONAL_ID'))
    expect((await createFsIdentityPairStore(dir).list()).map((p) => p.agentCert.vcId)).toEqual(['cert-NATIONAL_ID-1', 'cert-PASSPORT-1'])
  })

  it('replaces both credentials of one type together and leaves the other type alone', async () => {
    const store = createFsIdentityPairStore(dir)
    await store.put(pair('PASSPORT'))
    await store.put(pair('NATIONAL_ID'))
    await store.put(pair('PASSPORT', 2))
    expect(await store.get('PASSPORT')).toEqual(pair('PASSPORT', 2))
    expect(await store.get('NATIONAL_ID')).toEqual(pair('NATIONAL_ID'))
    expect(readdirSync(dir).sort()).toEqual(['national_id.json', 'passport.json'])
  })

  it.each([
    ['the cert has another id', { certId: 'alpha-bot:NATIONAL_ID' }, /same id/],
    ['the Identity VC has another id', { identityId: 'other-bot:PASSPORT' }, /same id/],
    ['the Identity VC was issued to another agent', { holder: 'did:zid:other' }, /same agent/],
    ['the Identity VC is of another type', { type: 'NATIONAL_ID' }, /another ID type/],
    ['the Identity VC is of another type, named the gateway way', { type: 'National ID' }, /another ID type/],
    ['the saved VC id is not the credential\'s own', { identityVcId: 'identity-PASSPORT-9' }, /VC id/],
    ['the Identity VC has no expiry saved', { identityValidUntil: null }, /expiry/],
    ['the saved expiry is not the credential\'s own', { identityValidUntil: '2099-01-01T00:00:00Z' }, /expiry/],
  ])('does not save a pair when %s, and keeps the old one', async (_why, over, message) => {
    const store = createFsIdentityPairStore(dir)
    await store.put(pair('PASSPORT'))
    await expect(store.put(pair('PASSPORT', 2, over))).rejects.toThrow(message)
    expect(await store.get('PASSPORT')).toEqual(pair('PASSPORT'))
  })

  it('saves an Identity VC that names its type the way the gateway writes it ("Passport")', async () => {
    const store = createFsIdentityPairStore(dir)
    await store.put(pair('PASSPORT', 1, { type: 'Passport' }))
    expect(await store.get('PASSPORT')).toEqual(pair('PASSPORT', 1, { type: 'Passport' }))
  })

  it('does not write outside its folder for an ID type it does not know', async () => {
    const bad = { ...pair('PASSPORT'), idType: '../../evil' as PairIdType }
    await expect(createFsIdentityPairStore(dir).put(bad)).rejects.toBeInstanceOf(IdentityPairStoreError)
    expect(existsSync(dir)).toBe(false)
  })

  it.each([
    ['cut short', (text: string) => text.slice(0, -20)],
    ['with one credential missing', (text: string) => JSON.stringify({ ...JSON.parse(text), identityVc: undefined })],
    ['holding the pair of another type', () => JSON.stringify(pair('NATIONAL_ID'))],
  ])('a file %s is an error, not "no pair", and repeats no personal data', async (_why, damage) => {
    const store = createFsIdentityPairStore(dir)
    await store.put(pair('PASSPORT'))
    const path = join(dir, 'passport.json')
    const damaged = damage(readFileSync(path, 'utf8'))
    writeFileSync(path, damaged)
    for (const read of [() => store.get('PASSPORT'), () => store.list()]) {
      const err = await read().then(
        () => undefined,
        (e: Error) => e,
      )
      expect(err).toBeInstanceOf(IdentityPairStoreError)
      expect(err?.message).not.toContain('SECRET-123')
    }
    expect(readFileSync(path, 'utf8')).toBe(damaged)
  })

  it('never shares a folder between agents or networks', () => {
    const dirs = [dir, identityPairStoreDir(root, 'zetrix:mainnet', 'ZTXagent'), identityPairStoreDir(root, 'zetrix:testnet', 'ZTXother')]
    expect(new Set(dirs).size).toBe(3)
  })

  it.skipIf(process.platform === 'win32')('is readable by its owner only, also in a folder that was open', async () => {
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    await createFsIdentityPairStore(dir).put(pair('PASSPORT'))
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, 'passport.json')).mode & 0o777).toBe(0o600)
  })
})
