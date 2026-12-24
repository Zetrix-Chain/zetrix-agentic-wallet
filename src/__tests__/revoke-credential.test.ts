import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFsVcCache, type CachedVc, type VcCacheStore } from '../clients/vc-cache'
import { createFsIdentityPairStore, type IdentityPair, type IdentityPairStore, type PairIdType } from '../clients/identity-pair-store'
import { createTools, type ToolDeps } from '../mcp-tools'
import { revokeCredentialTool, revokeIdentityPair, type RevokePairDeps } from '../orchestrator/revoke-credential'

const AGENT = 'did:zid:agent'

function pair(idType: PairIdType, n = 1): IdentityPair {
  const pairId = `alpha-bot:${idType}`
  return {
    idType,
    pairId,
    agentCert: {
      templateId: 'did:zid:verified-agent-cert',
      vcId: `cert-${idType}-${n}`,
      vc: {
        id: `cert-${idType}-${n}`,
        validUntil: '2027-12-01T00:00:00Z',
        credentialSubject: { id: AGENT, '(azw)VerifiedAgentCert': { id: pairId, agentName: 'alpha-bot' } },
      },
      validUntil: '2027-12-01T00:00:00Z',
    },
    identityVc: {
      templateId: `did:zid:${idType}`,
      vcId: `identity-${idType}-${n}`,
      vc: {
        id: `identity-${idType}-${n}`,
        validUntil: '2031-06-30T00:00:00Z',
        credentialSubject: { id: AGENT, '(azw)IdentityVc1.0.0': { id: pairId, ownerIdType: idType, documentNumber: 'SECRET-123' } },
      },
      validUntil: '2031-06-30T00:00:00Z',
    },
    issuedAt: '2026-12-17T00:00:00Z',
  }
}

let root: string
let store: IdentityPairStore
let calls: string[]
let failOn: Set<string>
let deps: RevokePairDeps

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'revoke-credential-test-'))
  store = createFsIdentityPairStore(join(root, 'pairs'))
  calls = []
  failOn = new Set()
  deps = {
    pairs: store,
    revokeVc: async (vcId) => {
      calls.push(vcId)
      if (failOn.has(vcId)) throw new Error(`SSIVC revoke failed — HTTP 500: boom`)
    },
    now: () => new Date('2026-12-18T01:02:03Z'),
  }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

async function confirmAndRevoke(input: { idType?: string; vcId?: string } = {}) {
  const first = await revokeCredentialTool(deps, input)
  expect(first.status).toBe('OWNER_CONFIRMATION_REQUIRED')
  return revokeCredentialTool(deps, { ...input, confirmId: first.confirmId as string })
}

describe('revokeIdentityPair', () => {
  it('revokes the Agent Cert first, then the Identity VC, one call each, and drops the pair', async () => {
    await store.put(pair('PASSPORT'))
    const outcome = await revokeIdentityPair(deps, 'PASSPORT')
    expect(calls).toEqual(['cert-PASSPORT-1', 'identity-PASSPORT-1'])
    expect(outcome.status).toBe('revoked')
    expect(outcome.results.map((r) => [r.credential, r.vcId, r.result])).toEqual([
      ['Verified Agent Cert', 'cert-PASSPORT-1', 'revoked'],
      ['Identity VC', 'identity-PASSPORT-1', 'revoked'],
    ])
    expect(await store.get('PASSPORT')).toBeNull()
  })

  it('sends nothing for the Identity VC when the cert revoke fails, and keeps the pair as it was', async () => {
    await store.put(pair('PASSPORT'))
    failOn.add('cert-PASSPORT-1')
    const outcome = await revokeIdentityPair(deps, 'PASSPORT')
    expect(calls).toEqual(['cert-PASSPORT-1'])
    expect(outcome.status).toBe('not_revoked')
    expect(outcome.results[0]).toMatchObject({ result: 'failed', error: expect.stringContaining('HTTP 500') })
    expect(outcome.results[1].result).toBe('not_attempted')
    expect(await store.get('PASSPORT')).toEqual(pair('PASSPORT'))
  })

  it('marks the cert revoked when the Identity VC fails, and a retry sends only the Identity VC', async () => {
    await store.put(pair('PASSPORT'))
    failOn.add('identity-PASSPORT-1')
    const first = await revokeIdentityPair(deps, 'PASSPORT')
    expect(first.status).toBe('partially_revoked')
    expect((await store.get('PASSPORT'))?.agentCertRevokedAt).toBe('2026-12-18T01:02:03.000Z')

    failOn.clear()
    calls = []
    const retry = await revokeIdentityPair(deps, 'PASSPORT')
    expect(calls).toEqual(['identity-PASSPORT-1'])
    expect(retry.status).toBe('revoked')
    expect(retry.results.map((r) => r.result)).toEqual(['revoked_earlier', 'revoked'])
    expect(await store.get('PASSPORT')).toBeNull()
  })

  describe('a revoke call that fails for a VC the issuer already revoked', () => {
    let revokedAtIssuer: Set<string>
    let statusFails: boolean
    let checked: string[]
    beforeEach(() => {
      revokedAtIssuer = new Set()
      statusFails = false
      checked = []
      deps.isRevoked = async (vcId) => {
        checked.push(vcId)
        if (statusFails) throw new Error('MBI revoke status — HTTP 503')
        return revokedAtIssuer.has(vcId)
      }
    })

    it('counts a cert the issuer shows revoked as revoked earlier, and goes on to the Identity VC', async () => {
      await store.put(pair('PASSPORT'))
      failOn.add('cert-PASSPORT-1')
      revokedAtIssuer.add('cert-PASSPORT-1')
      const outcome = await revokeIdentityPair(deps, 'PASSPORT')
      expect(calls).toEqual(['cert-PASSPORT-1', 'identity-PASSPORT-1'])
      expect(checked).toEqual(['cert-PASSPORT-1'])
      expect(outcome.status).toBe('revoked')
      expect(outcome.results.map((r) => r.result)).toEqual(['revoked_earlier', 'revoked'])
      expect(outcome.results[0].error).toBeUndefined()
      expect(await store.get('PASSPORT')).toBeNull()
    })

    it('counts an Identity VC the issuer shows revoked as revoked earlier, and drops the pair', async () => {
      await store.put(pair('PASSPORT'))
      failOn.add('identity-PASSPORT-1')
      revokedAtIssuer.add('identity-PASSPORT-1')
      const outcome = await revokeIdentityPair(deps, 'PASSPORT')
      expect(outcome.status).toBe('revoked')
      expect(outcome.results.map((r) => r.result)).toEqual(['revoked', 'revoked_earlier'])
      expect(await store.get('PASSPORT')).toBeNull()
    })

    it('still fails when the issuer shows the VC valid', async () => {
      await store.put(pair('PASSPORT'))
      failOn.add('cert-PASSPORT-1')
      const outcome = await revokeIdentityPair(deps, 'PASSPORT')
      expect(checked).toEqual(['cert-PASSPORT-1'])
      expect(outcome.status).toBe('not_revoked')
      expect(outcome.results[0]).toMatchObject({ result: 'failed', error: expect.stringContaining('HTTP 500') })
    })

    it('still fails, with the revoke error, when the status check itself fails', async () => {
      await store.put(pair('PASSPORT'))
      failOn.add('cert-PASSPORT-1')
      statusFails = true
      const outcome = await revokeIdentityPair(deps, 'PASSPORT')
      expect(outcome.status).toBe('not_revoked')
      expect(outcome.results[0]).toMatchObject({ result: 'failed', error: expect.stringContaining('HTTP 500') })
      expect(await store.get('PASSPORT')).toEqual(pair('PASSPORT'))
    })

    it('does not check the status after a revoke call that succeeded', async () => {
      await store.put(pair('PASSPORT'))
      await revokeIdentityPair(deps, 'PASSPORT')
      expect(checked).toEqual([])
    })
  })

  it('leaves the pair of the other ID type alone', async () => {
    await store.put(pair('PASSPORT'))
    await store.put(pair('NATIONAL_ID'))
    await revokeIdentityPair(deps, 'PASSPORT')
    expect((await store.list()).map((p) => p.idType)).toEqual(['NATIONAL_ID'])
  })

  it('reports not_held when no pair is held, with no call sent', async () => {
    expect((await revokeIdentityPair(deps, 'PASSPORT')).status).toBe('not_held')
    expect(calls).toEqual([])
  })

  describe('the VC cache entry of the revoked Agent Cert', () => {
    const CERT_TEMPLATE = 'did:zid:verified-agent-cert'
    let cache: VcCacheStore
    const cached = (vcId: string): CachedVc => ({ templateId: CERT_TEMPLATE, vc: { id: vcId }, vcId, issuedAt: '2026-12-17T00:00:00Z' })
    beforeEach(async () => {
      cache = createFsVcCache(join(root, 'vc-cache'))
      deps.cache = cache
      await cache.set(CERT_TEMPLATE, cached('cert-PASSPORT-1'))
    })

    it('is removed once both credentials are revoked', async () => {
      await store.put(pair('PASSPORT'))
      expect((await revokeIdentityPair(deps, 'PASSPORT')).status).toBe('revoked')
      expect(await cache.get(CERT_TEMPLATE)).toBeNull()
    })

    it('is removed when a retry finishes a partial revoke', async () => {
      await store.put(pair('PASSPORT'))
      failOn.add('identity-PASSPORT-1')
      await revokeIdentityPair(deps, 'PASSPORT')
      failOn.clear()
      expect((await revokeIdentityPair(deps, 'PASSPORT')).status).toBe('revoked')
      expect(await cache.get(CERT_TEMPLATE)).toBeNull()
    })

    it('stays when the cert revoke fails', async () => {
      await store.put(pair('PASSPORT'))
      failOn.add('cert-PASSPORT-1')
      expect((await revokeIdentityPair(deps, 'PASSPORT')).status).toBe('not_revoked')
      expect(await cache.get(CERT_TEMPLATE)).toEqual(cached('cert-PASSPORT-1'))
    })

    it('stays when the revoke is partial (Identity VC failed)', async () => {
      await store.put(pair('PASSPORT'))
      failOn.add('identity-PASSPORT-1')
      expect((await revokeIdentityPair(deps, 'PASSPORT')).status).toBe('partially_revoked')
      expect(await cache.get(CERT_TEMPLATE)).toEqual(cached('cert-PASSPORT-1'))
    })

    it('is not touched when the cache holds a different cert under the same template (a newer one)', async () => {
      await cache.set(CERT_TEMPLATE, cached('cert-newer'))
      await store.put(pair('PASSPORT'))
      expect((await revokeIdentityPair(deps, 'PASSPORT')).status).toBe('revoked')
      expect(await cache.get(CERT_TEMPLATE)).toEqual(cached('cert-newer'))
    })

    it('reports the revoke even when the cache entry cannot be removed', async () => {
      await store.put(pair('PASSPORT'))
      deps.cache = { ...cache, remove: async () => { throw new Error('EACCES') } }
      const outcome = await revokeIdentityPair(deps, 'PASSPORT')
      expect(outcome.status).toBe('revoked')
      expect(outcome.storeError).toContain('EACCES')
      expect(await store.get('PASSPORT')).toBeNull()
    })

    it('is removed through the confirmed revoke_credential tool too', async () => {
      await store.put(pair('PASSPORT'))
      expect((await confirmAndRevoke()).status).toBe('revoked')
      expect(await cache.get(CERT_TEMPLATE)).toBeNull()
    })

    it("is removed when the wallet's revoke_credential tool revokes, using the wallet's own cache", async () => {
      await store.put(pair('PASSPORT'))
      const tools = createTools({
        config: { holderDid: AGENT, zetrixAddress: 'ZTX3me', network: 'zetrix:testnet' },
        identityPairs: store,
        revokeVc: deps.revokeVc,
        cache,
      } as unknown as ToolDeps)
      const first = await tools.revoke_credential({})
      const done = await tools.revoke_credential({ confirmId: first.confirmId as string })
      expect(done.status).toBe('revoked')
      expect(await cache.get(CERT_TEMPLATE)).toBeNull()
    })
  })

  it('reports the revoke even when the wallet cannot record it', async () => {
    await store.put(pair('PASSPORT'))
    const outcome = await revokeIdentityPair({ ...deps, pairs: { ...store, remove: async () => { throw new Error('disk full') } } }, 'PASSPORT')
    expect(outcome.status).toBe('revoked')
    expect(outcome.storeError).toBe('disk full')
  })
})

describe('revoke_credential tool', () => {
  it('changes nothing without confirmId and shows both credentials, no personal data', async () => {
    await store.put(pair('PASSPORT'))
    const res = await revokeCredentialTool(deps, {})
    expect(res.status).toBe('OWNER_CONFIRMATION_REQUIRED')
    expect(calls).toEqual([])
    const text = JSON.stringify(res)
    expect(text).toContain('cert-PASSPORT-1')
    expect(text).toContain('identity-PASSPORT-1')
    expect(text).not.toContain('SECRET-123')
  })

  it('revokes the pair with the confirmId of its summary and reports each id', async () => {
    await store.put(pair('PASSPORT'))
    const res = await confirmAndRevoke({ idType: 'PASSPORT' })
    expect(res.status).toBe('revoked')
    expect(calls).toEqual(['cert-PASSPORT-1', 'identity-PASSPORT-1'])
    expect(res.message).toMatch(/both revoked/)
  })

  it('refuses a wrong confirmId with a fresh summary and sends nothing', async () => {
    await store.put(pair('PASSPORT'))
    const res = await revokeCredentialTool(deps, { confirmId: 'nope' })
    expect(res.error).toMatch(/out of date/)
    expect(res.confirmId).toEqual(expect.any(String))
    expect(calls).toEqual([])
  })

  it('given only the Agent Cert vcId, still revokes both: the cert is never revoked alone', async () => {
    await store.put(pair('PASSPORT'))
    const res = await confirmAndRevoke({ vcId: 'cert-PASSPORT-1' })
    expect(calls).toEqual(['cert-PASSPORT-1', 'identity-PASSPORT-1'])
    expect(res.status).toBe('revoked')
  })

  it('given the Identity VC vcId, revokes the Agent Cert first', async () => {
    await store.put(pair('PASSPORT'))
    await confirmAndRevoke({ vcId: 'identity-PASSPORT-1' })
    expect(calls).toEqual(['cert-PASSPORT-1', 'identity-PASSPORT-1'])
  })

  it('asks which ID type when two pairs are held', async () => {
    await store.put(pair('PASSPORT'))
    await store.put(pair('NATIONAL_ID'))
    const res = await revokeCredentialTool(deps, {})
    expect(res.status).toBe('CHOOSE_ID_TYPE')
    expect(calls).toEqual([])
  })

  it('tells the owner plainly when the cert was revoked and the Identity VC was not', async () => {
    await store.put(pair('PASSPORT'))
    failOn.add('identity-PASSPORT-1')
    const res = await confirmAndRevoke({ idType: 'PASSPORT' })
    expect(res.status).toBe('partially_revoked')
    expect(res.message).toMatch(/Identity VC is NOT/)
    // The next summary says the cert is already revoked; confirming it sends only the Identity VC.
    failOn.clear()
    calls = []
    const next = await revokeCredentialTool(deps, { idType: 'PASSPORT' })
    expect(JSON.stringify(next.summary)).toContain('alreadyRevokedAt')
    const done = await revokeCredentialTool(deps, { idType: 'PASSPORT', confirmId: next.confirmId as string })
    expect(calls).toEqual(['identity-PASSPORT-1'])
    expect(done.status).toBe('revoked')
  })

  it('does not revoke a pair that was replaced after the owner agreed', async () => {
    await store.put(pair('PASSPORT', 1))
    const first = await revokeCredentialTool(deps, { idType: 'PASSPORT' })
    await store.put(pair('PASSPORT', 2))
    const res = await revokeCredentialTool(deps, { idType: 'PASSPORT', confirmId: first.confirmId as string })
    expect(res.status).toBe('OWNER_CONFIRMATION_REQUIRED')
    expect(calls).toEqual([])
  })

  it('says nothing is held when the store is empty, and rejects an unknown idType', async () => {
    expect((await revokeCredentialTool(deps, {})).status).toBe('NOTHING_TO_REVOKE')
    await store.put(pair('PASSPORT'))
    expect((await revokeCredentialTool(deps, { idType: 'DRIVING_LICENCE' })).error).toMatch(/idType must be one of/)
    expect(calls).toEqual([])
  })
})

describe('revoke_credential: PolicyVC cascade', () => {
  let cascadeCalls: Array<{ vcId: string; kind?: string; replacement?: boolean }>
  beforeEach(() => {
    cascadeCalls = []
    deps.cascade = {
      afterCredentialRevoked: async (input) => {
        cascadeCalls.push(input)
        return { action: 'revoke_all', services: [] }
      },
    }
  })

  it('tells the cascade the Agent Cert was revoked, once, and reports what it did', async () => {
    await store.put(pair('PASSPORT'))
    const res = await confirmAndRevoke({ idType: 'PASSPORT' })
    expect(res.status).toBe('revoked')
    expect(cascadeCalls).toEqual([{ vcId: 'cert-PASSPORT-1', kind: 'agent_cert' }])
    expect(res.policyVcs).toEqual({ action: 'revoke_all', services: [] })
  })

  it('runs it when only the cert was revoked, and again when the Identity VC follows', async () => {
    await store.put(pair('PASSPORT'))
    failOn.add('identity-PASSPORT-1')
    const partial = await confirmAndRevoke({ idType: 'PASSPORT' })
    expect(partial.status).toBe('partially_revoked')
    expect(cascadeCalls).toEqual([{ vcId: 'cert-PASSPORT-1', kind: 'agent_cert' }])
    failOn.clear()
    await confirmAndRevoke({ idType: 'PASSPORT' })
    expect(cascadeCalls).toHaveLength(2)
    expect(cascadeCalls[1]).toEqual({ vcId: 'cert-PASSPORT-1', kind: 'agent_cert' })
  })

  it('does not run it when the cert revoke failed or nothing was revoked', async () => {
    await store.put(pair('PASSPORT'))
    failOn.add('cert-PASSPORT-1')
    const res = await confirmAndRevoke({ idType: 'PASSPORT' })
    expect(res.status).toBe('not_revoked')
    const stale = await revokeCredentialTool(deps, { idType: 'PASSPORT', confirmId: 'nope' })
    expect(stale.error).toBeDefined()
    expect(cascadeCalls).toEqual([])
    expect(res.policyVcs).toBeUndefined()
  })

  it('a cascade that throws does not hide the revoke', async () => {
    deps.cascade = { afterCredentialRevoked: async () => { throw new Error('chain down') } }
    await store.put(pair('PASSPORT'))
    const res = await confirmAndRevoke({ idType: 'PASSPORT' })
    expect(res.status).toBe('revoked')
    expect(res.message).toMatch(/both revoked/)
    expect(res.policyVcError).toMatch(/chain down/)
  })
})
