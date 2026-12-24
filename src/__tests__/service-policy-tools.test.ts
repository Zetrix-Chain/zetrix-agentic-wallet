import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFsPolicyVcStore, policyVcFileName } from '../clients/policy-vc-store'
import { createTools, type ToolDeps } from '../mcp-tools'
import { VERIFIED_AGENT_CERT } from '../orchestrator/preflight'
import type { HttpGet } from '../clients/registry-client'
import type { CardPolicySnapshotStore } from '../clients/card-policy-cache'
import type { PolicyVcRecord, PolicyVcStore, PendingPolicyVcOp, HeldPolicyVcRecord } from '../clients/policy-vc-store'
import type { CardPolicy, HeldPolicyVc } from '../card-policy'
import { parseCardPolicy } from '../card-policy'

const ID = '0b6f6c0e-3c1a-4f7e-9d2a-5a1b2c3d4e5f'
const SERVICE = 'did:zid:w'
const TEMPLATE = 'did:zid:tpl'
const NOW = new Date('2026-12-14T10:00:00Z')

const ITEM = {
  id: ID,
  type: 'mcp_server',
  name: 'Weather MCP',
  description: 'Forecasts.',
  endpoint: 'https://weather.example.com/mcp',
  capabilityTags: [],
  didZid: SERVICE,
  requiredCredential: 'basic',
  allowedClaims: ['agentName'],
  registryController: 'Telco B',
  agentCardUrl: `https://agent-registry.myegdev2.com/v1/entries/${ID}/agent-card.json`,
}

function reply(status: number, body: unknown): ReturnType<HttpGet> {
  return Promise.resolve({ ok: status < 300, status, headers: { get: () => null }, body: new Response(JSON.stringify(body)).body })
}

const CARD = {
  name: 'Weather MCP',
  description: 'Forecasts.',
  services: [{ name: 'MCP', endpoint: 'https://weather.example.com/mcp' }, { name: 'DID', endpoint: SERVICE }],
  x402Support: false,
  active: true,
  supportedTrust: [],
  zetrix: {
    entryType: 'mcp_server',
    listingState: 'Listed',
    registryController: 'Telco B',
    capabilityTags: [],
    requiredCredential: 'basic',
    allowedClaims: ['agentName'],
    didZid: { did: SERVICE },
  },
}

const LIMIT = { type: 'number', description: 'Most per call', 'x-unit': 'currency', 'x-currency': 'USD' }
const rawPolicy = (over: Record<string, unknown> = {}) => ({
  templateDID: TEMPLATE,
  serviceVersion: '1.0.0',
  tier1: [{ tool: 'forecast', endpoint: '/forecast', description: 'Get a forecast' }],
  tier3: [{ tool: 'book', endpoint: '/book', description: 'Book', ownerSettings: { type: 'object', properties: { limit: LIMIT } } }],
  recovery: [{ tool: 'undo_book', endpoint: '/undo', description: 'Undo a booking' }],
  ...over,
})
const cardOf = (policy: unknown) => ({ ...CARD, zetrix: { ...CARD.zetrix, policy } })

function parsed(raw: unknown): CardPolicy {
  const r = parseCardPolicy(raw)
  if (!r.ok) throw new Error(r.problem)
  return r.policy
}

function terms(over: Partial<HeldPolicyVc> = {}): HeldPolicyVc {
  return {
    templateId: TEMPLATE,
    serviceDid: SERVICE,
    serviceVersion: '1.0.0',
    ownerDid: 'did:zid:owner',
    tools: [
      { tool: 'forecast', tier: '1', endpoint: '/forecast', enable: true, policy: {} },
      { tool: 'book', tier: '3', endpoint: '/book', enable: true, policy: { limit: 50 } },
    ],
    ...over,
  }
}

function heldRecord(t: HeldPolicyVc, builtFrom?: CardPolicy): HeldPolicyVcRecord {
  return {
    vc: {},
    vcId: 'vc-1',
    issuedAt: '2026-12-01T00:00:00Z',
    validUntil: '2027-06-01T00:00:00Z',
    terms: t,
    subject: {} as never,
    ...(builtFrom ? { builtFrom } : {}),
  }
}

/** Records keyed by template, as the real store files them; lookups by service span templates. */
function memStore(initial: PolicyVcRecord[] = []): PolicyVcStore & { recs: Map<string, PolicyVcRecord> } {
  const recs = new Map(initial.map((r) => [r.templateDid, r]))
  const s = {
    recs,
    get: async (t: string) => recs.get(t) ?? null,
    findHeld: async () => [...recs.values()].find((r) => r.held) ?? null,
    putHeld: async () => undefined,
    retireHeld: async (t: string, _s: string, vcId: string) => {
      const r = recs.get(t)
      if (r?.held?.vcId === vcId) {
        const { held: _h, ...rest } = r
        recs.set(t, rest)
      }
    },
    setPending: async (t: string, _s: string, p: PendingPolicyVcOp) => {
      recs.set(t, { ...(recs.get(t) ?? { templateDid: t, serviceDid: SERVICE, history: [] }), pending: p })
    },
    clearPending: async (t: string) => {
      const r = recs.get(t)
      if (r) delete r.pending
    },
    listPending: async () => [...recs.values()].filter((r) => r.pending),
    list: async () => [...recs.values()],
  }
  return s as unknown as PolicyVcStore & { recs: Map<string, PolicyVcRecord> }
}

const rec = (over: Partial<PolicyVcRecord> = {}): PolicyVcRecord => ({ templateDid: TEMPLATE, serviceDid: SERVICE, history: [], ...over })

function setup(opts: { raw?: unknown; noPolicy?: boolean; record?: PolicyVcRecord | PolicyVcRecord[]; verified?: boolean; ownerDid?: string | null; verifiedTemplate?: boolean; snapshots?: CardPolicySnapshotStore; mbi?: Record<string, unknown>; store?: PolicyVcStore } = {}) {
  const store = (opts.store ?? memStore(opts.record ? [opts.record].flat() : [])) as ReturnType<typeof memStore>
  const scheduler = { schedule: vi.fn(), resumeAll: vi.fn(), stop: vi.fn() }
  const mbi = { applyChallenge: vi.fn(), revoke: vi.fn(), revokeStatus: vi.fn(), quote: vi.fn(), ...opts.mbi }
  const get: HttpGet = () => reply(200, opts.noPolicy ? CARD : cardOf(opts.raw ?? rawPolicy()))
  const t = createTools({
    config: {
      holderDid: 'did:zid:me',
      zetrixAddress: 'ZTX3me',
      network: 'zetrix:testnet',
      ...(opts.ownerDid === null ? {} : { ownerDid: opts.ownerDid ?? 'did:zid:owner' }),
      ...(opts.verifiedTemplate === false ? {} : { agentCertVerifiedTemplateId: 'did:zid:verified-tpl' }),
    },
    registry: { baseUrl: 'https://agent-registry.myegdev2.com', get },
    ...(opts.snapshots ? { cardPolicySnapshots: opts.snapshots } : {}),
    findHeldCredential: async (c: string) => (opts.verified === false || c !== VERIFIED_AGENT_CERT ? undefined : { label: 'Verified Agent Cert', validUntil: '2027-12-01T00:00:00Z' }),
    policyVc: {
      store,
      scheduler,
      ops: { mbi, signBlob: vi.fn(async () => ({ signBlob: 'sig', publicKey: 'pk' })), signRequest: vi.fn(), store, now: () => NOW, sleep: async () => undefined },
    },
  } as unknown as ToolDeps)
  return { t, store, scheduler, mbi }
}

describe('get_service_policy', () => {
  it('groups tools by tier and marks recovery tools owner only', async () => {
    const { t } = setup({})
    const out = (await t.get_service_policy({ id: ID })) as any
    expect(out.serviceDid).toBe(SERVICE)
    expect(out.templateDid).toBe(TEMPLATE)
    expect(out.serviceVersion).toBe('1.0.0')
    expect(out.tiers.map((x: any) => x.tier)).toEqual(['1', '3'])
    expect(out.tiers[1].tools[0]).toMatchObject({ tool: 'book', endpoint: '/book', description: 'Book', ownerSettings: [{ key: 'limit' }] })
    expect(out.ownerOnly).toEqual(['undo_book'])
    expect(JSON.stringify(out.tiers)).not.toContain('undo_book')
  })

  it('none_held with no PolicyVC', async () => {
    const { t } = setup({})
    const out = (await t.get_service_policy({ id: ID })) as any
    expect(out.held).toBeNull()
    expect(out.review).toEqual({ status: 'none_held' })
    expect(out.pending).toBeUndefined()
  })

  it('current on a version bump with no tool change', async () => {
    const { t } = setup({ raw: rawPolicy({ serviceVersion: '1.1.0' }), record: rec({ held: heldRecord(terms(), parsed(rawPolicy())) }) })
    const out = (await t.get_service_policy({ id: ID })) as any
    expect(out.review.status).toBe('current')
    expect(out.serviceVersion).toBe('1.1.0')
    expect(out.held).toEqual({ vcId: 'vc-1', validUntil: '2027-06-01T00:00:00Z', serviceVersion: '1.0.0' })
    const book = out.tiers[1].tools[0]
    expect(book.current).toEqual({ enable: true, policy: { limit: 50 } })
  })

  it('review_needed with untilReview on a tool change', async () => {
    const changed = rawPolicy({ serviceVersion: '1.1.0', tier2: [{ tool: 'cancel', endpoint: '/cancel', description: 'Cancel' }] })
    const { t } = setup({ raw: changed, record: rec({ held: heldRecord(terms(), parsed(rawPolicy())) }) })
    const out = (await t.get_service_policy({ id: ID })) as any
    expect(out.review.status).toBe('review_needed')
    expect(out.review.changes).toEqual([{ kind: 'tool_added', tool: 'cancel', tier: '2' }])
    expect(out.review.untilReview.notEnabled).toEqual([{ tool: 'cancel', reason: 'new_tool' }])
    expect(out.tiers.find((x: any) => x.tier === '2').tools[0].current).toBeUndefined()
  })

  it('uses the snapshot cache when the record has no builtFrom', async () => {
    const snapshots = { put: vi.fn(async () => ({}) as never), get: vi.fn(async () => parsed(rawPolicy())) }
    const { t } = setup({ record: rec({ held: heldRecord(terms()) }), snapshots })
    await t.get_service_policy({ id: ID })
    expect(snapshots.get).toHaveBeenCalledWith(SERVICE, TEMPLATE, '1.0.0')
    expect(snapshots.put).toHaveBeenCalledWith(SERVICE, rawPolicy())
  })

  it('shows a pending replace and a failed one', async () => {
    const replace: PendingPolicyVcOp = {
      op: 'replace',
      stage: 'revoking',
      attempts: 1,
      nextAt: '2026-12-14T11:00:00Z',
      subject: {} as never,
      terms: terms(),
      validUntil: '2027-06-01T00:00:00Z',
      builtFrom: parsed(rawPolicy()),
    }
    const a = setup({ record: rec({ held: heldRecord(terms()), pending: replace }) })
    const pend = ((await a.t.get_service_policy({ id: ID })) as any).pending
    expect(pend).toMatchObject({ op: 'replace', stage: 'revoking', nextAt: '2026-12-14T11:00:00Z' })
    expect(pend.failed).toBeUndefined()
    expect(typeof pend.message).toBe('string')

    const b = setup({ record: rec({ held: heldRecord(terms()), pending: { ...replace, failed: true } }) })
    const failed = ((await b.t.get_service_policy({ id: ID })) as any).pending
    expect(failed).toMatchObject({ op: 'replace', failed: true })
    expect(failed.message).toContain('not applied, ask the owner to confirm again')
    expect(failed.message).toMatch(/old PolicyVC could not be revoked, so it still applies/)
    expect(failed.message).not.toMatch(/no PolicyVC is in force/)
  })

  it('a failed replace at the issuing stage says nothing is in force and asks to confirm again', async () => {
    const issuing: PendingPolicyVcOp = {
      op: 'replace', stage: 'issuing', oldVcId: 'vc-1', attempts: 3, nextAt: '2026-12-14T11:00:00Z', failed: true,
      subject: {} as never, terms: terms(), validUntil: '2027-06-01T00:00:00Z', builtFrom: parsed(rawPolicy()),
    }
    const a = setup({ record: rec({ pending: issuing }) })
    const msg = ((await a.t.get_service_policy({ id: ID })) as any).pending.message as string
    expect(msg).toMatch(/already revoked/)
    expect(msg).toMatch(/no PolicyVC is in force now/)
    expect(msg).toMatch(/confirm the settings again/)
    expect(msg).not.toMatch(/still applies/)
    const { oldVcId: _o, ...first } = issuing
    const b = setup({ record: rec({ pending: first as PendingPolicyVcOp }) })
    const msg2 = ((await b.t.get_service_policy({ id: ID })) as any).pending.message as string
    expect(msg2).toMatch(/no PolicyVC is in force now/)
    expect(msg2).not.toMatch(/still applies/)
  })

  it('a failed revoke_old says the new PolicyVC is in place and the old one is not confirmed revoked', async () => {
    const op: PendingPolicyVcOp = { op: 'revoke_old', vcId: 'vc-0', attempts: 3, nextAt: '2026-12-14T11:00:00Z', failed: true }
    const a = setup({ record: rec({ held: heldRecord(terms()), pending: op }) })
    const msg = ((await a.t.get_service_policy({ id: ID })) as any).pending.message as string
    expect(msg).toMatch(/new PolicyVC is in place/)
    expect(msg).toMatch(/old one could not be confirmed revoked/)
    expect(msg).not.toMatch(/not applied/)
  })

  it('a damaged record file makes get_service_policy and set_service_policy refuse and leaves the file as it is', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'svc-policy-corrupt-'))
    try {
      const store = createFsPolicyVcStore(dir)
      const file = join(dir, policyVcFileName(TEMPLATE, SERVICE))
      writeFileSync(file, '{not json')
      const mbi = { quote: vi.fn(), applyChallenge: vi.fn(), revoke: vi.fn(), revokeStatus: vi.fn() }
      const { t } = setup({ store, mbi })
      const got = (await t.get_service_policy({ id: ID })) as { error?: string }
      expect(got.error).toMatch(/cannot be read/)
      const set = (await t.set_service_policy({ id: ID, tools: [{ tool: 'forecast', enable: true }, { tool: 'book', enable: true, settings: { limit: 50 } }] })) as { error?: string }
      expect(set.error).toMatch(/cannot be read/)
      const set2 = (await t.set_service_policy({ id: ID, tools: [{ tool: 'forecast', enable: true }, { tool: 'book', enable: true, settings: { limit: 50 } }], confirmId: 'x' })) as { error?: string }
      expect(set2.error).toMatch(/cannot be read/)
      expect(readFileSync(file, 'utf8')).toBe('{not json')
      expect(mbi.applyChallenge).not.toHaveBeenCalled()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs a due pending op', async () => {
    const pending: PendingPolicyVcOp = { op: 'revoke_old', vcId: 'vc-1', attempts: 0, nextAt: '2026-12-14T09:00:00Z' }
    const mbi = {
      revoke: vi.fn(async () => ({ ok: true })),
      revokeStatus: vi.fn(async () => ({ revoked: true })),
    }
    const { t, scheduler } = setup({ record: rec({ held: heldRecord(terms()), pending }), mbi })
    const out = (await t.get_service_policy({ id: ID })) as any
    expect(mbi.revoke).toHaveBeenCalledWith('vc-1', expect.any(String), expect.anything())
    // The revoke_old completed: the held PolicyVC is retired, so nothing is held and nothing is pending.
    expect(out.held).toBeNull()
    expect(out.review).toEqual({ status: 'none_held' })
    expect(out.pending).toBeUndefined()
    expect(scheduler.schedule).not.toHaveBeenCalled()
  })

  it('hands a still-pending op to the retry scheduler', async () => {
    const pending: PendingPolicyVcOp = { op: 'revoke_old', vcId: 'vc-1', attempts: 0, nextAt: '2026-12-14T09:00:00Z' }
    const mbi = { revoke: vi.fn(async () => ({})), revokeStatus: vi.fn(async () => ({ revoked: false })) }
    const { t, scheduler } = setup({ record: rec({ held: heldRecord(terms()), pending }), mbi })
    const out = (await t.get_service_policy({ id: ID })) as any
    expect(out.pending).toMatchObject({ op: 'revoke_old' })
    expect(scheduler.schedule).toHaveBeenCalledWith(TEMPLATE, SERVICE, expect.any(String))
  })

  it('review_needed when the card moved to a different template', async () => {
    const { t } = setup({ raw: rawPolicy({ templateDID: 'did:zid:tpl2' }), record: rec({ held: heldRecord(terms()) }) })
    const out = (await t.get_service_policy({ id: ID })) as any
    expect(out.review.status).toBe('review_needed')
    expect(out.review.changes[0]).toMatchObject({ kind: 'template_changed', from: TEMPLATE, to: 'did:zid:tpl2' })
  })

  it('finds a replace filed under the new template while the held PolicyVC is under the old one', async () => {
    const NEW = 'did:zid:tpl2'
    const pending: PendingPolicyVcOp = {
      op: 'replace', stage: 'revoking', oldVcId: 'vc-1', attempts: 0, nextAt: '2026-12-14T09:00:00Z',
      subject: {} as never, terms: terms({ templateId: NEW }), validUntil: '2027-06-01T00:00:00Z', builtFrom: parsed(rawPolicy({ templateDID: NEW })),
    }
    const mbi = { revoke: vi.fn(async () => ({})), revokeStatus: vi.fn(async () => ({ revoked: false })) }
    const { t, scheduler } = setup({
      raw: rawPolicy({ templateDID: NEW }),
      record: [rec({ held: heldRecord(terms()) }), rec({ templateDid: NEW, pending })],
      mbi,
    })
    const out = (await t.get_service_policy({ id: ID })) as any
    expect(mbi.revoke).toHaveBeenCalledWith('vc-1', expect.any(String), expect.anything())
    expect(out.pending).toMatchObject({ op: 'replace', stage: 'revoking' })
    expect(scheduler.schedule).toHaveBeenCalledWith(NEW, SERVICE, expect.any(String))
  })

  it('schedules a pending that is not due yet and does not run it', async () => {
    const pending: PendingPolicyVcOp = { op: 'revoke_old', vcId: 'vc-1', attempts: 1, nextAt: '2026-12-14T11:00:00Z' }
    const mbi = { revoke: vi.fn(), revokeStatus: vi.fn() }
    const { t, scheduler } = setup({ record: rec({ held: heldRecord(terms()), pending }), mbi })
    const out = (await t.get_service_policy({ id: ID })) as any
    expect(mbi.revoke).not.toHaveBeenCalled()
    expect(out.pending).toMatchObject({ op: 'revoke_old', nextAt: '2026-12-14T11:00:00Z' })
    expect(scheduler.schedule).toHaveBeenCalledWith(TEMPLATE, SERVICE, '2026-12-14T11:00:00Z')
  })

  it('verified is false without a Verified Agent Cert', async () => {
    const { t } = setup({ verified: false })
    expect(((await t.get_service_policy({ id: ID })) as any).verified).toBe(false)
    const ok = setup({})
    expect(((await ok.t.get_service_policy({ id: ID })) as any).verified).toBe(true)
  })

  it('answers registry errors like get_registry_entry', async () => {
    const none = createTools({ config: { holderDid: 'did:zid:me', zetrixAddress: 'ZTX3me', network: 'zetrix:testnet' } } as unknown as ToolDeps)
    expect(await none.get_service_policy({ id: ID })).toMatchObject({ error: expect.stringMatching(/registry/i) })
    const bad = setup({})
    expect(await bad.t.get_service_policy({ id: 'nope' })).toMatchObject({ found: false, reason: 'bad_id' })
  })
})

describe('a service with no tool permissions', () => {
  const NONE = { found: true, id: ID, name: 'Weather MCP', serviceDid: SERVICE }

  it('get_service_policy says the service lists none', async () => {
    const { t } = setup({ noPolicy: true })
    const out = (await t.get_service_policy({ id: ID })) as any
    expect(out).toEqual({ ...NONE, message: 'This service lists no tool permissions, so there are none to show or set.' })
  })

  it('set_service_policy changes nothing and says why, with no summary or confirmId', async () => {
    const { t, mbi } = setup({ noPolicy: true })
    const out = (await t.set_service_policy({ id: ID, tools: [{ tool: 'forecast', enable: true }], confirmId: 'x' })) as any
    expect(out).toEqual({ ...NONE, changed: false, reason: 'This service lists no tool permissions to set. Nothing was changed.' })
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
  })

  it('keeps policyProblem when the card policy cannot be read', async () => {
    const { t, mbi } = setup({ raw: { serviceVersion: '1.0.0' } })
    const got = (await t.get_service_policy({ id: ID })) as any
    expect(got).toMatchObject({ ...NONE, policyProblem: expect.stringMatching(/^The service's tool permissions cannot be read: /), message: expect.stringMatching(/cannot be read/) })
    expect(got.policy).toBeUndefined()
    const set = (await t.set_service_policy({ id: ID, tools: [] })) as any
    expect(set).toMatchObject({ ...NONE, changed: false, policyProblem: got.policyProblem, reason: expect.stringMatching(/Nothing was changed\.$/) })
    expect(set.confirmId).toBeUndefined()
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
  })

  it('an entry that is not listed keeps the not_found result', async () => {
    const get: HttpGet = () => reply(404, { error: 'not found' })
    const t = createTools({ config: { holderDid: 'did:zid:me', zetrixAddress: 'ZTX3me', network: 'zetrix:testnet' }, registry: { baseUrl: 'https://agent-registry.myegdev2.com', get } } as unknown as ToolDeps)
    const notFound = { found: false, reason: 'not_found', message: 'No listed entry has this id (it may have been removed).' }
    expect(await t.get_service_policy({ id: ID })).toEqual(notFound)
    expect(await t.set_service_policy({ id: ID, tools: [] })).toEqual(notFound)
  })
})

describe('set_service_policy', () => {
  const CHOICES = [
    { tool: 'forecast', enable: true },
    { tool: 'book', enable: true, settings: { limit: 50 } },
  ]
  const OFF = terms({
    tools: [
      { tool: 'forecast', tier: '1', endpoint: '/forecast', enable: false, policy: {} },
      { tool: 'book', tier: '3', endpoint: '/book', enable: false, policy: {} },
    ],
  })
  const issuedMbi = () => ({
    quote: vi.fn(async () => ({ paymentRequired: false })),
    applyChallenge: vi.fn(async () => ({ issued: { vcId: 'vc-new', verifiableCredential: {} } })),
    revoke: vi.fn(async () => ({ eventId: 'e' })),
    revokeStatus: vi.fn(async () => ({ revoked: true })),
  })
  const pendingOp = (over: Record<string, unknown> = {}): PendingPolicyVcOp =>
    ({ op: 'replace', stage: 'issuing', subject: {}, terms: terms(), validUntil: '2027-01-01T00:00:00Z', builtFrom: parsed(rawPolicy()), attempts: 1, nextAt: '2026-12-14T10:05:00Z', ...over }) as PendingPolicyVcOp

  it('refuses a missing setting', async () => {
    const { t } = setup()
    const r = (await t.set_service_policy({ id: ID, tools: [{ tool: 'forecast', enable: true }, { tool: 'book', enable: true }] })) as { error: string; problems: string[] }
    expect(r.error).toBeDefined()
    expect(r.problems.join(' ')).toContain('limit')
  })

  it('refuses an invalid value', async () => {
    const { t } = setup()
    const r = (await t.set_service_policy({ id: ID, tools: [{ tool: 'book', enable: true, settings: { limit: 'lots' } }] })) as { problems: string[] }
    expect(r.problems.join(' ')).toContain('limit')
  })

  it('refuses an unknown tool', async () => {
    const { t } = setup()
    const r = (await t.set_service_policy({ id: ID, tools: [{ tool: 'nope', enable: true }] })) as { problems: string[] }
    expect(r.problems.join(' ')).toContain('nope')
  })

  it('refuses a recovery tool', async () => {
    const { t } = setup()
    const r = (await t.set_service_policy({ id: ID, tools: [{ tool: 'undo_book', enable: true }] })) as { problems: string[] }
    expect(r.problems.join(' ')).toContain('undo_book')
  })

  it('refuses a Basic agent with the Verified Agent Cert message', async () => {
    const { t } = setup({ verified: false })
    expect(await t.set_service_policy({ id: ID, tools: CHOICES })).toEqual({ error: 'Spending and PolicyVCs need a Verified Agent Cert.' })
  })

  it('says not available on this network without a verified template', async () => {
    const { t } = setup({ verifiedTemplate: false })
    expect(((await t.set_service_policy({ id: ID, tools: CHOICES })) as { error: string }).error).toContain('not available on this network yet')
  })

  it('refuses without ownerDid', async () => {
    const { t } = setup({ ownerDid: null })
    expect(((await t.set_service_policy({ id: ID, tools: CHOICES })) as { error: string }).error).toContain('owner')
  })

  it('refuses while a change is retrying, even one filed under another template', async () => {
    const { t, mbi } = setup({ record: [rec({ held: heldRecord(terms()) }), rec({ templateDid: 'did:zid:other', pending: pendingOp() })] })
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { error: string }
    expect(r.error).toContain('still being applied')
    expect(r.error).toContain('2026-12-14T10:05:00Z')
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
  })

  it('a failed pending does not block, and is cleared before issuing', async () => {
    const mbi = issuedMbi()
    const { t, store } = setup({ record: rec({ pending: pendingOp({ failed: true }) }), mbi })
    const first = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { status: string; confirmId: string }
    expect(first.status).toBe('OWNER_CONFIRMATION_REQUIRED')
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId })) as { status: string }
    expect(r.status).toBe('issued')
    expect(store.recs.get(TEMPLATE)?.pending).toBeUndefined()
  })

  it('a failed revoke_old is revoked before the new PolicyVC is issued, so no third PolicyVC stays live', async () => {
    const mbi = issuedMbi()
    const old: PendingPolicyVcOp = { op: 'revoke_old', vcId: 'vc-0', attempts: 3, nextAt: '2026-12-14T09:00:00Z', failed: true }
    const { t, store } = setup({ record: rec({ held: heldRecord(OFF), pending: old }), mbi })
    const first = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { confirmId: string }
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId })) as { status: string }
    expect(r.status).toBe('issued')
    const revoked = mbi.revoke.mock.calls.map((c) => (c as unknown[])[0])
    expect(revoked).toEqual(['vc-0', 'vc-1'])
    expect(store.recs.get(TEMPLATE)?.pending).toBeUndefined()
  })

  it('refuses, changing nothing, while a failed revoke_old still cannot be revoked', async () => {
    const mbi = { ...issuedMbi(), revokeStatus: vi.fn(async () => ({ revoked: false })) }
    const old: PendingPolicyVcOp = { op: 'revoke_old', vcId: 'vc-0', attempts: 3, nextAt: '2026-12-14T09:00:00Z', failed: true }
    const { t, store } = setup({ record: rec({ held: heldRecord(OFF), pending: old }), mbi })
    const first = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { confirmId: string }
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId })) as { error: string }
    expect(r.error).toContain('could not be confirmed revoked')
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    expect(mbi.revoke.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['vc-0'])
    expect(store.recs.get(TEMPLATE)?.pending).toEqual(old)
    expect(store.recs.get(TEMPLATE)?.held?.vcId).toBe('vc-1')
  })

  it('a service version bump with the same choices is not NO_CHANGE, and the new PolicyVC carries the new version', async () => {
    const mbi = issuedMbi()
    const { t, store } = setup({ raw: rawPolicy({ serviceVersion: '1.1.0' }), record: rec({ held: heldRecord(terms()) }), mbi })
    const putHeld = vi.spyOn(store, 'putHeld')
    const first = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { status: string; confirmId: string }
    expect(first.status).toBe('OWNER_CONFIRMATION_REQUIRED')
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId })) as { status: string }
    expect(r.status).toBe('issued')
    const written = putHeld.mock.calls.at(-1)?.[2] as HeldPolicyVcRecord
    expect(written.terms.serviceVersion).toBe('1.1.0')
  })

  it('NO_CHANGE when the choices equal the held terms', async () => {
    const { t, mbi } = setup({ record: rec({ held: heldRecord(terms()) }) })
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { status: string }
    expect(r.status).toBe('NO_CHANGE')
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
  })

  it('phase 1 summary carries the Tier 4 and no-amount notes', async () => {
    const raw = rawPolicy({ tier4: [{ tool: 'wipe', endpoint: '/wipe', description: 'Wipe' }] })
    const { t } = setup({ raw })
    const r = (await t.set_service_policy({ id: ID, tools: [{ tool: 'wipe', enable: true }] })) as { status: string; summary: { notes: string[] }; confirmId: string }
    expect(r.status).toBe('OWNER_CONFIRMATION_REQUIRED')
    expect(r.summary.notes).toContain('wipe asks the owner on every call')
    expect(r.summary.notes).toContain('wipe has no owner amount limit')
    expect(r.confirmId).toMatch(/^[0-9a-f]{16}$/)
  })

  it('a matching confirmId issues', async () => {
    const mbi = issuedMbi()
    const { t } = setup({ mbi })
    const first = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { confirmId: string }
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId })) as { status: string; vcId: string; message: string }
    expect(r).toMatchObject({ status: 'issued', vcId: 'vc-new' })
    expect(r.message).toContain('issued')
    expect(mbi.applyChallenge).toHaveBeenCalledTimes(1)
    expect(mbi.revoke).not.toHaveBeenCalled()
  })

  it('hands a pending issue to the scheduler and says the service cannot be used', async () => {
    const mbi = { ...issuedMbi(), applyChallenge: vi.fn(async () => ({ accepts: [] })) }
    const { t, scheduler } = setup({ mbi })
    const first = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { confirmId: string }
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId })) as { status: string; message: string }
    expect(r.status).toBe('issue_pending')
    expect(r.message).toContain('cannot be used until the new one is issued')
    expect(scheduler.schedule).toHaveBeenCalledTimes(1)
    expect(scheduler.schedule).toHaveBeenCalledWith(TEMPLATE, SERVICE, expect.any(String))
  })

  it('phase 2 refuses when a change started after phase 1', async () => {
    const mbi = issuedMbi()
    const { t, store } = setup({ mbi })
    const first = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { confirmId: string }
    // The change appears after phase 2's own pre-lock checks, so only the re-read inside the lock can see it.
    const findHeld = store.findHeld
    store.findHeld = async (d: string) => {
      store.recs.set('did:zid:other', rec({ templateDid: 'did:zid:other', pending: pendingOp() }))
      return findHeld(d)
    }
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId })) as { error: string }
    expect(r.error).toContain('still being applied')
    expect(r.error).toContain('2026-12-14T10:05:00Z')
    expect(mbi.applyChallenge).not.toHaveBeenCalled()
    expect(mbi.revoke).not.toHaveBeenCalled()
  })

  describe('a stale confirmId', () => {
    const STALE = 'This summary is out of date. Show the owner the new summary and ask again.'
    async function idFor(opts: Parameters<typeof setup>[0]) {
      const { t } = setup(opts)
      return ((await t.set_service_policy({ id: ID, tools: CHOICES })) as { confirmId: string }).confirmId
    }
    async function expectRefused(opts: Parameters<typeof setup>[0], confirmId: string, choices = CHOICES) {
      const mbi = issuedMbi()
      const { t } = setup({ ...opts, mbi })
      const r = (await t.set_service_policy({ id: ID, tools: choices, confirmId })) as { error: string; status: string; confirmId: string; summary: unknown }
      expect(r.error).toBe(STALE)
      expect(r.status).toBe('OWNER_CONFIRMATION_REQUIRED')
      expect(r.confirmId).not.toBe(confirmId)
      expect(r.summary).toBeDefined()
      expect(mbi.applyChallenge).not.toHaveBeenCalled()
      expect(mbi.revoke).not.toHaveBeenCalled()
    }

    it('is refused after the card version changed', async () => {
      const id = await idFor({})
      await expectRefused({ raw: rawPolicy({ serviceVersion: '1.1.0' }) }, id)
    })

    it('is refused after the choices changed', async () => {
      const id = await idFor({})
      await expectRefused({}, id, [{ tool: 'forecast', enable: true }, { tool: 'book', enable: true, settings: { limit: 60 } }])
    })

    it('is refused after the held PolicyVC changed', async () => {
      const id = await idFor({ record: rec({ held: heldRecord(OFF) }) })
      await expectRefused({ record: rec({ held: { ...heldRecord(OFF), vcId: 'vc-2' } }) }, id)
    })
  })

  it('revokes a PolicyVC held under the old template', async () => {
    const old = { ...OFF, templateId: 'did:zid:old-tpl' }
    const mbi = issuedMbi()
    const { t, store } = setup({ record: rec({ templateDid: 'did:zid:old-tpl', held: heldRecord(old) }), mbi })
    const first = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { confirmId: string; summary: { effect: string } }
    expect(first.summary.effect).toContain('revoked first')
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId })) as { status: string; revokedVcId: string }
    expect(r).toMatchObject({ status: 'issued', revokedVcId: 'vc-1' })
    expect(mbi.revoke).toHaveBeenCalledWith('vc-1', expect.any(String), expect.anything())
    expect(store.recs.get('did:zid:old-tpl')?.held).toBeUndefined()
  })

  it('refused_paid after the old one was revoked says no PolicyVC is held now', async () => {
    const mbi = { ...issuedMbi(), applyChallenge: vi.fn(async () => ({ accepts: [{ maxAmountRequired: '5' }] })) }
    const { t } = setup({ record: rec({ held: heldRecord(OFF) }), mbi })
    const first = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { confirmId: string }
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId })) as { status: string; message: string; reason: string }
    expect(r.status).toBe('refused_paid')
    expect(r.reason).toContain('no PolicyVC is held now')
    expect(r.message).toContain('so no PolicyVC is held now')
  })

  it('refused_paid at the quote stage says nothing was changed and the old one still applies', async () => {
    const mbi = { ...issuedMbi(), quote: vi.fn(async () => ({ paymentRequired: true, accepts: [{ maxAmountRequired: '5' }] })) }
    const { t } = setup({ record: rec({ held: heldRecord(OFF) }), mbi })
    const first = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { confirmId: string }
    const r = (await t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId })) as { status: string; message: string }
    expect(r.status).toBe('refused_paid')
    expect(r.message).toContain('nothing was changed')
    expect(r.message).toContain('old PolicyVC still applies')
    expect(r.message).not.toContain('no PolicyVC is held now')
    expect(mbi.revoke).not.toHaveBeenCalled()
  })

  it('two phase-2 calls with the same confirmId issue once; the second is out of date', async () => {
    const mbi = issuedMbi()
    const { t, store } = setup({ mbi })
    // Make the issue visible to later reads, as the real store does.
    store.putHeld = async (tpl, svc, h) => {
      store.recs.set(tpl, { ...(store.recs.get(tpl) ?? rec({ templateDid: tpl })), serviceDid: svc, held: h })
    }
    const first = (await t.set_service_policy({ id: ID, tools: CHOICES })) as { confirmId: string }
    const [a, b] = (await Promise.all([
      t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId }),
      t.set_service_policy({ id: ID, tools: CHOICES, confirmId: first.confirmId }),
    ])) as Array<{ status: string; error?: string; confirmId?: string }>
    expect(a.status).toBe('issued')
    expect(b.error).toBe('This summary is out of date. Show the owner the new summary and ask again.')
    expect(b.status).toBe('OWNER_CONFIRMATION_REQUIRED')
    expect(b.confirmId).not.toBe(first.confirmId)
    expect(mbi.applyChallenge).toHaveBeenCalledTimes(1)
    expect(mbi.revoke).not.toHaveBeenCalled()
  })
})
