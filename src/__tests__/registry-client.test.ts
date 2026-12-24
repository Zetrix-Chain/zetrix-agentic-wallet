import { describe, it, expect, vi } from 'vitest'
import { endlessStream } from './helpers/endless-stream.js'
import {
  checkSearchInput,
  readRegistryEntry,
  searchRegistry,
  REGISTRY_TIMEOUT_MS,
  type HttpGet,
} from '../clients/registry-client'

const BASE = 'https://agent-registry.myegdev2.com/'
const ID = '0b6f6c0e-3c1a-4f7e-9d2a-5a1b2c3d4e5f'

function reply(status: number, body: unknown, headers: Record<string, string> = {}): ReturnType<HttpGet> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    body: new Response(typeof body === 'string' ? body : JSON.stringify(body)).body,
  })
}

const ITEM = {
  id: ID,
  type: 'agent_service',
  name: 'Parcel Tracker',
  description: 'Tracks parcels.',
  endpoint: 'https://parcel.example.com/a2a',
  capabilityTags: ['logistics'],
  didZid: 'did:zid:abc',
  didOan: 'did:oan:xyz',
  requiredCredential: 'verified',
  allowedClaims: ['agentName', 'ownerVerified'],
  registryController: 'Telco A',
  serviceCertId: 'did:zid:cert1',
  agentCardUrl: `https://agent-registry.myegdev2.com/v1/entries/${ID}/agent-card.json`,
}

const CARD = {
  type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
  name: 'Parcel Tracker',
  description: 'Tracks parcels.',
  services: [
    { name: 'A2A', endpoint: 'https://parcel.example.com/a2a', version: '0.3' },
    { name: 'DID', endpoint: 'did:zid:abc' },
    { name: 'DID', endpoint: 'did:oan:xyz' },
  ],
  x402Support: true,
  active: true,
  registrations: [{ agentId: ID, agentRegistry: 'zep155:zetrix-testnet:ZTX3abc' }],
  supportedTrust: ['Service Cert'],
  zetrix: {
    entryType: 'agent_service',
    listingState: 'Listed',
    registryController: 'Telco A',
    capabilityTags: ['logistics'],
    requiredCredential: 'verified',
    allowedClaims: ['agentName', 'ownerVerified'],
    didZid: { did: 'did:zid:abc', address: 'ZTX3abc', publicKey: 'b001', resolver: 'https://r/1.0/identifiers/did:zid:abc' },
    serviceCert: { reference: 'did:zid:cert1' },
  },
}

describe('checkSearchInput', () => {
  it('trims the keyword and applies the defaults', () => {
    expect(checkSearchInput({ keyword: '  parcel ' })).toEqual({ ok: true, query: { keyword: 'parcel', limit: 10 } })
  })
  it('refuses a keyword shorter than 2 or longer than 100 characters', () => {
    expect(checkSearchInput({ keyword: ' a ' }).ok).toBe(false)
    expect(checkSearchInput({ keyword: 'x'.repeat(101) }).ok).toBe(false)
    expect(checkSearchInput({ keyword: 'x'.repeat(100) }).ok).toBe(true)
  })
  it('refuses a missing keyword', () => {
    expect(checkSearchInput({}).ok).toBe(false)
  })
  it('accepts only the registry types', () => {
    expect(checkSearchInput({ keyword: 'ab', type: 'mcp_server' })).toEqual({
      ok: true,
      query: { keyword: 'ab', type: 'mcp_server', limit: 10 },
    })
    expect(checkSearchInput({ keyword: 'ab', type: 'robot' }).ok).toBe(false)
  })
  it('caps the limit at 50 and refuses non-integers', () => {
    expect(checkSearchInput({ keyword: 'ab', limit: 50 }).ok).toBe(true)
    expect(checkSearchInput({ keyword: 'ab', limit: 51 }).ok).toBe(false)
    expect(checkSearchInput({ keyword: 'ab', limit: 0 }).ok).toBe(false)
    expect(checkSearchInput({ keyword: 'ab', limit: 2.5 }).ok).toBe(false)
  })
})

describe('searchRegistry', () => {
  it('calls GET /v1/entries with q, type and limit, never following a redirect', async () => {
    const get = vi.fn<Parameters<HttpGet>, ReturnType<HttpGet>>(() => reply(200, { items: [], total: 0, limit: 5, offset: 0 }))
    await searchRegistry(BASE, get, { keyword: 'parcel tracker', type: 'skill', limit: 5 })
    const [url, init] = get.mock.calls[0]
    expect(url).toBe('https://agent-registry.myegdev2.com/v1/entries?q=parcel+tracker&type=skill&limit=5')
    expect(init.redirect).toBe('error')
    expect(init.method).toBe('GET')
  })

  it('maps each result to the fields the ticket names', async () => {
    const get: HttpGet = () => reply(200, { items: [ITEM], total: 1, limit: 10, offset: 0 })
    const read = await searchRegistry(BASE, get, { keyword: 'parcel', limit: 10 })
    expect(read).toEqual({
      available: true,
      total: 1,
      skipped: 0,
      results: [
        {
          id: ID,
          name: 'Parcel Tracker',
          didZid: 'did:zid:abc',
          didOan: 'did:oan:xyz',
          type: 'agent_service',
          endpoint: 'https://parcel.example.com/a2a',
          description: 'Tracks parcels.',
          requiredCredential: 'verified',
          allowedClaims: ['agentName', 'ownerVerified'],
          registryController: 'Telco A',
          serviceCertId: 'did:zid:cert1',
        },
      ],
    })
  })

  it('returns an empty list, not an error, when nothing matches', async () => {
    const get: HttpGet = () => reply(200, { items: [], total: 0, limit: 10, offset: 0 })
    expect(await searchRegistry(BASE, get, { keyword: 'nothing', limit: 10 })).toEqual({
      available: true,
      total: 0,
      skipped: 0,
      results: [],
    })
  })

  it('reports null for an absent did:oan or Service Cert', async () => {
    const { didOan: _o, serviceCertId: _s, ...bare } = ITEM
    const get: HttpGet = () => reply(200, { items: [bare], total: 1, limit: 10, offset: 0 })
    const read = await searchRegistry(BASE, get, { keyword: 'parcel', limit: 10 })
    expect(read.available && read.results[0]).toMatchObject({ didOan: null, serviceCertId: null })
  })

  it('drops a malformed item and counts it, never inventing a field', async () => {
    const bad = { ...ITEM, endpoint: 'not a url' }
    const get: HttpGet = () => reply(200, { items: [bad, ITEM], total: 2, limit: 10, offset: 0 })
    const read = await searchRegistry(BASE, get, { keyword: 'parcel', limit: 10 })
    expect(read.available && read.results.length).toBe(1)
    expect(read.available && read.skipped).toBe(1)
  })

  it('bounds remote text to one line', async () => {
    const get: HttpGet = () =>
      reply(200, { items: [{ ...ITEM, description: 'line one\nline two‮' + 'x'.repeat(2000) }], total: 1, limit: 10, offset: 0 })
    const read = await searchRegistry(BASE, get, { keyword: 'parcel', limit: 10 })
    const description = read.available ? read.results[0].description : ''
    expect(description).not.toMatch(/[\n‮]/)
    expect(Array.from(description).length).toBeLessThanOrEqual(500)
  })

  it('times out after 5 seconds as "registry unavailable"', async () => {
    expect(REGISTRY_TIMEOUT_MS).toBe(5_000)
    let signal: AbortSignal | undefined
    const get: HttpGet = (_url, init) => {
      signal = init.signal
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason))
      })
    }
    const started = Date.now()
    const read = await searchRegistry(BASE, get, { keyword: 'parcel', limit: 10 }, 50)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(signal?.aborted).toBe(true)
    expect(read).toMatchObject({ available: false, cause: 'unreachable' })
  })

  it('treats an HTTP error, a rate limit and a non-JSON body as unavailable', async () => {
    for (const [status, body, cause] of [
      [503, { error: 'internal_error' }, 'http_error'],
      [429, { error: 'rate_limited' }, 'rate_limited'],
      [200, '<html>', 'bad_reply'],
      [200, { items: 'no' }, 'bad_reply'],
    ] as const) {
      const read = await searchRegistry(BASE, () => reply(status, body), { keyword: 'parcel', limit: 10 })
      expect(read).toMatchObject({ available: false, cause })
    }
  })

  // Found in review: the size limit was checked only after the whole reply was buffered.
  it('stops reading an endless reply with no content-length just past the size limit, cancels it, and reports a bad reply', async () => {
    const { stream, state } = endlessStream(64 * 1024)
    const get: HttpGet = () => Promise.resolve(new Response(stream, { status: 200 }))
    const read = await searchRegistry(BASE, get, { keyword: 'parcel', limit: 10 })
    expect(read).toMatchObject({ available: false, cause: 'bad_reply' })
    // The limit is 1 MiB: sixteen 64 KiB chunks, the seventeenth passes it.
    expect(state.pulled).toBeLessThanOrEqual(18)
    expect(state.cancelled).toBe(true)
  })

  it('reports a 400 from the registry as a rejected query, not as unavailable', async () => {
    const get: HttpGet = () => reply(400, { error: 'invalid_request', issues: [{ path: 'q', message: 'Too short' }] })
    const read = await searchRegistry(BASE, get, { keyword: 'parcel', limit: 10 })
    expect(read).toMatchObject({ available: false, cause: 'rejected' })
    expect(!read.available && read.detail).toContain('q: Too short')
  })
})

describe('readRegistryEntry', () => {
  it('refuses an id that is not a uuid without calling the registry', async () => {
    const get = vi.fn<Parameters<HttpGet>, ReturnType<HttpGet>>()
    expect(await readRegistryEntry(BASE, get, '../admin')).toMatchObject({ available: true, found: false, reason: 'bad_id' })
    expect(get).not.toHaveBeenCalled()
  })

  it('reads the agent card and maps the entry fields', async () => {
    const get = vi.fn<Parameters<HttpGet>, ReturnType<HttpGet>>(() => reply(200, CARD))
    const read = await readRegistryEntry(BASE, get, ID.toUpperCase())
    expect(get.mock.calls[0][0]).toBe(`https://agent-registry.myegdev2.com/v1/entries/${ID}/agent-card.json`)
    expect(read).toEqual({
      available: true,
      found: true,
      entry: {
        id: ID,
        name: 'Parcel Tracker',
        didZid: 'did:zid:abc',
        didOan: 'did:oan:xyz',
        type: 'agent_service',
        endpoint: 'https://parcel.example.com/a2a',
        description: 'Tracks parcels.',
        requiredCredential: 'verified',
        allowedClaims: ['agentName', 'ownerVerified'],
        registryController: 'Telco A',
        serviceCertId: 'did:zid:cert1',
      },
      agentCard: {
        protocol: 'A2A',
        protocolVersion: '0.3',
        x402Support: true,
        supportedTrust: ['Service Cert'],
        capabilityTags: ['logistics'],
        agentCardUrl: `https://agent-registry.myegdev2.com/v1/entries/${ID}/agent-card.json`,
        tierSettings: null,
        minimumAge: null,
        verifiedEndpoints: ['https://parcel.example.com/a2a'],
      },
      policy: null,
      rawCard: CARD,
    })
  })

  it('reads the card policy, keeping what the registry sent for the snapshot', async () => {
    const policy = { templateDID: 'did:zid:tpl', serviceVersion: '1.2.0', tier1: [{ tool: 'track', endpoint: '/track', description: 'Track a parcel' }] }
    const read = await readRegistryEntry(BASE, () => reply(200, { ...CARD, zetrix: { ...CARD.zetrix, policy } }), ID)
    expect(read).toMatchObject({
      found: true,
      policy: { ok: true, policy: { templateDid: 'did:zid:tpl', serviceVersion: '1.2.0', tools: [{ tool: 'track', tier: '1', endpoint: '/track' }] } },
      rawPolicy: policy,
    })
  })

  it('still returns the entry when its card policy cannot be read, with the problem', async () => {
    const policy = { templateDID: 'did:zid:tpl', serviceVersion: 'latest' }
    const read = await readRegistryEntry(BASE, () => reply(200, { ...CARD, zetrix: { ...CARD.zetrix, policy } }), ID)
    expect(read).toMatchObject({ found: true, entry: { id: ID }, policy: { ok: false, problem: expect.stringContaining('service version') } })
  })

  it('does not return a suspended entry, even though the registry still serves its card', async () => {
    const suspended = { ...CARD, active: false, zetrix: { ...CARD.zetrix, listingState: 'Suspended', serviceCert: undefined } }
    const read = await readRegistryEntry(BASE, () => reply(200, suspended), ID)
    expect(read).toEqual({ available: true, found: false, reason: 'not_active', listingState: 'Suspended' })
    expect(JSON.stringify(read)).not.toContain('parcel.example.com')
  })

  it('reports a removed or unknown entry as not found', async () => {
    const read = await readRegistryEntry(BASE, () => reply(404, { error: 'not_found' }), ID)
    expect(read).toEqual({ available: true, found: false, reason: 'not_found' })
  })

  it('reports a card without a usable endpoint as a bad reply, not as an entry', async () => {
    const noEndpoint = { ...CARD, services: [{ name: 'DID', endpoint: 'did:zid:abc' }] }
    const read = await readRegistryEntry(BASE, () => reply(200, noEndpoint), ID)
    expect(read).toMatchObject({ available: false, cause: 'bad_reply' })
  })

  it('times out as unavailable', async () => {
    const get: HttpGet = (_url, init) =>
      new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
    expect(await readRegistryEntry(BASE, get, ID, 50)).toMatchObject({ available: false, cause: 'unreachable' })
  })
})
