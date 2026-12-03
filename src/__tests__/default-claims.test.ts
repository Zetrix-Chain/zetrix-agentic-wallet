/**
 * A proof request whose query names no claims is answered with the default claims of the
 * credential being presented, never with an empty reveal list (MBI reads an empty list as "reveal all").
 */
import { describe, expect, it } from 'vitest'
import { defaultClaimsFor, presentedCredentialKind, proofRevealList } from '../orchestrator/default-claims.js'
import { ProveRefusal } from '../orchestrator/prove-refusal.js'

const TESTNET = 'zetrix:testnet'
const MAINNET = 'zetrix:mainnet'

const verifiedTestnet = {
  credentialSubject: {
    id: 'did:zid:h',
    verifiedAgentCert: { agentName: 'Bot', ownerName: 'Ali', ownerId: '900101', ownerVerified: 'true', evidenceProvider: 'MyDigital ID' },
  },
}
const verifiedMainnet = {
  credentialSubject: { id: 'did:zid:h', verifiedAiBirthcert: { agentName: 'Bot', ownerName: 'Ali', ownerVerified: 'true', evidenceProvider: 'MyDigital ID' } },
}
const basicTestnet = { credentialSubject: { id: 'did:zid:h', basicAgentCert: { agentName: 'Bot', agentPurpose: 'shopping' } } }
const basicMainnet = { credentialSubject: { id: 'did:zid:h', aiBirthcert: { agentUsername: 'bot01', agentId: 'x' } } }
const unknownKind = { credentialSubject: { id: 'did:zid:h', somethingElse: { name: 'Ali' } } }

const VERIFIED_TESTNET_DEFAULTS = ['verifiedAgentCert.agentName', 'verifiedAgentCert.ownerVerified', 'verifiedAgentCert.evidenceProvider']
const VERIFIED_MAINNET_DEFAULTS = ['verifiedAiBirthcert.agentName', 'verifiedAiBirthcert.ownerVerified', 'verifiedAiBirthcert.evidenceProvider']

const q = (root: string, ...claims: string[]) => ({ credentials: [{ id: 'tpl', format: 'ldp_vc', claims: claims.map((c) => ({ path: [root, c] })) }] })

const refusalOf = (fn: () => unknown): string | undefined => {
  try {
    fn()
  } catch (err) {
    return err instanceof ProveRefusal ? err.code : `not a refusal: ${String(err)}`
  }
  return undefined
}

describe('presentedCredentialKind', () => {
  it('reads the kind from the credential root, on either network', () => {
    expect(presentedCredentialKind(verifiedTestnet)).toBe('verified')
    expect(presentedCredentialKind(verifiedMainnet)).toBe('verified')
    expect(presentedCredentialKind(basicTestnet)).toBe('basic')
    expect(presentedCredentialKind(basicMainnet)).toBe('basic')
  })

  it('is undefined for any other credential, or not a credential at all', () => {
    expect(presentedCredentialKind(unknownKind)).toBeUndefined()
    expect(presentedCredentialKind({ credentialSubject: { verifiedAgentCert: { ownerVerified: 'false' } } })).toBeUndefined()
    expect(presentedCredentialKind(undefined)).toBeUndefined()
    expect(presentedCredentialKind('vc')).toBeUndefined()
  })
})

describe('defaultClaimsFor', () => {
  it('Verified on testnet: agentName, evidenceProvider, ownerVerified under verifiedAgentCert, in the order the credential signed them', () => {
    expect(defaultClaimsFor(verifiedTestnet, TESTNET)).toEqual(VERIFIED_TESTNET_DEFAULTS)
  })

  it('Verified on mainnet keeps its own names (verifiedAiBirthcert)', () => {
    expect(defaultClaimsFor(verifiedMainnet, MAINNET)).toEqual(VERIFIED_MAINNET_DEFAULTS)
  })

  it('Basic: agentName on testnet, agentUsername on mainnet', () => {
    expect(defaultClaimsFor(basicTestnet, TESTNET)).toEqual(['basicAgentCert.agentName'])
    expect(defaultClaimsFor(basicMainnet, MAINNET)).toEqual(['aiBirthcert.agentUsername'])
  })

  it('a credential under the other network\'s root still gets its own default claims', () => {
    expect(defaultClaimsFor(verifiedMainnet, TESTNET)).toEqual(VERIFIED_MAINNET_DEFAULTS)
    expect(defaultClaimsFor(verifiedTestnet, MAINNET)).toEqual(VERIFIED_TESTNET_DEFAULTS)
  })

  it('only the default claims the credential holds', () => {
    const partial = { credentialSubject: { verifiedAgentCert: { agentName: 'Bot', ownerVerified: 'true' } } }
    expect(defaultClaimsFor(partial, TESTNET)).toEqual(['verifiedAgentCert.agentName', 'verifiedAgentCert.ownerVerified'])
  })

  it('undefined for an unknown kind, or when the credential holds none of its default claims', () => {
    expect(defaultClaimsFor(unknownKind, TESTNET)).toBeUndefined()
    expect(defaultClaimsFor({ credentialSubject: { basicAgentCert: { agentPurpose: 'x' } } }, TESTNET)).toBeUndefined()
  })
})

describe('proofRevealList', () => {
  const base = { vc: verifiedTestnet, network: TESTNET }

  it('no query at all: the default claims', () => {
    expect(proofRevealList({ ...base, credentialQuery: undefined })).toEqual(VERIFIED_TESTNET_DEFAULTS)
    expect(proofRevealList({ ...base, credentialQuery: {} })).toEqual(VERIFIED_TESTNET_DEFAULTS)
  })

  it('a query with no credentials, or credentials with empty claims: the default claims', () => {
    expect(proofRevealList({ ...base, credentialQuery: { credentials: [] } })).toEqual(VERIFIED_TESTNET_DEFAULTS)
    expect(proofRevealList({ ...base, credentialQuery: { credentials: [{ id: 'tpl', claims: [] }] } })).toEqual(VERIFIED_TESTNET_DEFAULTS)
    expect(proofRevealList({ ...base, credentialQuery: { credentials: [{ id: 'tpl' }] } })).toEqual(VERIFIED_TESTNET_DEFAULTS)
  })

  it('a query whose claims all fail to resolve against the credential: the default claims', () => {
    expect(proofRevealList({ ...base, credentialQuery: q('noSuchRoot', 'noSuchClaim', 'nor-this') })).toEqual(VERIFIED_TESTNET_DEFAULTS)
  })

  it('mainnet names on mainnet, Basic for a Basic credential', () => {
    expect(proofRevealList({ vc: verifiedMainnet, network: MAINNET, credentialQuery: {} })).toEqual(VERIFIED_MAINNET_DEFAULTS)
    expect(proofRevealList({ vc: basicTestnet, network: TESTNET, credentialQuery: {} })).toEqual(['basicAgentCert.agentName'])
    expect(proofRevealList({ vc: basicMainnet, network: MAINNET, credentialQuery: {} })).toEqual(['aiBirthcert.agentUsername'])
  })

  it('a caller\'s empty revealAttribute names nothing, so it gets the same treatment as none (never reveal all)', () => {
    expect(proofRevealList({ ...base, credentialQuery: {}, revealAttribute: [] })).toEqual(VERIFIED_TESTNET_DEFAULTS)
    expect(proofRevealList({ ...base, credentialQuery: q('verifiedAgentCert', 'ownerName'), revealAttribute: [] })).toEqual(['verifiedAgentCert.ownerName'])
  })

  it('NO_DEFAULT_CLAIMS for a query naming nothing and a credential with no default claims, rather than revealing everything', () => {
    expect(refusalOf(() => proofRevealList({ vc: unknownKind, network: TESTNET, credentialQuery: {} }))).toBe('NO_DEFAULT_CLAIMS')
    expect(refusalOf(() => proofRevealList({ vc: unknownKind, network: TESTNET, credentialQuery: q('x', 'y') }))).toBe('NO_DEFAULT_CLAIMS')
    expect(refusalOf(() => proofRevealList({ vc: undefined, network: TESTNET, credentialQuery: {} }))).toBe('NO_DEFAULT_CLAIMS')
  })

  describe('unchanged when the query names claims', () => {
    it('returns what the query asks for, resolved and ordered as before', () => {
      expect(proofRevealList({ ...base, credentialQuery: q('verifiedAgentCert', 'ownerName', 'agentName') })).toEqual([
        'verifiedAgentCert.agentName',
        'verifiedAgentCert.ownerName',
      ])
    })

    it('keeps a claim that does not resolve when another one does', () => {
      expect(proofRevealList({ ...base, credentialQuery: q('verifiedAgentCert', 'agentName', 'noSuchClaim') })).toEqual([
        'verifiedAgentCert.agentName',
        'verifiedAgentCert.noSuchClaim',
      ])
    })

    it('a parent path counts as resolved (it covers claims under it)', () => {
      expect(proofRevealList({ ...base, credentialQuery: { credentials: [{ claims: [{ path: ['verifiedAgentCert'] }] }] } })).toEqual(['verifiedAgentCert'])
    })

    it('a caller\'s own non-empty revealAttribute is used as is, even for an unknown credential', () => {
      expect(proofRevealList({ ...base, credentialQuery: {}, revealAttribute: ['verifiedAgentCert.ownerName'] })).toEqual(['verifiedAgentCert.ownerName'])
      expect(proofRevealList({ vc: unknownKind, network: TESTNET, credentialQuery: {}, revealAttribute: ['somethingElse.name'] })).toEqual(['somethingElse.name'])
    })
  })

  it('never returns an empty list', () => {
    const queries = [undefined, {}, { credentials: [] }, { credentials: [{ claims: [] }] }, q('a', 'b'), q('verifiedAgentCert', 'agentName')]
    for (const credentialQuery of queries) {
      for (const revealAttribute of [undefined, []]) {
        expect(proofRevealList({ ...base, credentialQuery, revealAttribute }).length).toBeGreaterThan(0)
      }
    }
  })
})
