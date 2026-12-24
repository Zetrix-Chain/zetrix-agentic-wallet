import { describe, it, expect } from 'vitest'
import { originOf, verifierOrigin, assertChallengeTargetsVerifier } from '../x401-audience'
import { ProveRefusal } from '../orchestrator/prove-refusal'

/** The audience is the origin of the verifier this wallet is configured to present to, never what a challenge says. */
describe('originOf', () => {
  it('reduces a URL to scheme://host[:port]: lower case, default port dropped, no path', () => {
    expect(originOf('https://Zid-OID4VP-Sandbox.zetrix.com/api/v1/presentation/pres_1?x=1#f')).toBe('https://zid-oid4vp-sandbox.zetrix.com')
    expect(originOf('https://host.example:443/a')).toBe('https://host.example')
    expect(originOf('http://host.example:80')).toBe('http://host.example')
    expect(originOf('http://localhost:8080/api/v1/presentation/submit')).toBe('http://localhost:8080')
    expect(originOf('https://host.example:8443/x')).toBe('https://host.example:8443')
  })

  it('drops userinfo, which is not part of an origin', () => {
    expect(originOf('https://user:pass@host.example/x')).toBe('https://host.example')
  })

  it('is undefined for anything that is not an http(s) URL', () => {
    for (const bad of ['', 'host.example', 'ftp://host.example', 'javascript:alert(1)', 'not a url', '//host.example']) {
      expect(originOf(bad), bad).toBeUndefined()
    }
  })
})

describe('verifierOrigin: the verifier the wallet presents to', () => {
  it('is the origin the x401 client derives from the network when no address is configured', () => {
    expect(verifierOrigin({ network: 'zetrix:testnet' })).toBe('https://zid-oid4vp-sandbox.zetrix.com')
    expect(verifierOrigin({ network: 'zetrix:mainnet' })).toBe('https://zid-oid4vp.zetrix.com')
  })

  it('is the origin of an explicitly configured verifier address, which wins over the network', () => {
    expect(verifierOrigin({ network: 'zetrix:testnet', oid4vpBaseUrl: 'https://Verifier.Test:8443/api' })).toBe('https://verifier.test:8443')
    expect(verifierOrigin({ network: 'zetrix:mainnet', oid4vpBaseUrl: 'http://localhost:8080/api' })).toBe('http://localhost:8080')
  })

  it('is the origin of the address the client would use: a blank override falls back to the network, like the client', () => {
    expect(verifierOrigin({ network: 'zetrix:testnet', oid4vpBaseUrl: '   ' })).toBe('https://zid-oid4vp-sandbox.zetrix.com')
  })

  it('is undefined, not an error, when the address is unusable or the network unknown', () => {
    expect(verifierOrigin({ network: 'zetrix:nowhere' })).toBeUndefined()
    expect(verifierOrigin({ network: 'zetrix:testnet', oid4vpBaseUrl: 'not a url' })).toBeUndefined()
    expect(verifierOrigin({ network: 'zetrix:testnet', oid4vpBaseUrl: 'ftp://verifier.test' })).toBeUndefined()
  })

  it('is not influenced by anything in a challenge: it takes no challenge at all', () => {
    // the function's whole input is the wallet's configuration; a challenge naming another host cannot change the answer
    expect(verifierOrigin.length).toBe(1)
  })
})

/** A challenge may name any verifier; the wallet answers only one aimed at the verifier in its own config. */
describe('assertChallengeTargetsVerifier', () => {
  const ORIGIN = 'https://avg.test'
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url')
  const codeOf = (header: string, origin = ORIGIN): string | undefined => {
    try {
      assertChallengeTargetsVerifier(header, origin)
      return undefined
    } catch (err) {
      expect(err).toBeInstanceOf(ProveRefusal)
      return (err as ProveRefusal).code
    }
  }

  it('passes when request_uri is on the configured origin', () => {
    expect(codeOf(enc({ request_id: 'r1', request_uri: 'https://avg.test/v1/presentation/r1' }))).toBeUndefined()
  })

  it('passes when the configured base has a path and request_uri shares only its origin', () => {
    // the configured base https://avg.test/api has origin https://avg.test; only the origin is compared
    expect(codeOf(enc({ request_id: 'r1', request_uri: 'https://AVG.test:443/other/v1/presentation/r1' }))).toBeUndefined()
  })

  it('passes when the challenge names no address at all: the client uses the configured base', () => {
    expect(codeOf(enc({ request_id: 'r1' }))).toBeUndefined()
  })

  it('UNTRUSTED_VERIFIER when request_uri is https://attacker.example/v1/presentation/<id>', () => {
    expect(codeOf(enc({ request_id: 'r1', request_uri: 'https://attacker.example/v1/presentation/r1' }))).toBe('UNTRUSTED_VERIFIER')
  })

  it('UNTRUSTED_VERIFIER when only verification_data.requestUri is foreign', () => {
    const header = enc({
      request_id: 'r1',
      request_uri: 'https://avg.test/v1/presentation/r1',
      verification_data: { requestUri: 'https://attacker.example/v1/presentation/r1' },
    })
    expect(codeOf(header)).toBe('UNTRUSTED_VERIFIER')
  })

  it('UNTRUSTED_VERIFIER when the address is not an http(s) URL', () => {
    expect(codeOf(enc({ request_id: 'r1', request_uri: 'javascript:alert(1)' }))).toBe('UNTRUSTED_VERIFIER')
  })

  it('the refusal names the challenge host, not the configured one', () => {
    try {
      assertChallengeTargetsVerifier(enc({ request_id: 'r1', request_uri: 'https://attacker.example/x' }), ORIGIN)
    } catch (err) {
      expect((err as Error).message).toMatch(/attacker\.example/)
      expect((err as Error).message).not.toMatch(/avg\.test/)
      return
    }
    throw new Error('expected a refusal')
  })

  it('INVALID_PROOF_REQUEST for non-base64 and for JSON without request_id', () => {
    expect(codeOf('%%% not base64 %%%')).toBe('INVALID_PROOF_REQUEST')
    expect(codeOf(Buffer.from('not json', 'utf8').toString('base64url'))).toBe('INVALID_PROOF_REQUEST')
    expect(codeOf(enc({ request_uri: 'https://avg.test/v1/presentation/r1' }))).toBe('INVALID_PROOF_REQUEST')
    expect(codeOf(enc(['r1']))).toBe('INVALID_PROOF_REQUEST')
  })
})
