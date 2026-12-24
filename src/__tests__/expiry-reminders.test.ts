import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  EXPIRY_LEAD_DAYS,
  createFsShownReminderStore,
  parseExpiryReminders,
  takeExpiryReminders,
  type ShownReminderStore,
} from '../expiry-reminders'
import { TESTNET_AGENT_CERT_BASIC_TEMPLATE_ID, TESTNET_AGENT_CERT_VERIFIED_TEMPLATE_ID } from '../agent-cert-templates'
import type { CachedVc } from '../clients/vc-cache'
import type { IdentityPair } from '../clients/identity-pair-store'

const NOW = new Date('2026-12-21T00:00:00Z')
const DAY = 86_400_000
const inDays = (d: number) => new Date(NOW.getTime() + d * DAY).toISOString()
const at = (days: number) => () => new Date(NOW.getTime() + days * DAY)

function memoryShown(initial: string[] = []): ShownReminderStore & { keys: Set<string> } {
  const keys = new Set(initial)
  return {
    keys,
    async load() {
      return new Set(keys)
    },
    async save(next) {
      keys.clear()
      for (const k of next) keys.add(k)
    },
  }
}

function cacheOf(entries: CachedVc[]) {
  return { get: async () => null, set: async () => {}, remove: async () => {}, list: async () => entries }
}

const cached = (templateId: string, vcId: string, validUntil?: string, claims: Record<string, unknown> = {}): CachedVc => ({
  templateId,
  vcId,
  vc: { id: vcId, credentialSubject: { id: 'did:zid:agent', basicAgentCert: claims } },
  issuedAt: NOW.toISOString(),
  ...(validUntil ? { validUntil } : {}),
})

const verified = (vcId: string, validUntil?: string) => cached(TESTNET_AGENT_CERT_VERIFIED_TEMPLATE_ID, vcId, validUntil)

function pairOf(idType: 'NATIONAL_ID' | 'PASSPORT', certUntil: string, identityUntil: string): IdentityPair {
  return {
    idType,
    pairId: 'alpha-bot:' + idType,
    issuedAt: NOW.toISOString(),
    agentCert: { templateId: TESTNET_AGENT_CERT_VERIFIED_TEMPLATE_ID, vcId: `cert-${idType}`, vc: { id: 'c' }, validUntil: certUntil },
    identityVc: {
      templateId: 'did:zid:identity',
      vcId: `idvc-${idType}`,
      vc: { id: 'i', credentialSubject: { id: 'did:zid:agent', identity: { ownerName: 'ALI BIN ABU', ownerId: '900101-01-1234' } } },
      validUntil: identityUntil,
    },
  }
}

const pairsOf = (pairs: IdentityPair[]) => ({ get: async () => null, put: async () => {}, remove: async () => {}, list: async () => pairs })

const base = { verifiedTemplateId: TESTNET_AGENT_CERT_VERIFIED_TEMPLATE_ID, now: () => NOW }

describe('parseExpiryReminders', () => {
  it('is on by default and for any value but off', () => {
    expect(parseExpiryReminders(undefined)).toBe(true)
    expect(parseExpiryReminders('')).toBe(true)
    expect(parseExpiryReminders('on')).toBe(true)
    expect(parseExpiryReminders('30,7')).toBe(true)
  })

  it('accepts "off" (and none, false, 0) to turn reminders off', () => {
    for (const v of ['off', ' OFF ', 'none', 'false', '0']) expect(parseExpiryReminders(v)).toBe(false)
  })
})

describe('takeExpiryReminders', () => {
  it('follows PRD 2.9 BR-18: Identity VC at 30 days, Verified Agent Cert at 30 days and on the day, Basic none', () => {
    expect(EXPIRY_LEAD_DAYS).toEqual({ 'Identity VC': [30], 'Verified Agent Cert': [30, 0], 'Basic Agent Cert': [] })
  })

  it('reminds about a Verified Agent Cert 30 days out, once, saying it cannot be renewed', async () => {
    const shown = memoryShown()
    const cache = cacheOf([verified('vc-ver', inDays(20))])
    const first = await takeExpiryReminders({ ...base, cache, shown })
    expect(first).toEqual([
      expect.objectContaining({ credential: 'Verified Agent Cert', vcId: 'vc-ver', validUntil: inDays(20), daysLeft: 20, leadDays: 30 }),
    ])
    expect(first[0].message).toContain('20 days')
    expect(first[0].message).toContain('cannot be renewed')
    expect(first[0].message).toContain('request_agent_cert_verification')
    expect(await takeExpiryReminders({ ...base, cache, shown })).toEqual([])
  })

  it('no 7-day reminder: after the 30-day one, the next is on the day it expires, once', async () => {
    const shown = memoryShown()
    const cache = cacheOf([verified('vc-ver', inDays(20))])
    expect(await takeExpiryReminders({ ...base, cache, shown })).toHaveLength(1)
    // 6 days left, then 2 days left: nothing.
    expect(await takeExpiryReminders({ ...base, now: at(14), cache, shown })).toEqual([])
    expect(await takeExpiryReminders({ ...base, now: at(18), cache, shown })).toEqual([])
    // 12 hours left: the on-the-day reminder.
    const onTheDay = await takeExpiryReminders({ ...base, now: at(19.5), cache, shown })
    expect(onTheDay).toEqual([expect.objectContaining({ credential: 'Verified Agent Cert', daysLeft: 1, leadDays: 0 })])
    expect(onTheDay[0].message).toContain('within a day')
    expect(await takeExpiryReminders({ ...base, now: at(19.9), cache, shown })).toEqual([])
  })

  it('a cert first seen on its last day gets the on-the-day reminder only', async () => {
    const shown = memoryShown()
    const cache = cacheOf([verified('vc-ver', inDays(0.5))])
    expect(await takeExpiryReminders({ ...base, cache, shown })).toEqual([expect.objectContaining({ leadDays: 0 })])
    expect(await takeExpiryReminders({ ...base, cache, shown })).toEqual([])
  })

  it('the last Verified Agent Cert held says to replace it to keep the tool permissions; one with a later cert held does not', async () => {
    const alone = await takeExpiryReminders({ ...base, cache: cacheOf([verified('only', inDays(10))]), shown: memoryShown() })
    expect(alone[0].message).toContain('last Verified Agent Cert')
    expect(alone[0].message).toContain('tool permissions')

    const replaced = await takeExpiryReminders({
      ...base,
      cache: cacheOf([verified('old', inDays(10)), verified('new', inDays(365))]),
      shown: memoryShown(),
    })
    expect(replaced).toEqual([expect.objectContaining({ vcId: 'old' })])
    expect(replaced[0].message).not.toContain('last Verified Agent Cert')
  })

  it('two Verified certs that both expire soon: the one that expires later is the last', async () => {
    const out = await takeExpiryReminders({
      ...base,
      cache: cacheOf([verified('first', inDays(10)), verified('second', inDays(20))]),
      shown: memoryShown(),
    })
    expect(out.map((r) => [r.vcId, r.message.includes('last Verified Agent Cert')])).toEqual([
      ['first', false],
      ['second', true],
    ])
  })

  it('a later cert still cached after a full revoke does not take the "last" warning from the cert actually held', async () => {
    const asked: string[] = []
    const revoked = async (vcId: string) => (asked.push(vcId), vcId === 'newer-revoked')
    const out = await takeExpiryReminders({
      ...base,
      cache: cacheOf([verified('older', inDays(20)), verified('newer-revoked', inDays(365))]),
      shown: memoryShown(),
      revoked,
    })
    expect(out).toEqual([expect.objectContaining({ vcId: 'older' })])
    expect(out[0].message).toContain('last Verified Agent Cert')
    // Each status is asked once per call.
    expect(asked).toEqual(['older', 'newer-revoked'])
  })

  it('a later cert that is not revoked still clears the "last" warning; one whose status cannot be read does not', async () => {
    const cache = cacheOf([verified('older', inDays(20)), verified('newer', inDays(365))])
    const live = await takeExpiryReminders({ ...base, cache, shown: memoryShown(), revoked: async () => false })
    expect(live[0].message).not.toContain('last Verified Agent Cert')

    const unknown = async (vcId: string) => (vcId === 'newer' ? Promise.reject(new Error('MBI down')) : false)
    const out = await takeExpiryReminders({ ...base, cache, shown: memoryShown(), revoked: unknown })
    expect(out).toEqual([expect.objectContaining({ vcId: 'older' })])
    expect(out[0].message).toContain('last Verified Agent Cert')
  })

  it('never reminds about a Basic Agent Cert', async () => {
    const cache = cacheOf([cached(TESTNET_AGENT_CERT_BASIC_TEMPLATE_ID, 'vc-basic', inDays(20))])
    expect(await takeExpiryReminders({ ...base, cache, shown: memoryShown() })).toEqual([])
    expect(await takeExpiryReminders({ ...base, now: at(19.5), cache, shown: memoryShown() })).toEqual([])
  })

  it('says nothing about a credential outside the lead time, without an expiry, already expired, or with a bad date', async () => {
    const shown = memoryShown()
    const cache = cacheOf([verified('far', inDays(31)), verified('none')])
    const expired = cacheOf([verified('gone', inDays(-1))])
    const bad = cacheOf([verified('bad', 'not a date')])
    expect(await takeExpiryReminders({ ...base, cache, shown })).toEqual([])
    expect(await takeExpiryReminders({ ...base, cache: expired, shown })).toEqual([])
    expect(await takeExpiryReminders({ ...base, cache: bad, shown })).toEqual([])
  })

  it('ignores cached credentials that are not an Agent Cert', async () => {
    const cache = cacheOf([cached('did:zid:some-other-template', 'other', inDays(2))])
    expect(await takeExpiryReminders({ ...base, cache, shown: memoryShown() })).toEqual([])
  })

  it('reminds about the Agent Cert and Identity VC of each owner check, naming the ID type and no personal claim', async () => {
    const shown = memoryShown()
    const identityPairs = pairsOf([pairOf('PASSPORT', inDays(5), inDays(25))])
    const out = await takeExpiryReminders({ ...base, identityPairs, shown })
    expect(out).toEqual([
      expect.objectContaining({ credential: 'Verified Agent Cert', vcId: 'cert-PASSPORT', idType: 'PASSPORT', daysLeft: 5, leadDays: 30 }),
      expect.objectContaining({ credential: 'Identity VC', vcId: 'idvc-PASSPORT', idType: 'PASSPORT', daysLeft: 25, leadDays: 30 }),
    ])
    const text = JSON.stringify(out)
    expect(text).not.toContain('ALI BIN ABU')
    expect(text).not.toContain('900101')
    expect(out[1].message).toContain('passport')
    // No credential itself is returned.
    expect(out.every((r) => !('vc' in r))).toBe(true)
  })

  it('an Identity VC gets no on-the-day reminder', async () => {
    const shown = memoryShown()
    const identityPairs = pairsOf([pairOf('NATIONAL_ID', inDays(300), inDays(20))])
    expect(await takeExpiryReminders({ ...base, identityPairs, shown })).toEqual([
      expect.objectContaining({ credential: 'Identity VC', leadDays: 30 }),
    ])
    expect(await takeExpiryReminders({ ...base, now: at(19.5), identityPairs, shown })).toEqual([])
  })

  it('a paired cert that is also in the cache is reminded about once', async () => {
    const identityPairs = pairsOf([pairOf('NATIONAL_ID', inDays(5), inDays(90))])
    const cache = cacheOf([verified('cert-NATIONAL_ID', inDays(5))])
    const out = await takeExpiryReminders({ ...base, cache, identityPairs, shown: memoryShown() })
    expect(out).toEqual([expect.objectContaining({ vcId: 'cert-NATIONAL_ID', idType: 'NATIONAL_ID' })])
  })

  it('a store that cannot be read still answers, and a damaged pair file does not hide the cache', async () => {
    const shown: ShownReminderStore = {
      load: async () => {
        throw new Error('disk')
      },
      save: async () => {
        throw new Error('disk')
      },
    }
    const identityPairs = { get: async () => null, put: async () => {}, remove: async () => {}, list: async () => Promise.reject(new Error('damaged')) }
    const cache = cacheOf([verified('vc-ver', inDays(2))])
    expect(await takeExpiryReminders({ ...base, cache, identityPairs, shown })).toHaveLength(1)
  })

  it('a pair whose cert is revoked (the Identity VC revoke still owed) reminds about the Identity VC only, not the cached cert', async () => {
    const pair = { ...pairOf('NATIONAL_ID', inDays(5), inDays(6)), agentCertRevokedAt: NOW.toISOString() }
    const cache = cacheOf([verified('cert-NATIONAL_ID', inDays(5))])
    const out = await takeExpiryReminders({ ...base, cache, identityPairs: pairsOf([pair]), shown: memoryShown() })
    expect(out).toEqual([expect.objectContaining({ credential: 'Identity VC', vcId: 'idvc-NATIONAL_ID' })])
  })

  it('a cert still cached after a full revoke is not reminded about, and its status is not asked again', async () => {
    const shown = memoryShown()
    const asked: string[] = []
    const revoked = async (vcId: string) => (asked.push(vcId), vcId === 'cert-gone')
    const cache = cacheOf([verified('cert-gone', inDays(5)), verified('cert-live', inDays(6))])
    const out = await takeExpiryReminders({ ...base, cache, shown, revoked })
    expect(out).toEqual([expect.objectContaining({ vcId: 'cert-live' })])
    expect(await takeExpiryReminders({ ...base, cache, shown, revoked })).toEqual([])
    expect(asked).toEqual(['cert-gone', 'cert-live'])
  })

  it('a revoke status that cannot be read holds the reminder back until a later call can read it', async () => {
    const shown = memoryShown()
    const cache = cacheOf([verified('vc-ver', inDays(5))])
    const down = async () => Promise.reject(new Error('MBI down'))
    expect(await takeExpiryReminders({ ...base, cache, shown, revoked: down })).toEqual([])
    expect(shown.keys.size).toBe(0)
    const out = await takeExpiryReminders({ ...base, cache, shown, revoked: async () => false })
    expect(out).toEqual([expect.objectContaining({ vcId: 'vc-ver' })])
  })

  it('forgets credentials no longer held, so the record does not grow', async () => {
    const shown = memoryShown(['gone|2026-01-01T00:00:00.000Z|30'])
    const cache = cacheOf([verified('vc-ver', inDays(2))])
    await takeExpiryReminders({ ...base, cache, shown })
    expect([...shown.keys]).toEqual([`vc-ver|${inDays(2)}|30`])
  })
})

describe('createFsShownReminderStore', () => {
  it('saves and loads what was shown; a missing or damaged file reads as nothing shown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'expiry-'))
    const path = join(dir, 'sub', 'shown.json')
    const store = createFsShownReminderStore(path)
    expect(await store.load()).toEqual(new Set())
    await store.save(new Set(['a|b|30']))
    expect(await store.load()).toEqual(new Set(['a|b|30']))
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ shown: ['a|b|30'] })
    writeFileSync(path, '{not json')
    expect(await store.load()).toEqual(new Set())
  })
})
