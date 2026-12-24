import { describe, it, expect } from 'vitest'
import {
  buildPolicyVcSubject,
  checkPolicyChoices,
  compareServiceVersions,
  parseCardPolicy,
  parsePolicyVcTerms,
  reviewPolicyVc,
  sameTerms,
  settingValueFits,
  untilReview,
  type CardPolicy,
  type HeldPolicyVc,
  type OwnerSetting,
} from '../card-policy'

const SERVICE = 'did:zid:service'
const TEMPLATE = 'did:zid:policy-template'

const LIMIT = { type: 'number', description: 'Most to spend per booking', 'x-unit': 'currency', 'x-currency': 'ZTX' }
const ROOMS = { type: 'string', description: 'Room type', enum: ['single', 'double'] }

/** A card `zetrix.policy` as the registry would send it. */
function rawCard(overrides: Record<string, unknown> = {}) {
  return {
    templateDID: TEMPLATE,
    serviceVersion: '1.0.0',
    tier0: [{ tool: 'list_rooms', endpoint: '/rooms', description: 'List rooms' }],
    tier3: [
      {
        tool: 'book_room',
        endpoint: '/book',
        description: 'Book a room',
        ownerSettings: { type: 'object', properties: { maxSpend: LIMIT, roomType: ROOMS } },
      },
    ],
    recovery: [{ tool: 'cancel_booking', endpoint: '/cancel', description: 'Cancel a booking' }],
    ...overrides,
  }
}

function card(overrides: Record<string, unknown> = {}): CardPolicy {
  const read = parseCardPolicy(rawCard(overrides))
  if (!read.ok) throw new Error(read.problem)
  return read.policy
}

function held(overrides: Partial<HeldPolicyVc> = {}): HeldPolicyVc {
  return {
    templateId: TEMPLATE,
    serviceDid: SERVICE,
    serviceVersion: '1.0.0',
    ownerDid: 'did:zid:owner',
    tools: [
      { tool: 'list_rooms', tier: '0', endpoint: '/rooms', enable: true, policy: {} },
      { tool: 'book_room', tier: '3', endpoint: '/book', enable: true, policy: { maxSpend: 100, roomType: 'single' } },
    ],
    ...overrides,
  }
}

function settingsFor(schema: Record<string, unknown>): OwnerSetting | string {
  const read = parseCardPolicy(
    rawCard({ tier3: [{ tool: 'book_room', endpoint: '/book', description: 'Book', ownerSettings: { type: 'object', properties: { s1: schema } } }] }),
  )
  return read.ok ? read.policy.tools.find((t) => t.tool === 'book_room')!.ownerSettings[0]! : read.problem
}

describe('parseCardPolicy', () => {
  it('reads every tier and recovery in card order, with owner settings in their order', () => {
    const p = card()
    expect(p.templateDid).toBe(TEMPLATE)
    expect(p.serviceVersion).toBe('1.0.0')
    expect(p.tools.map((t) => [t.tool, t.tier])).toEqual([
      ['list_rooms', '0'],
      ['book_room', '3'],
      ['cancel_booking', 'recovery'],
    ])
    expect(p.tools[1].ownerSettings).toEqual([
      { key: 'maxSpend', description: 'Most to spend per booking', kind: 'number', currency: 'ZTX' },
      { key: 'roomType', description: 'Room type', kind: 'pickOne', options: ['single', 'double'] },
    ])
  })

  it('reads each C.5 setting shape', () => {
    const d = 'A setting'
    expect(settingsFor({ type: 'number', description: d })).toMatchObject({ kind: 'number' })
    expect(settingsFor({ type: 'boolean', description: d })).toMatchObject({ kind: 'boolean' })
    expect(settingsFor({ type: 'string', description: d })).toMatchObject({ kind: 'text' })
    expect(settingsFor({ type: 'string', format: 'date', description: d })).toMatchObject({ kind: 'date' })
    expect(settingsFor({ type: 'string', enum: ['a', 'b'], description: d })).toMatchObject({ kind: 'pickOne', options: ['a', 'b'] })
    expect(settingsFor({ type: 'array', items: { type: 'string', enum: ['a', 'b'] }, description: d })).toMatchObject({
      kind: 'pickMany',
      options: ['a', 'b'],
    })
    expect(settingsFor({ type: 'array', items: { type: 'string' }, maxItems: 5, description: d })).toMatchObject({ kind: 'textList', maxItems: 5 })
    expect(settingsFor({ type: 'array', items: { type: 'string', format: 'email' }, maxItems: 3, description: d })).toMatchObject({
      kind: 'textList',
      format: 'email',
    })
  })

  it('refuses the whole policy for a setting shape it does not know', () => {
    const d = 'A setting'
    for (const schema of [
      { type: 'integer', description: d },
      { type: 'number', 'x-unit': 'kg', description: d },
      { type: 'number', 'x-unit': 'currency', 'x-currency': 'ztx', description: d },
      { type: 'string', format: 'uri', description: d },
      { type: 'string', enum: [], description: d },
      { type: 'string', enum: ['a', 'a'], description: d },
      { type: 'array', items: { type: 'number' }, maxItems: 2, description: d },
      { type: 'array', items: { type: 'string' }, description: d },
      { type: 'array', items: { type: 'string' }, maxItems: 51, description: d },
      { type: 'array', items: { type: 'string', format: 'url' }, maxItems: 2, description: d },
      { type: 'boolean' },
    ]) {
      expect(typeof settingsFor(schema)).toBe('string')
    }
  })

  it('refuses a policy it cannot read exactly', () => {
    const refusals: [unknown, RegExp][] = [
      [null, /not an object/],
      [rawCard({ templateDID: 'not-a-did' }), /templateDID/],
      [rawCard({ serviceVersion: 'v1' }), /service version/],
      [rawCard({ serviceVersion: '1.0.0+build.1' }), /service version/],
      [rawCard({ tier1: 'book_room' }), /tier1 is not a list/],
      [rawCard({ tier1: [{ tool: 'b', endpoint: '/b', description: 'x' }] }), /no valid name/],
      [rawCard({ tier1: [{ tool: 'bb', endpoint: 'https://x/b', description: 'x' }] }), /endpoint path/],
      [rawCard({ tier1: [{ tool: 'bb', endpoint: '/b' }] }), /no description/],
      [rawCard({ tier1: [{ tool: 'list_rooms', endpoint: '/b', description: 'x' }] }), /on the card twice/],
      [
        rawCard({ tier0: [{ tool: 'look', endpoint: '/l', description: 'x', ownerSettings: { type: 'object', properties: {} } }] }),
        /cannot have owner settings/,
      ],
      [
        rawCard({ tier2: [{ tool: 'pay', endpoint: '/p', description: 'x', ownerSettings: { type: 'object', properties: { cap: LIMIT } } }] }),
        /money setting outside Tier 3 and 4/,
      ],
      [rawCard({ tier1: [{ tool: 'bb', endpoint: '/b', description: 'x', ownerSettings: { type: 'object', properties: { Bad: ROOMS } } }] }), /setting key/],
    ]
    for (const [raw, problem] of refusals) {
      const read = parseCardPolicy(raw)
      expect(read.ok).toBe(false)
      if (!read.ok) expect(read.problem).toMatch(problem)
    }
  })
})

describe('compareServiceVersions', () => {
  it('orders by SemVer 2.0 precedence, prereleases included', () => {
    const ascending = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.2.0', '1.10.0', '2.0.0']
    for (let i = 0; i < ascending.length - 1; i++) {
      expect(compareServiceVersions(ascending[i], ascending[i + 1])).toBe(-1)
      expect(compareServiceVersions(ascending[i + 1], ascending[i])).toBe(1)
    }
    expect(compareServiceVersions('1.2.3', '1.2.3')).toBe(0)
  })

  it('cannot order a version the registry would not accept', () => {
    expect(compareServiceVersions('1.0', '1.0.0')).toBeNull()
    expect(compareServiceVersions('1.0.0', '01.0.0')).toBeNull()
    expect(compareServiceVersions('1.0.0+b', '1.0.0')).toBeNull()
  })
})

describe('parsePolicyVcTerms', () => {
  const subject = {
    templateId: TEMPLATE,
    serviceDid: SERVICE,
    serviceVersion: '1.0.0',
    ownerDid: 'did:zid:owner',
    tier0: JSON.stringify([{ tool: 'list_rooms', endpoint: '/rooms', enable: true }]),
    tier3: [{ tool: 'book_room', endpoint: '/book', enable: false, policy: { maxSpend: 5 } }],
    tier4: '',
  }

  it('reads the tiers from JSON text or an already-parsed list', () => {
    expect(parsePolicyVcTerms(subject)).toEqual({
      ok: true,
      terms: {
        templateId: TEMPLATE,
        serviceDid: SERVICE,
        serviceVersion: '1.0.0',
        ownerDid: 'did:zid:owner',
        tools: [
          { tool: 'list_rooms', tier: '0', endpoint: '/rooms', enable: true, policy: {} },
          { tool: 'book_room', tier: '3', endpoint: '/book', enable: false, policy: { maxSpend: 5 } },
        ],
      },
    })
  })

  it('refuses terms it cannot read', () => {
    for (const bad of [
      null,
      { ...subject, templateId: 'x' },
      { ...subject, serviceDid: undefined },
      { ...subject, serviceVersion: '' },
      { ...subject, tier1: '[not json' },
      { ...subject, tier1: '{}' },
      { ...subject, tier1: [{ tool: 'xx', endpoint: '/x' }] },
      { ...subject, tier1: [{ tool: 'xx', endpoint: '/x', enable: true, policy: [] }] },
      { ...subject, tier1: [{ tool: 'list_rooms', endpoint: '/x', enable: true }] },
    ]) {
      expect(parsePolicyVcTerms(bad).ok).toBe(false)
    }
  })
})

describe('settingValueFits', () => {
  const s = (kind: OwnerSetting['kind'], extra: Partial<OwnerSetting> = {}): OwnerSetting => ({ key: 'k', description: 'd', kind, ...extra })
  it('takes only a value of the setting', () => {
    expect(settingValueFits(s('number'), 5)).toBe(true)
    expect(settingValueFits(s('number'), Infinity)).toBe(false)
    expect(settingValueFits(s('boolean'), 'true')).toBe(false)
    expect(settingValueFits(s('date'), '2026-02-28')).toBe(true)
    expect(settingValueFits(s('date'), '2026-02-30')).toBe(false)
    expect(settingValueFits(s('pickOne', { options: ['a'] }), 'b')).toBe(false)
    expect(settingValueFits(s('pickMany', { options: ['a', 'b'] }), ['a', 'b'])).toBe(true)
    expect(settingValueFits(s('pickMany', { options: ['a', 'b'] }), ['a', 'a'])).toBe(false)
    expect(settingValueFits(s('textList', { maxItems: 1 }), ['x', 'y'])).toBe(false)
  })
})

describe('reviewPolicyVc (BR-17)', () => {
  it('refuses a PolicyVC for another service', () => {
    expect(reviewPolicyVc({ serviceDid: 'did:zid:other', card: card(), held: held() })).toMatchObject({ status: 'not_for_this_service' })
  })

  it('is current at the same version, comparing nothing, when no snapshot shows the version was republished', () => {
    const added = card({ tier1: [{ tool: 'new_tool', endpoint: '/n', description: 'x' }] })
    const sameVersion = { status: 'current', cardVersion: '1.0.0', policyVcVersion: '1.0.0', cardNewer: false, basis: 'same_version' }
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: added, held: held() })).toEqual(sameVersion)
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: added, held: held(), builtFrom: added })).toEqual(sameVersion)
  })

  it('compares a same-version card that differs from the snapshot: the service republished that version', () => {
    const added = card({ tier1: [{ tool: 'new_tool', endpoint: '/n', description: 'x' }] })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: added, held: held(), builtFrom: card() })).toMatchObject({
      status: 'review_needed',
      cardOrder: 0,
      basis: 'snapshot',
      changes: [{ kind: 'tool_added', tool: 'new_tool', tier: '1' }],
    })
    // A republish that changes nothing the review compares keeps the PolicyVC.
    const reworded = card({ tier0: [{ tool: 'list_rooms', endpoint: '/rooms', description: 'Reworded' }] })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: reworded, held: held(), builtFrom: card() })).toMatchObject({ status: 'current', basis: 'snapshot' })
  })

  it('stays current on a higher version that changes no tool, tier, endpoint or setting', () => {
    const newer = card({ serviceVersion: '1.1.0', tier0: [{ tool: 'list_rooms', endpoint: '/rooms', description: 'Reworded description' }] })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: newer, held: held(), builtFrom: card() })).toMatchObject({
      status: 'current',
      cardNewer: true,
      basis: 'snapshot',
    })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: newer, held: held() })).toMatchObject({ status: 'current', basis: 'policy_vc' })
  })

  it('leaves recovery tools out of the comparison', () => {
    const newer = card({ serviceVersion: '1.1.0', recovery: [{ tool: 'undo', endpoint: '/undo', description: 'Undo' }] })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: newer, held: held(), builtFrom: card() })).toMatchObject({ status: 'current' })
  })

  it('asks for review when a tool is added or removed', () => {
    const added = card({ serviceVersion: '1.1.0', tier1: [{ tool: 'rate_stay', endpoint: '/rate', description: 'Rate' }] })
    const r1 = reviewPolicyVc({ serviceDid: SERVICE, card: added, held: held(), builtFrom: card() })
    expect(r1).toMatchObject({ status: 'review_needed', cardOrder: 1, changes: [{ kind: 'tool_added', tool: 'rate_stay', tier: '1' }] })

    const removed = card({ serviceVersion: '1.1.0', tier0: [] })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: removed, held: held(), builtFrom: card() })).toMatchObject({
      status: 'review_needed',
      changes: [{ kind: 'tool_removed', tool: 'list_rooms', tier: '0' }],
    })
  })

  it('asks for review when a tool changes tier or endpoint', () => {
    const retiered = card({
      serviceVersion: '1.1.0',
      tier3: [],
      tier4: [{ tool: 'book_room', endpoint: '/book', description: 'Book', ownerSettings: { type: 'object', properties: { maxSpend: LIMIT, roomType: ROOMS } } }],
    })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: retiered, held: held() })).toMatchObject({
      status: 'review_needed',
      changes: [{ kind: 'tier_changed', tool: 'book_room', from: '3', to: '4' }],
    })
    const moved = card({ serviceVersion: '1.1.0', tier0: [{ tool: 'list_rooms', endpoint: '/v2/rooms', description: 'List rooms' }] })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: moved, held: held() })).toMatchObject({
      status: 'review_needed',
      changes: [{ kind: 'endpoint_changed', tool: 'list_rooms', from: '/rooms', to: '/v2/rooms' }],
    })
  })

  it('asks for review when settings change, comparing exactly against the snapshot', () => {
    const changed = card({
      serviceVersion: '1.1.0',
      tier3: [
        {
          tool: 'book_room',
          endpoint: '/book',
          description: 'Book a room',
          ownerSettings: {
            type: 'object',
            properties: { maxSpend: { ...LIMIT, description: 'Most to spend per night' }, nights: { type: 'number', description: 'Most nights' } },
          },
        },
      ],
    })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: changed, held: held(), builtFrom: card() })).toMatchObject({
      status: 'review_needed',
      basis: 'snapshot',
      changes: [{ kind: 'settings_changed', tool: 'book_room', added: ['nights'], removed: ['roomType'], changed: ['maxSpend'] }],
    })
  })

  it('without a snapshot, checks an enabled tool’s settings by whether its held values still fit', () => {
    const narrowed = card({
      serviceVersion: '1.1.0',
      tier3: [
        {
          tool: 'book_room',
          endpoint: '/book',
          description: 'Book a room',
          ownerSettings: { type: 'object', properties: { maxSpend: LIMIT, roomType: { ...ROOMS, enum: ['double', 'suite'] } } },
        },
      ],
    })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: narrowed, held: held() })).toMatchObject({
      status: 'review_needed',
      basis: 'policy_vc',
      changes: [{ kind: 'settings_changed', tool: 'book_room', added: [], removed: [], changed: ['roomType'] }],
    })
    // A tool the PolicyVC does not enable holds no values, so its settings cannot be compared without a snapshot.
    const disabled = held({ tools: [held().tools[0], { ...held().tools[1], enable: false, policy: {} }] })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: narrowed, held: disabled })).toMatchObject({ status: 'current' })
  })

  it('compares tools, tiers and endpoints with the PolicyVC itself even when a snapshot drifted from it', () => {
    // The registry republished 1.0.0 (last writer wins in the cache): the snapshot no longer matches what is held.
    const drifted = {
      tier0: [],
      tier1: [{ tool: 'rate_stay', endpoint: '/rate', description: 'Rate' }],
      tier3: [],
      tier4: [{ tool: 'book_room', endpoint: '/v2/book', description: 'Book', ownerSettings: { type: 'object', properties: { maxSpend: LIMIT, roomType: ROOMS } } }],
    }
    const r = reviewPolicyVc({ serviceDid: SERVICE, card: card({ serviceVersion: '1.1.0', ...drifted }), held: held(), builtFrom: card(drifted) })
    expect(r).toMatchObject({ status: 'review_needed' })
    if (r.status !== 'review_needed') return
    expect(r.changes).toEqual(
      expect.arrayContaining([
        { kind: 'tool_removed', tool: 'list_rooms', tier: '0' },
        { kind: 'tool_added', tool: 'rate_stay', tier: '1' },
        { kind: 'tier_changed', tool: 'book_room', from: '3', to: '4' },
        { kind: 'endpoint_changed', tool: 'book_room', from: '/book', to: '/v2/book' },
      ]),
    )
    expect(r.changes).toHaveLength(4)
  })

  it('uses a snapshot tool’s settings only when its tier and endpoint match the PolicyVC, else the held values', () => {
    const narrowed = {
      tier3: [
        {
          tool: 'book_room',
          endpoint: '/book',
          description: 'Book a room',
          ownerSettings: { type: 'object', properties: { maxSpend: LIMIT, roomType: { ...ROOMS, enum: ['double', 'suite'] } } },
        },
      ],
    }
    // The snapshot's book_room sits at another endpoint, so it is not what the PolicyVC was built from.
    const strayed = card({ tier3: [{ ...narrowed.tier3[0], endpoint: '/other' }] })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: card({ serviceVersion: '1.1.0', ...narrowed }), held: held(), builtFrom: strayed })).toMatchObject({
      status: 'review_needed',
      changes: [{ kind: 'settings_changed', tool: 'book_room', added: [], removed: [], changed: ['roomType'] }],
    })
  })

  it('checks an enabled tool’s held values even when a drifted snapshot agrees with the card', () => {
    // The registry republished 1.0.0 with the same change the new card makes: the snapshot alone would see no change.
    const dropped = {
      tier3: [{ tool: 'book_room', endpoint: '/book', description: 'Book a room', ownerSettings: { type: 'object', properties: { roomType: ROOMS } } }],
    }
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: card({ serviceVersion: '1.1.0', ...dropped }), held: held(), builtFrom: card(dropped) })).toMatchObject({
      status: 'review_needed',
      changes: [{ kind: 'settings_changed', tool: 'book_room', added: [], removed: ['maxSpend'], changed: [] }],
    })
    const narrowed = {
      tier3: [
        {
          tool: 'book_room',
          endpoint: '/book',
          description: 'Book a room',
          ownerSettings: { type: 'object', properties: { maxSpend: LIMIT, roomType: { ...ROOMS, enum: ['double', 'suite'] } } },
        },
      ],
    }
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: card({ serviceVersion: '1.1.0', ...narrowed }), held: held(), builtFrom: card(narrowed) })).toMatchObject({
      status: 'review_needed',
      changes: [{ kind: 'settings_changed', tool: 'book_room', added: [], removed: [], changed: ['roomType'] }],
    })
  })

  it('ignores a snapshot of another version or template and falls back to the PolicyVC', () => {
    const newer = card({ serviceVersion: '1.1.0' })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: newer, held: held(), builtFrom: card({ serviceVersion: '0.9.0' }) })).toMatchObject({
      basis: 'policy_vc',
    })
  })

  it('asks for review when the template changed, even at the same version', () => {
    const r = reviewPolicyVc({ serviceDid: SERVICE, card: card({ templateDID: 'did:zid:new-template' }), held: held() })
    expect(r).toMatchObject({ status: 'review_needed', changes: [{ kind: 'template_changed', from: TEMPLATE, to: 'did:zid:new-template' }] })
  })

  it('still compares when the card version is lower than the PolicyVC’s', () => {
    const r = reviewPolicyVc({ serviceDid: SERVICE, card: card({ serviceVersion: '0.9.0', tier0: [] }), held: held() })
    expect(r).toMatchObject({ status: 'review_needed', cardOrder: -1 })
    expect(reviewPolicyVc({ serviceDid: SERVICE, card: card({ serviceVersion: '0.9.0' }), held: held() })).toMatchObject({
      status: 'current',
      cardNewer: false,
    })
  })
})

describe('untilReview', () => {
  it('keeps what the old PolicyVC allows and holds back the rest', () => {
    const c = card({
      serviceVersion: '1.1.0',
      tier0: [{ tool: 'list_rooms', endpoint: '/v2/rooms', description: 'List rooms' }],
      tier1: [
        { tool: 'rate_stay', endpoint: '/rate', description: 'Rate' },
        { tool: 'view_bill', endpoint: '/bill', description: 'Bill' },
      ],
      tier2: [{ tool: 'checkin', endpoint: '/in', description: 'Check in' }],
      tier3: [
        {
          tool: 'book_room',
          endpoint: '/book',
          description: 'Book a room',
          ownerSettings: { type: 'object', properties: { maxSpend: LIMIT, nights: { type: 'number', description: 'Most nights' } } },
        },
      ],
    })
    const h = held({
      tools: [
        ...held().tools,
        { tool: 'view_bill', tier: '2', endpoint: '/bill', enable: true, policy: {} },
        { tool: 'checkin', tier: '2', endpoint: '/in', enable: false, policy: {} },
      ],
    })
    expect(untilReview(c, h)).toEqual({
      notEnabled: [
        { tool: 'rate_stay', reason: 'new_tool' },
        { tool: 'view_bill', reason: 'tier_changed' },
        { tool: 'checkin', reason: 'not_enabled' },
      ],
      blocked: [
        { tool: 'list_rooms', reason: 'endpoint_changed' },
        { tool: 'book_room', reason: 'setting_without_value', keys: ['nights'] },
      ],
      enabled: [],
    })
    expect(untilReview(card(), held())).toEqual({ notEnabled: [], blocked: [], enabled: ['list_rooms', 'book_room'] })
  })
})

describe('checkPolicyChoices', () => {
  const c = () => card({ tier1: [{ tool: 'peek', endpoint: '/peek', description: 'Peek' }] })

  it('lists unlisted card tools as not enabled', () => {
    const r = checkPolicyChoices(c(), [])
    expect(r).toEqual({
      ok: true,
      tools: [
        { tool: 'list_rooms', tier: '0', endpoint: '/rooms', enable: false, policy: {} },
        { tool: 'peek', tier: '1', endpoint: '/peek', enable: false, policy: {} },
        { tool: 'book_room', tier: '3', endpoint: '/book', enable: false, policy: {} },
      ],
    })
  })

  it('accepts an enabled tool with all its settings', () => {
    const r = checkPolicyChoices(c(), [{ tool: 'book_room', enable: true, settings: { maxSpend: 5, roomType: 'double' } }])
    expect(r.ok && r.tools.find((t) => t.tool === 'book_room')).toEqual({
      tool: 'book_room',
      tier: '3',
      endpoint: '/book',
      enable: true,
      policy: { maxSpend: 5, roomType: 'double' },
    })
  })

  it('refuses a missing setting', () => {
    const r = checkPolicyChoices(c(), [{ tool: 'book_room', enable: true, settings: { maxSpend: 5 } }])
    expect(r).toEqual({ ok: false, problems: [{ kind: 'missing_setting', tool: 'book_room', keys: ['roomType'] }] })
  })

  it('refuses an invalid value', () => {
    const r = checkPolicyChoices(c(), [{ tool: 'book_room', enable: true, settings: { maxSpend: 5, roomType: 'suite' } }])
    expect(r).toEqual({ ok: false, problems: [{ kind: 'invalid_value', tool: 'book_room', key: 'roomType' }] })
  })

  it('refuses an extra setting key', () => {
    const r = checkPolicyChoices(c(), [{ tool: 'book_room', enable: true, settings: { maxSpend: 5, roomType: 'single', x: 1 } }])
    expect(r).toEqual({ ok: false, problems: [{ kind: 'extra_setting', tool: 'book_room', keys: ['x'] }] })
  })

  it('refuses unknown, recovery and duplicate tools', () => {
    const r = checkPolicyChoices(c(), [
      { tool: 'nope', enable: true },
      { tool: 'cancel_booking', enable: true },
      { tool: 'peek', enable: true },
      { tool: 'peek', enable: false },
    ])
    expect(r).toEqual({
      ok: false,
      problems: [
        { kind: 'unknown_tool', tool: 'nope' },
        { kind: 'recovery_tool', tool: 'cancel_booking' },
        { kind: 'duplicate_tool', tool: 'peek' },
      ],
    })
  })

  it('drops values of a tool that is not enabled', () => {
    const r = checkPolicyChoices(c(), [{ tool: 'book_room', enable: false, settings: { bogus: 1 } }])
    expect(r.ok && r.tools.find((t) => t.tool === 'book_room')).toMatchObject({ enable: false, policy: {} })
  })
})

describe('buildPolicyVcSubject', () => {
  it('round-trips through parsePolicyVcTerms', () => {
    const k = card()
    const checked = checkPolicyChoices(k, [{ tool: 'book_room', enable: true, settings: { maxSpend: 5, roomType: 'single' } }])
    if (!checked.ok) throw new Error('choices')
    const subject = buildPolicyVcSubject({ card: k, serviceDid: SERVICE, ownerDid: 'did:zid:owner', tools: checked.tools })
    for (const t of ['tier0', 'tier1', 'tier2', 'tier3', 'tier4'] as const) expect(typeof subject[t]).toBe('string')
    expect(subject.templateId).toBe(k.templateDid)
    expect(subject.tier3).not.toContain('cancel_booking')
    const read = parsePolicyVcTerms(subject)
    if (!read.ok) throw new Error(read.problem)
    expect(read.terms.tools).toEqual(checked.tools)
    expect(read.terms.ownerDid).toBe('did:zid:owner')
    expect(read.terms.serviceVersion).toBe('1.0.0')
    expect(read.terms.serviceDid).toBe(SERVICE)
    expect(Object.values(subject).join('')).not.toContain('cancel_booking')
  })
})

describe('sameTerms', () => {
  it('ignores order and policy key order', () => {
    const a = held().tools
    const b = [
      { ...a[1]!, policy: { roomType: 'single', maxSpend: 100 } },
      a[0]!,
    ]
    expect(sameTerms(a, b)).toBe(true)
    expect(sameTerms(a, [a[0]!, { ...a[1]!, enable: false }])).toBe(false)
    expect(sameTerms(a, [a[0]!])).toBe(false)
  })
})
