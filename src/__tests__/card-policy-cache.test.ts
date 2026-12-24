import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CARD_POLICY_VERSIONS_KEPT, cardPolicyFileName, createFsCardPolicySnapshotStore } from '../clients/card-policy-cache'
import { parseCardPolicy, reviewPolicyVc, type HeldPolicyVc } from '../card-policy'

const SERVICE = 'did:zid:service'
const TEMPLATE = 'did:zid:policy-template'

function card(serviceVersion: string, templateDID = TEMPLATE, endpoint = '/book') {
  return { templateDID, serviceVersion, tier1: [{ tool: 'book_room', endpoint, description: 'Book a room' }] }
}

let dir: string
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'card-policy-cache-test-')), 'card-policy')
})
afterEach(() => {
  rmSync(join(dir, '..'), { recursive: true, force: true })
})

describe('createFsCardPolicySnapshotStore', () => {
  it('keeps each version apart and returns exactly the one asked for', async () => {
    const store = createFsCardPolicySnapshotStore(dir)
    expect(await store.get(SERVICE, TEMPLATE, '1.0.0')).toBeNull()
    expect(await store.put(SERVICE, card('1.0.0', TEMPLATE, '/v1/book'))).toBe('saved')
    expect(await store.put(SERVICE, card('1.1.0', TEMPLATE, '/v2/book'))).toBe('saved')
    expect((await store.get(SERVICE, TEMPLATE, '1.0.0'))?.tools[0].endpoint).toBe('/v1/book')
    expect((await store.get(SERVICE, TEMPLATE, '1.1.0'))?.tools[0].endpoint).toBe('/v2/book')
    expect(await store.get(SERVICE, TEMPLATE, '2.0.0')).toBeNull()
    expect(await store.get('did:zid:other', TEMPLATE, '1.0.0')).toBeNull()
    expect(await store.get(SERVICE, 'did:zid:other-template', '1.0.0')).toBeNull()
  })

  it('keeps the first copy of a version: a later save with other content is a republish and is not written', async () => {
    const store = createFsCardPolicySnapshotStore(dir)
    expect(await store.put(SERVICE, card('1.0.0', TEMPLATE, '/old'))).toBe('saved')
    const before = readFileSync(join(dir, cardPolicyFileName(TEMPLATE, SERVICE)), 'utf8')
    expect(await store.put(SERVICE, card('1.0.0', TEMPLATE, '/new'))).toBe('republished')
    expect((await store.get(SERVICE, TEMPLATE, '1.0.0'))?.tools[0].endpoint).toBe('/old')
    expect(readFileSync(join(dir, cardPolicyFileName(TEMPLATE, SERVICE)), 'utf8')).toBe(before)
  })

  it('treats the same card policy sent again as unchanged, whatever its key order', async () => {
    const store = createFsCardPolicySnapshotStore(dir)
    await store.put(SERVICE, card('1.0.0'))
    const { tier1, serviceVersion, templateDID } = card('1.0.0')
    expect(await store.put(SERVICE, { tier1, serviceVersion, templateDID })).toBe('unchanged')
  })

  it('lets a review see a same-version republish that changed only a setting’s currency', async () => {
    const store = createFsCardPolicySnapshotStore(dir)
    const limit = (currency: string) => ({
      templateDID: TEMPLATE,
      serviceVersion: '1.0.0',
      tier3: [
        {
          tool: 'book_room',
          endpoint: '/book',
          description: 'Book a room',
          ownerSettings: {
            type: 'object',
            properties: { maxSpend: { type: 'number', description: 'Most to spend per booking', 'x-unit': 'currency', 'x-currency': currency } },
          },
        },
      ],
    })
    await store.put(SERVICE, limit('ZTX'))
    expect(await store.put(SERVICE, limit('USD'))).toBe('republished')
    const live = parseCardPolicy(limit('USD'))
    if (!live.ok) throw new Error(live.problem)
    const held: HeldPolicyVc = {
      templateId: TEMPLATE,
      serviceDid: SERVICE,
      serviceVersion: '1.0.0',
      ownerDid: null,
      tools: [{ tool: 'book_room', tier: '3', endpoint: '/book', enable: true, policy: { maxSpend: 100 } }],
    }
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: live.policy, held, builtFrom: await store.get(SERVICE, TEMPLATE, '1.0.0') })).toMatchObject({
      status: 'review_needed',
      cardOrder: 0,
      changes: [{ kind: 'settings_changed', tool: 'book_room', added: [], removed: [], changed: ['maxSpend'] }],
    })
  })

  it('saves nothing for a card policy it cannot read', async () => {
    const store = createFsCardPolicySnapshotStore(dir)
    expect(await store.put(SERVICE, { templateDID: TEMPLATE, serviceVersion: 'not semver' })).toBe('unreadable')
    expect(await store.put(SERVICE, null)).toBe('unreadable')
    expect(() => readdirSync(dir)).toThrow()
  })

  it(`keeps only the newest ${CARD_POLICY_VERSIONS_KEPT} versions, ordered by SemVer`, async () => {
    const store = createFsCardPolicySnapshotStore(dir)
    // Saved out of order, with a prerelease that sorts below its release.
    const versions = ['1.10.0', '1.2.0', '1.9.0', '1.0.0', '1.11.0-rc.1', '1.11.0', ...Array.from({ length: 8 }, (_, i) => `1.${i + 3}.0`)]
    for (const v of versions) await store.put(SERVICE, card(v))
    const file = JSON.parse(readFileSync(join(dir, cardPolicyFileName(TEMPLATE, SERVICE)), 'utf8'))
    expect(file.snapshots.map((s: { serviceVersion: string }) => s.serviceVersion)).toEqual([
      '1.11.0',
      '1.11.0-rc.1',
      '1.10.0',
      '1.9.0',
      '1.8.0',
      '1.7.0',
      '1.6.0',
      '1.5.0',
      '1.4.0',
      '1.3.0',
    ])
    expect(await store.get(SERVICE, TEMPLATE, '1.2.0')).toBeNull()
  })

  it('keeps every one of many parallel saves, leaving one valid file and no temp files', async () => {
    const store = createFsCardPolicySnapshotStore(dir)
    await Promise.all(Array.from({ length: CARD_POLICY_VERSIONS_KEPT }, (_, i) => store.put(SERVICE, card(`2.${i}.0`))))
    for (let i = 0; i < CARD_POLICY_VERSIONS_KEPT; i++) expect(await store.get(SERVICE, TEMPLATE, `2.${i}.0`)).not.toBeNull()
    expect(readdirSync(dir)).toEqual([cardPolicyFileName(TEMPLATE, SERVICE)])
  })

  it('drops a damaged entry and reads a damaged file as empty, then writes over it', async () => {
    const path = join(dir, cardPolicyFileName(TEMPLATE, SERVICE))
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, JSON.stringify({ templateDid: TEMPLATE, serviceDid: SERVICE, snapshots: [{ junk: true }, card('1.0.0')] }))
    const store = createFsCardPolicySnapshotStore(dir)
    expect(await store.get(SERVICE, TEMPLATE, '1.0.0')).not.toBeNull()
    writeFileSync(path, 'not json')
    expect(await store.get(SERVICE, TEMPLATE, '1.0.0')).toBeNull()
    expect(await store.put(SERVICE, card('1.1.0'))).toBe('saved')
    expect(await store.get(SERVICE, TEMPLATE, '1.1.0')).not.toBeNull()
  })

  it('never returns a file written for another template or service under this name', async () => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, cardPolicyFileName(TEMPLATE, SERVICE)),
      JSON.stringify({ templateDid: TEMPLATE, serviceDid: 'did:zid:someone-else', snapshots: [card('1.0.0')] }),
    )
    expect(await createFsCardPolicySnapshotStore(dir).get(SERVICE, TEMPLATE, '1.0.0')).toBeNull()
  })

  // Windows has no POSIX modes to check.
  it.skipIf(process.platform === 'win32')('keeps files 0600 and the folder 0700, tightening a folder that was looser', async () => {
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    await createFsCardPolicySnapshotStore(dir).put(SERVICE, card('1.0.0'))
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, cardPolicyFileName(TEMPLATE, SERVICE))).mode & 0o777).toBe(0o600)
  })
})
