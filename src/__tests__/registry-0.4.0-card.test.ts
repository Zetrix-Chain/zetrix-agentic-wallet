/**
 * Registry 0.4.0 cards. The fixture is the search reply and the agent card of the registry's public integration
 * guide, unchanged: neither carries `requiredCredential` or `allowedClaims`, which this wallet used to require.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readRegistryEntry, searchRegistry, type HttpGet } from '../clients/registry-client'

const { search, card } = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/registry-0.4.0.json', import.meta.url)), 'utf8'))
const ID = search.items[0].id as string

const answering = (body: unknown): HttpGet => async () => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  body: new Response(JSON.stringify(body)).body,
})
const read = (zetrix: Record<string, unknown> = {}) =>
  readRegistryEntry('https://registry.test', answering({ ...card, zetrix: { ...card.zetrix, ...zetrix } }), ID)

describe('registry 0.4.0', () => {
  it('lists a search result without requiredCredential and allowedClaims', async () => {
    const found = await searchRegistry('https://registry.test', answering(search), { keyword: 'claim', limit: 10 })
    expect(found).toMatchObject({ available: true, skipped: 0, results: [{ id: ID, name: 'Insurance Claim Agent' }] })
    const [entry] = (found as { results: object[] }).results
    expect(entry).not.toHaveProperty('requiredCredential')
    expect(entry).not.toHaveProperty('allowedClaims')
  })

  it('reads the card with its tier settings, minimum age, endpoints and policy', async () => {
    const got = await read()
    expect(got).toMatchObject({
      found: true,
      agentCard: {
        tierSettings: card.zetrix.tierSettings,
        minimumAge: 18,
        verifiedEndpoints: card.zetrix.verifiedEndpoints,
      },
      policy: { ok: true },
    })
  })

  it('gives no tier rules at all when one tier cannot be read, and says which', async () => {
    const tier0 = card.zetrix.tierSettings.tier0
    for (const [tier3, named] of [
      [{ agentCert: 'gold' }, 'tier3.agentCert'],
      [{ agentCert: 'verified', claims: 'ownerName' }, 'tier3.claims'],
      [{ agentCert: 'verified', idIssuers: [1] }, 'tier3.idIssuers'],
      [{ agentCert: 'verified', idTypes: {} }, 'tier3.idTypes'],
      [{ agentCert: 'verified', issuingCountries: 'MYS' }, 'tier3.issuingCountries'],
      [{ agentCert: 'verified', ageCheck: 'true' }, 'tier3.ageCheck'],
      [null, 'tier3'],
    ] as const) {
      const got = await read({ tierSettings: { tier0, tier3 } })
      expect(got).toMatchObject({ found: true, agentCard: { tierSettings: null, tierSettingsProblem: `${named} on the card cannot be read` } })
    }
    expect(await read({ tierSettings: [] })).toMatchObject({ agentCard: { tierSettings: null, tierSettingsProblem: 'tierSettings on the card cannot be read' } })
  })

  it('accepts ANY as the issuing countries', async () => {
    const got = await read({ tierSettings: { tier1: { agentCert: 'verified', issuingCountries: 'ANY' } } })
    expect(got).toMatchObject({ agentCard: { tierSettings: { tier1: { issuingCountries: 'ANY' } } } })
  })

  it('reads a card whose endpoint list is empty or holds something that is not a URL, with no endpoint to call and the reason', async () => {
    for (const verifiedEndpoints of [[], ['not a url'], 'https://a.example.com', ['https://a.example.com', 'ftp://a.example.com']]) {
      expect(await read({ verifiedEndpoints })).toMatchObject({
        found: true,
        agentCard: { verifiedEndpoints: null, verifiedEndpointsProblem: 'verifiedEndpoints on the card cannot be read' },
        policy: { ok: true },
      })
    }
  })

  it('gives an older card with no endpoint list its one endpoint as the list', async () => {
    const got = await read({ verifiedEndpoints: undefined })
    expect(got).toMatchObject({ found: true, agentCard: { verifiedEndpoints: [card.services[0].endpoint] } })
    expect((got as { agentCard: object }).agentCard).not.toHaveProperty('verifiedEndpointsProblem')
  })

  it('treats a null requiredCredential or allowedClaims as absent', async () => {
    const got = await read({ requiredCredential: null, allowedClaims: null })
    expect(got).toMatchObject({ found: true })
    expect((got as { entry: object }).entry).not.toHaveProperty('requiredCredential')
    expect((got as { entry: object }).entry).not.toHaveProperty('allowedClaims')
    const found = await searchRegistry('https://registry.test', answering({ ...search, items: [{ ...search.items[0], requiredCredential: null, allowedClaims: null }] }), { keyword: 'claim', limit: 10 })
    expect(found).toMatchObject({ available: true, skipped: 0 })
  })

  it('gives no minimum age when the card has one outside 1 to 150', async () => {
    for (const minimumAge of [-5, 0, 151, 18.5, '18']) {
      expect(await read({ minimumAge })).toMatchObject({ found: true, agentCard: { minimumAge: null } })
    }
    expect(await read({ minimumAge: 1 })).toMatchObject({ agentCard: { minimumAge: 1 } })
    expect(await read({ minimumAge: 150 })).toMatchObject({ agentCard: { minimumAge: 150 } })
  })

  it('still refuses an older entry whose requiredCredential or allowedClaims is malformed', async () => {
    expect(await read({ requiredCredential: 'gold' })).toMatchObject({ available: false, cause: 'bad_reply' })
    expect(await read({ allowedClaims: 'agentName' })).toMatchObject({ available: false, cause: 'bad_reply' })
  })
})
