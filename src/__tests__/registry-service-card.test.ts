/**
 * The registry lookup prove_identity's trust step reads: a service's card by did:zid, with its name and the AVG address on it.
 * The registry route and card shape are zetrix-registry's (see SERVICE_CARD_BY_DID_PATH); these pin what the wallet does with each answer.
 */
import { describe, expect, it } from 'vitest'
import { createServiceCardLookup, lookupServiceCard, SERVICE_CARD_BY_DID_PATH } from '../clients/registry-client.js'
import { FAKE_REGISTRY, fakeRegistry, serviceCardJson } from './helpers/fake-registry.js'
import { endlessStream } from './helpers/endless-stream.js'
import type { HttpGet } from '../clients/registry-client.js'

const DID = 'did:zid:service-1'

describe('lookupServiceCard', () => {
  it('reads the name and the AVG origin from a Listed card, at the by-did route of the configured registry', async () => {
    const reg = fakeRegistry({ [DID]: { name: 'Acme Shop', avgUrl: 'https://AVG.test:443/some/path' } })
    const read = await lookupServiceCard(FAKE_REGISTRY, reg.get, DID)
    expect(read).toEqual({ available: true, found: true, card: { didZid: DID, name: 'Acme Shop', avgOrigin: 'https://avg.test' } })
    expect(reg.calls).toEqual([`${FAKE_REGISTRY}${SERVICE_CARD_BY_DID_PATH(DID)}`])
  })

  it('not_found for a did the registry does not know', async () => {
    expect(await lookupServiceCard(FAKE_REGISTRY, fakeRegistry().get, DID)).toEqual({ available: true, found: false, reason: 'not_found' })
  })

  it('not_active for a suspended card (active false) and for one not Listed', async () => {
    const reg = fakeRegistry({ [DID]: { active: false }, 'did:zid:pending': { active: true, listingState: 'Pending' } })
    expect(await lookupServiceCard(FAKE_REGISTRY, reg.get, DID)).toMatchObject({ found: false, reason: 'not_active', listingState: 'Suspended' })
    expect(await lookupServiceCard(FAKE_REGISTRY, reg.get, 'did:zid:pending')).toMatchObject({ found: false, reason: 'not_active', listingState: 'Pending' })
  })

  it('avgOrigin null when the card names no AVG, or one that is not https, has a user name, or is not a URL', async () => {
    for (const avgUrl of [null, 'http://avg.test', 'https://user:pw@avg.test', 'not a url', 'ftp://avg.test']) {
      const reg = fakeRegistry({ [DID]: { avgUrl } })
      const read = await lookupServiceCard(FAKE_REGISTRY, reg.get, DID)
      expect(read, String(avgUrl)).toMatchObject({ found: true, card: { avgOrigin: null } })
    }
  })

  it('accepts plain http only for a loopback AVG, and only off mainnet', async () => {
    const reg = fakeRegistry({ [DID]: { avgUrl: 'http://localhost:4000' } })
    expect(await lookupServiceCard(FAKE_REGISTRY, reg.get, DID, undefined, 'zetrix:testnet')).toMatchObject({ card: { avgOrigin: 'http://localhost:4000' } })
    expect(await lookupServiceCard(FAKE_REGISTRY, reg.get, DID, undefined, 'zetrix:mainnet')).toMatchObject({ found: true, card: { avgOrigin: null } })
  })

  it('avgOrigin null for an AVG on a private, link-local or loopback IP literal on mainnet, the rule the proof request header gets', async () => {
    for (const avgUrl of ['https://10.0.0.5', 'https://169.254.169.254', 'https://192.168.1.1:8443', 'https://[fd00::1]', 'https://[::ffff:10.0.0.1]', 'https://127.0.0.1']) {
      const reg = fakeRegistry({ [DID]: { avgUrl } })
      expect(await lookupServiceCard(FAKE_REGISTRY, reg.get, DID, undefined, 'zetrix:mainnet'), avgUrl).toMatchObject({ found: true, card: { avgOrigin: null } })
    }
  })

  // Found in review: the size limit was checked only after the whole reply was buffered.
  it('an endless card reply is cut off past the size limit, the stream cancelled, and no card produced', async () => {
    const { stream, state } = endlessStream(64 * 1024)
    const get = (() => Promise.resolve(new Response(stream, { status: 200 }))) as HttpGet
    const read = await lookupServiceCard(FAKE_REGISTRY, get, DID)
    expect(read).toMatchObject({ available: false, cause: 'bad_reply' })
    expect(JSON.stringify(read)).not.toContain('card')
    expect(state.pulled).toBeLessThanOrEqual(18)
    expect(state.cancelled).toBe(true)
  })

  it('bad_did without asking the registry when the did is not a did:zid', async () => {
    const reg = fakeRegistry()
    expect(await lookupServiceCard(FAKE_REGISTRY, reg.get, 'did:oan:x')).toEqual({ available: true, found: false, reason: 'bad_did' })
    expect(reg.calls).toEqual([])
  })

  it('reads the AVG address from zetrix.avg.endpoint, where the registry puts it, and nowhere else', async () => {
    const card = (zetrix: Record<string, unknown>) =>
      (async () =>
        new Response(JSON.stringify({ name: 'Acme Shop', active: true, zetrix: { listingState: 'Listed', didZid: { did: DID }, ...zetrix } }), {
          status: 200,
        })) as never
    expect(await lookupServiceCard(FAKE_REGISTRY, card({ avg: { endpoint: 'https://avg-a.test' } }), DID)).toMatchObject({
      found: true,
      card: { avgOrigin: 'https://avg-a.test' },
    })
    expect(await lookupServiceCard(FAKE_REGISTRY, card({ avgUrl: 'https://avg-a.test' }), DID)).toMatchObject({ found: true, card: { avgOrigin: null } })
  })

  it('bad_did, not unavailable, when the registry refuses the did:zid as malformed (400)', async () => {
    const get = (async () =>
      new Response(JSON.stringify({ error: 'invalid_request', issues: [{ path: 'didZid', message: 'invalid' }] }), { status: 400 })) as never
    expect(await lookupServiceCard(FAKE_REGISTRY, get, DID)).toEqual({ available: true, found: false, reason: 'bad_did' })
  })

  it('unavailable, never a card, when the registry answers for another did:zid', async () => {
    const get = (async () => new Response(JSON.stringify(serviceCardJson('did:zid:other')), { status: 200 })) as never
    expect(await lookupServiceCard(FAKE_REGISTRY, get, DID)).toMatchObject({ available: false, cause: 'bad_reply' })
  })

  it('unavailable when the registry does not answer within the time limit', async () => {
    const reg = fakeRegistry({ [DID]: {} })
    reg.goDown('timeout')
    const started = Date.now()
    expect(await lookupServiceCard(FAKE_REGISTRY, reg.get, DID, 50)).toMatchObject({ available: false, cause: 'unreachable' })
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})

describe('createServiceCardLookup: the short card cache', () => {
  it('reuses a card for a minute, then asks the registry again and sees a changed card', async () => {
    let t = 1_000_000
    const reg = fakeRegistry({ [DID]: { avgUrl: 'https://avg-a.test' } })
    const lookup = createServiceCardLookup({ baseUrl: FAKE_REGISTRY, get: reg.get, now: () => t })

    expect(await lookup(DID)).toMatchObject({ card: { avgOrigin: 'https://avg-a.test' } })
    reg.setCard(DID, { avgUrl: 'https://avg-b.test' })
    t += 59_000
    expect(await lookup(DID)).toMatchObject({ card: { avgOrigin: 'https://avg-a.test' } })
    expect(reg.calls).toHaveLength(1)
    t += 2_000
    expect(await lookup(DID)).toMatchObject({ card: { avgOrigin: 'https://avg-b.test' } })
    expect(reg.calls).toHaveLength(2)
  })

  it('never caches an unavailable registry: the next call asks again', async () => {
    const reg = fakeRegistry({ [DID]: {} })
    const lookup = createServiceCardLookup({ baseUrl: FAKE_REGISTRY, get: reg.get })
    reg.goDown('error')
    expect(await lookup(DID)).toMatchObject({ available: false })
    reg.goDown(undefined)
    expect(await lookup(DID)).toMatchObject({ available: true, found: true })
    expect(reg.calls).toHaveLength(2)
  })
})
