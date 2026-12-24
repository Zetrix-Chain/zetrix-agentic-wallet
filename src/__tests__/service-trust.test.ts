/**
 * The Service Cert and the verified endpoints, before the wallet shares anything with a service or pays it: the matching
 * rules, the Service Cert's own endpoint list (JSON text in a string attribute), and pay_and_fetch naming a listed service.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createTools } from '../mcp-tools.js'
import { checkServiceCert, isVerifiedEndpoint, parseEndpointList } from '../orchestrator/service-trust.js'
import { describeToolError } from '../tool-error.js'

type Json = Record<string, unknown>

const published = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'registry-0.4.0.json'), 'utf8')) as { card: Json; search: { items: Json[] } }
const ENTRY = published.search.items[0].id as string
const CERT = ((published.card.zetrix as Json).serviceCert as Json).reference as string
const LISTED = 'https://claims-agent.example.com/v1/claims'

describe('isVerifiedEndpoint', () => {
  const list = ['https://svc.example.com/mcp', 'https://svc.example.com/v1/quote/']

  it.each([
    'https://svc.example.com/mcp',
    'https://SVC.example.com/mcp',
    'https://svc.example.com:443/mcp',
    'https://svc.example.com/mcp/',
    'https://svc.example.com/v1/quote',
    'https://svc.example.com/mcp?x=1#y',
  ])('accepts %s', (url) => expect(isVerifiedEndpoint(url, list)).toBe(true))

  it.each([
    'https://svc.example.com/mcp/extra',
    'https://svc.example.com/MCP',
    'http://svc.example.com/mcp',
    'https://svc.example.com:8443/mcp',
    'https://evil.svc.example.com/mcp',
    'https://user:pw@svc.example.com/mcp',
    'svc.example.com/mcp',
    '',
  ])('refuses %s', (url) => expect(isVerifiedEndpoint(url, list)).toBe(false))

  it('refuses everything when there is no readable list', () => {
    expect(isVerifiedEndpoint('https://svc.example.com/mcp', null)).toBe(false)
    expect(isVerifiedEndpoint('https://svc.example.com/mcp', [])).toBe(false)
  })
})

describe("parseEndpointList: the Service Cert's verifiedEndpoints attribute", () => {
  it('reads the compact JSON text the template stores', () => {
    expect(parseEndpointList('["https://svc.example.com/mcp","https://svc.example.com/v1/quote"]')).toEqual([
      'https://svc.example.com/mcp',
      'https://svc.example.com/v1/quote',
    ])
  })

  it.each([undefined, null, 42, '', 'not json', '[]', '"https://svc.example.com"', '["ftp://svc.example.com"]', '["https://a.example.com", 1]', ['https://svc.example.com']])(
    'gives no list for %j',
    (text) => expect(parseEndpointList(text)).toBeNull(),
  )
})

describe('checkServiceCert', () => {
  const entry = { name: 'Claims', serviceCertId: CERT }
  it('passes an active cert and asks about it by its id', async () => {
    const check = vi.fn(async () => ({ state: 'active' as const }))
    await expect(checkServiceCert(entry, check)).resolves.toBeUndefined()
    expect(check).toHaveBeenCalledWith({ id: CERT })
  })
  it.each([
    ['no cert', { ...entry, serviceCertId: null }, async () => ({ state: 'active' as const }), 'stop'],
    ['a revoked cert', entry, async () => ({ state: 'revoked' as const, revokedAt: '2026-12-01' }), 'stop'],
    ['a cert MBI answered about but could not tell', entry, async () => ({ state: 'unknown' as const, reason: 'MBI answered 404' }), 'retry-later'],
    ['no way to check', entry, undefined, 'stop'],
  ])('refuses %s', async (_, e, check, next) => {
    await expect(checkServiceCert(e, check)).rejects.toMatchObject({ code: 'SERVICE_CERT_INVALID', next })
  })
  it('refuses with REGISTRY_UNAVAILABLE, not SERVICE_CERT_INVALID, when MBI cannot be reached', async () => {
    const check = async () => ({ state: 'unknown' as const, reason: 'MBI did not answer within 8 seconds', unreachable: true as const })
    const err = await checkServiceCert(entry, check).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'REGISTRY_UNAVAILABLE', next: 'retry-later' })
    expect(describeToolError(err)).toContain('Nothing was sent')
  })
  it('refuses with REGISTRY_UNAVAILABLE when MBI does not answer within 5 seconds', async () => {
    vi.useFakeTimers()
    try {
      const pending = checkServiceCert(entry, () => new Promise(() => undefined)).catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(4_999)
      let settled = false
      void pending.then(() => (settled = true))
      await Promise.resolve()
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(await pending).toMatchObject({ code: 'REGISTRY_UNAVAILABLE', next: 'retry-later' })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('pay_and_fetch for a listed service', () => {
  function setup(o: { card?: Json; status?: 'active' | 'revoked' } = {}) {
    const payer = vi.fn(async () => ({ status: 200, body: 'ok', paymentMade: true, amountPaid: '1', amountPaidHuman: '1 JMYR', asset: 'JMYR' }))
    const registryGet = vi.fn(async () => Response.json(o.card ?? published.card))
    const credentialStatus = vi.fn(async () => ({ state: o.status ?? ('active' as const) }))
    const tools = createTools({
      config: { holderDid: 'did:zid:holder', zetrixAddress: 'ZTX3H', network: 'zetrix:testnet' },
      registry: { baseUrl: 'https://registry.test', get: registryGet },
      credentialStatus,
      payer,
    } as never)
    const pay = (input: Json) => tools.pay_and_fetch(input as never)
    return { pay, payer, registryGet, credentialStatus }
  }
  const zetrix = (change: (z: Json) => void): Json => {
    const c = structuredClone(published.card)
    change(c.zetrix as Json)
    return c
  }

  it('pays a URL on the list of a service with a good Service Cert', async () => {
    const s = setup()
    expect(await s.pay({ url: LISTED, service: ENTRY })).toMatchObject({ paymentMade: true })
    expect(s.payer).toHaveBeenCalledWith({ url: LISTED }, { noRedirects: true })
    expect(s.credentialStatus).toHaveBeenCalledWith({ id: CERT })
  })

  it('pays a Skill entry the same way, and refuses one whose Service Cert is revoked', async () => {
    const skill = zetrix((z) => (z.entryType = 'skill'))
    expect(await setup({ card: skill }).pay({ url: LISTED, service: ENTRY })).toMatchObject({ paymentMade: true })
    const s = setup({ card: skill, status: 'revoked' })
    await expect(s.pay({ url: LISTED, service: ENTRY })).rejects.toMatchObject({ code: 'SERVICE_CERT_INVALID' })
    expect(s.payer).not.toHaveBeenCalled()
  })

  it('refuses, and fetches nothing, for a URL the service does not list', async () => {
    const s = setup()
    const err = await s.pay({ url: 'https://claims-agent.example.com/v1/elsewhere', service: ENTRY }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'ENDPOINT_NOT_VERIFIED', next: 'stop' })
    expect(describeToolError(err)).toMatch(/^ENDPOINT_NOT_VERIFIED: /)
    expect(s.payer).not.toHaveBeenCalled()
  })

  it("pays an older service's one endpoint when its card has no list", async () => {
    const s = setup({ card: zetrix((z) => delete z.verifiedEndpoints) })
    await expect(s.pay({ url: LISTED, service: ENTRY })).rejects.toMatchObject({ code: 'ENDPOINT_NOT_VERIFIED' })
    expect(await s.pay({ url: 'https://claims-agent.example.com/.well-known/agent-card.json', service: ENTRY })).toMatchObject({ paymentMade: true })
  })

  it('refuses a service with no Service Cert, or an id that is not one', async () => {
    const s = setup({ card: zetrix((z) => delete z.serviceCert) })
    await expect(s.pay({ url: LISTED, service: ENTRY })).rejects.toMatchObject({ code: 'SERVICE_CERT_INVALID' })
    await expect(setup().pay({ url: LISTED, service: 'nope' })).rejects.toMatchObject({ code: 'INVALID_CALL_DETAILS' })
    expect(s.payer).not.toHaveBeenCalled()
  })

  it('without a service, pays as before and reads no Registry', async () => {
    const s = setup()
    const input = { url: 'https://anywhere.example.com/x' }
    await s.pay(input)
    expect(s.payer).toHaveBeenCalledWith(input)
    expect(s.registryGet).not.toHaveBeenCalled()
  })
})

describe('pay_and_fetch without `service`, on the domain of a Registry service the wallet has read', () => {
  function setup() {
    const payer = vi.fn(async () => ({ status: 200, body: 'ok', paymentMade: true, amountPaid: '1', amountPaidHuman: '1 JMYR', asset: 'JMYR' }))
    const registryGet = vi.fn(async (url: string) => Response.json(String(url).includes('agent-card') ? published.card : published.search))
    const tools = createTools({
      config: { holderDid: 'did:zid:holder', zetrixAddress: 'ZTX3H', network: 'zetrix:testnet' },
      registry: { baseUrl: 'https://registry.test', get: registryGet },
      credentialStatus: vi.fn(async () => ({ state: 'active' as const })),
      payer,
    } as never)
    return { tools, payer, pay: (input: Json) => tools.pay_and_fetch(input as never) }
  }

  it.each([
    ['search_registry', (t: ReturnType<typeof setup>['tools']) => t.search_registry({ keyword: 'claims' })],
    ['get_registry_entry', (t: ReturnType<typeof setup>['tools']) => t.get_registry_entry({ id: ENTRY })],
  ])('after %s, refuses a URL on that service host without `service`, and names the id to pass', async (_, read) => {
    const s = setup()
    await read(s.tools)
    const err = await s.pay({ url: 'https://CLAIMS-agent.example.com/v1/anything' }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'MISSING_CALL_DETAILS', next: 'stop' })
    expect(describeToolError(err)).toContain(ENTRY)
    expect(describeToolError(err)).toContain('service')
    expect(s.payer).not.toHaveBeenCalled()
  })

  it('still pays other x402 URLs without `service`, following the old path', async () => {
    const s = setup()
    await s.tools.search_registry({ keyword: 'claims' })
    await s.pay({ url: 'https://other.example.com/paid' })
    expect(s.payer).toHaveBeenCalledWith({ url: 'https://other.example.com/paid' })
  })

  it('with `service`, the same URL goes through the checks and is paid', async () => {
    const s = setup()
    await s.tools.search_registry({ keyword: 'claims' })
    expect(await s.pay({ url: LISTED, service: ENTRY })).toMatchObject({ paymentMade: true })
  })
})
