/**
 * An in-test stand-in for the Zetrix Registry's service lookup by did:zid, in the shape the registry serves (see
 * SERVICE_CARD_BY_DID_PATH in src/clients/registry-client.ts). Cards can be changed between calls, and every URL asked is recorded.
 */
import type { HttpGet } from '../../clients/registry-client.js'

export const FAKE_REGISTRY = 'https://registry.test'

export interface FakeCard {
  name?: string
  /** The AVG address on the card; null leaves the field out. */
  avgUrl?: string | null
  active?: boolean
  listingState?: string
}

/** The agent card JSON the registry would serve for a service. */
export function serviceCardJson(didZid: string, card: FakeCard = {}): Record<string, unknown> {
  const { name = 'Acme Shop', avgUrl = 'https://avg.test', active = true, listingState = active ? 'Listed' : 'Suspended' } = card
  return {
    name,
    description: 'A test service',
    active,
    services: [{ name: 'web', endpoint: 'https://acme.test' }, { name: 'DID', endpoint: didZid }],
    zetrix: { listingState, entryType: 'agent_service', didZid: { did: didZid }, ...(avgUrl === null ? {} : { avg: { endpoint: avgUrl } }) },
  }
}

export function fakeRegistry(cards: Record<string, FakeCard | undefined> = {}) {
  const calls: string[] = []
  let down: 'timeout' | 'error' | undefined
  const get = (async (url: string, init: { signal: AbortSignal }) => {
    calls.push(url)
    if (down === 'error') throw new Error('connect ECONNREFUSED')
    if (down === 'timeout') {
      // Honour the caller's abort signal, as fetch does: the wallet's own time limit is what ends the wait.
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted'))))
    }
    const prefix = `${FAKE_REGISTRY}/v1/entries/by-did/`
    const suffix = '/agent-card.json'
    if (!url.startsWith(prefix) || !url.endsWith(suffix)) throw new Error(`fake registry: unexpected GET ${url}`)
    const did = decodeURIComponent(url.slice(prefix.length, -suffix.length))
    const card = cards[did]
    const body = card === undefined ? { message: 'not found' } : serviceCardJson(did, card)
    return new Response(JSON.stringify(body), { status: card === undefined ? 404 : 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as HttpGet
  return {
    get,
    calls,
    cards,
    /** Change (or remove, with undefined) one service's card. */
    setCard(did: string, card: FakeCard | undefined) {
      cards[did] = card
    },
    goDown(how: 'timeout' | 'error' | undefined) {
      down = how
    },
    /** The `registry` dep for createTools. */
    dep(extra: { now?: () => number; timeoutMs?: number; cardCacheTtlMs?: number } = {}) {
      return { baseUrl: FAKE_REGISTRY, get, ...extra }
    },
  }
}
