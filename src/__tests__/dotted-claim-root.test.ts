/**
 * The mainnet Agent Cert templates have their version in the name, so a credential's claim root has dots in it
 * (`basicAgentCert1.0.0`, `verifiedAgentCert1.0.0`). Such a root is one key, not four levels, and everything that reads
 * or names a claim has to treat it so. The claim names are the mainnet templates' own.
 */
import { describe, expect, it } from 'vitest'
import { dcqlToRevealAttributes, resolveRevealPath, unresolvedRevealPaths } from '../clients/mbi-vp-adapter.js'
import { defaultRevealFor } from '../default-reveal.js'
import { defaultClaimsFor, presentedCredentialKind, proofRevealList } from '../orchestrator/default-claims.js'
import { disclosedClaims, personalClaims } from '../orchestrator/disclosure-consent.js'
import { isVerifiedAgentCert } from '../orchestrator/present-credential.js'

const MAINNET = 'zetrix:mainnet'
const V = 'verifiedAgentCert1.0.0'
const B = 'basicAgentCert1.0.0'

const basic = { credentialSubject: { id: 'did:zid:h', [B]: { agentName: 'Bot', agentPurpose: 'shopping' } } }
const verified = {
  credentialSubject: {
    id: 'did:zid:h',
    [V]: {
      id: 'did:zid:agent',
      agentName: 'Bot',
      agentPurpose: 'shopping',
      ownerType: 'individual',
      ownerVerified: 'true',
      ownerName: 'Ali',
      dateOfBirth: '1990-01-01',
      evidenceProvider: 'MyDigital ID',
      evidenceVerificationDate: '2026-12-15',
    },
  },
}

const query = (...paths: string[][]) => ({ credentials: [{ id: 'tpl', claims: paths.map((path) => ({ path })) }] })

describe('recognising a mainnet Agent Cert by its root', () => {
  it('a Verified one is presentable', () => {
    expect(isVerifiedAgentCert(verified)).toBe(true)
  })

  it('a Verified one whose owner was not verified is not', () => {
    expect(isVerifiedAgentCert({ credentialSubject: { [V]: { agentName: 'Bot', ownerVerified: 'false' } } })).toBe(false)
  })

  it('names each kind', () => {
    expect(presentedCredentialKind(verified)).toBe('verified')
    expect(presentedCredentialKind(basic)).toBe('basic')
  })

  it('does not accept a root of a version it does not know', () => {
    expect(isVerifiedAgentCert({ credentialSubject: { 'verifiedAgentCert9.9.9': { ownerVerified: 'true' } } })).toBe(false)
    expect(presentedCredentialKind({ credentialSubject: { 'basicAgentCert9.9.9': { agentName: 'Bot' } } })).toBeUndefined()
  })
})

describe('the default claims of a mainnet Agent Cert', () => {
  it('create_verification_qr: the standard set under its own root', () => {
    expect(defaultRevealFor('verified', verified)).toEqual([`${V}.agentName`, `${V}.evidenceProvider`, `${V}.ownerVerified`])
    expect(defaultRevealFor('basic', basic)).toEqual([`${B}.agentName`])
  })

  it('prove_identity: the same set in the signed order', () => {
    expect(defaultClaimsFor(verified)).toEqual([`${V}.agentName`, `${V}.ownerVerified`, `${V}.evidenceProvider`])
    expect(defaultClaimsFor(basic)).toEqual([`${B}.agentName`])
  })

  it('are shared without asking, and nothing else is', () => {
    const claims = [`${V}.agentName`, `${V}.ownerVerified`, `${V}.evidenceProvider`, `${B}.agentName`]
    expect(personalClaims(claims)).toEqual([])
    expect(personalClaims([...claims, `${V}.ownerName`, `${V}.dateOfBirth`])).toEqual([`${V}.ownerName`, `${V}.dateOfBirth`])
  })
})

describe('naming a claim under a dotted root', () => {
  it('a full path that is there is kept, though a top-level claim has the same last name', () => {
    expect(resolveRevealPath(`${V}.id`, verified)).toBe(`${V}.id`)
    expect(resolveRevealPath('id', verified)).toBe('id')
  })

  it('a query path is read the same whether the root is one segment or was split at its dots', () => {
    expect(dcqlToRevealAttributes(query([V, 'id']), verified)).toEqual([`${V}.id`])
    expect(dcqlToRevealAttributes(query(`${V}.id`.split('.')), verified)).toEqual([`${V}.id`])
  })

  it('a query written for the undotted root still finds the claim', () => {
    expect(proofRevealList({ vc: verified, network: MAINNET, credentialQuery: query(['verifiedAgentCert', 'ownerName']) })).toEqual([`${V}.ownerName`])
  })

  it('a query for the whole root asks the owner about every claim under it', () => {
    const disclosed = disclosedClaims({ credentialQuery: query([V]), vc: verified })
    expect(disclosed).toHaveLength(9)
    expect(disclosed).toContain(`${V}.ownerName`)
  })
})

describe('checking named paths against a credential with a dotted root', () => {
  it('accepts a single attribute', () => {
    expect(unresolvedRevealPaths([`${B}.agentName`], basic)).toEqual([])
  })

  it('returns the root, a part of the root and a typo as not a single attribute', () => {
    const paths = [B, 'basicAgentCert1', 'basicAgentCert1.0', `${B}.agentNmae`]
    expect(unresolvedRevealPaths(paths, basic)).toEqual(paths)
  })

  it('cannot judge a credential where one path names two claims, or a claim and a parent', () => {
    expect(unresolvedRevealPaths(['a.b.c'], { credentialSubject: { 'a.b': { c: 1 }, a: { b: { c: 2 } } } })).toBeNull()
    expect(unresolvedRevealPaths(['a.b'], { credentialSubject: { 'a.b': 1, a: { b: { c: 1 } } } })).toBeNull()
  })
})
