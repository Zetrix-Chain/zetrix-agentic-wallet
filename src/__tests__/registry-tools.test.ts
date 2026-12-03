import { describe, it, expect, vi } from 'vitest'
import { createTools, type ToolDeps } from '../mcp-tools'
import type { HttpGet } from '../clients/registry-client'

const ID = '0b6f6c0e-3c1a-4f7e-9d2a-5a1b2c3d4e5f'
const ITEM = {
  id: ID,
  type: 'mcp_server',
  name: 'Weather MCP',
  description: 'Forecasts.',
  endpoint: 'https://weather.example.com/mcp',
  capabilityTags: [],
  didZid: 'did:zid:w',
  requiredCredential: 'basic',
  allowedClaims: ['agentName'],
  registryController: 'Telco B',
  agentCardUrl: `https://agent-registry.myegdev2.com/v1/entries/${ID}/agent-card.json`,
}

function reply(status: number, body: unknown): ReturnType<HttpGet> {
  return Promise.resolve({ ok: status < 300, status, headers: { get: () => null }, body: new Response(JSON.stringify(body)).body })
}

function tools(get?: HttpGet, timeoutMs?: number) {
  return createTools({
    config: { holderDid: 'did:zid:me', zetrixAddress: 'ZTX3me', network: 'zetrix:testnet' },
    ...(get ? { registry: { baseUrl: 'https://agent-registry.myegdev2.com', get, timeoutMs } } : {}),
  } as unknown as ToolDeps)
}

describe('search_registry', () => {
  it('returns the listed matches', async () => {
    const out = await tools(() => reply(200, { items: [ITEM], total: 1, limit: 10, offset: 0 })).search_registry({ keyword: 'weather' })
    expect(out).toMatchObject({
      total: 1,
      results: [{ name: 'Weather MCP', didZid: 'did:zid:w', didOan: null, endpoint: 'https://weather.example.com/mcp', serviceCertId: null }],
    })
    expect('error' in out).toBe(false)
  })

  it('returns an empty list and no error when nothing matches', async () => {
    const out = await tools(() => reply(200, { items: [], total: 0, limit: 10, offset: 0 })).search_registry({ keyword: 'zzz' })
    expect(out).toMatchObject({ total: 0, results: [] })
    expect('error' in out).toBe(false)
  })

  it('refuses a bad keyword before calling the registry', async () => {
    const get = vi.fn<Parameters<HttpGet>, ReturnType<HttpGet>>()
    const out = await tools(get).search_registry({ keyword: 'a' })
    expect(out).toMatchObject({ error: expect.stringMatching(/keyword/) })
    expect(get).not.toHaveBeenCalled()
  })

  it('says "registry unavailable" on a timeout and returns no results or endpoint', async () => {
    const hang: HttpGet = (_u, init) => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
    const out = await tools(hang, 50).search_registry({ keyword: 'weather' })
    expect(out).toMatchObject({ registryUnavailable: true, error: expect.stringMatching(/^registry unavailable/) })
    expect('results' in out).toBe(false)
  })

  it('reports that the registry is not configured when the wiring has none', async () => {
    expect(await tools().search_registry({ keyword: 'weather' })).toMatchObject({ error: expect.stringMatching(/not configured/) })
  })
})

describe('get_registry_entry', () => {
  it('returns the entry and its agent card details', async () => {
    const card = {
      name: 'Weather MCP',
      description: 'Forecasts.',
      services: [{ name: 'MCP', endpoint: 'https://weather.example.com/mcp' }, { name: 'DID', endpoint: 'did:zid:w' }],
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
        didZid: { did: 'did:zid:w' },
      },
    }
    const out = await tools(() => reply(200, card)).get_registry_entry({ id: ID })
    expect(out).toMatchObject({
      found: true,
      entry: { id: ID, endpoint: 'https://weather.example.com/mcp', type: 'mcp_server' },
      agentCard: { protocol: 'MCP', protocolVersion: null },
    })
  })

  it('reports a suspended entry as not active, with no endpoint', async () => {
    const card = { active: false, services: [{ name: 'MCP', endpoint: 'https://weather.example.com/mcp' }], zetrix: { listingState: 'Suspended' } }
    const out = await tools(() => reply(200, card)).get_registry_entry({ id: ID })
    expect(out).toMatchObject({ found: false, reason: 'not_active', message: expect.stringMatching(/Suspended/) })
    expect(JSON.stringify(out)).not.toContain('weather.example.com')
  })

  it('says "registry unavailable" when the registry is down', async () => {
    const out = await tools(() => Promise.reject(new Error('ECONNREFUSED'))).get_registry_entry({ id: ID })
    expect(out).toMatchObject({ registryUnavailable: true, error: expect.stringMatching(/^registry unavailable/) })
  })
})
