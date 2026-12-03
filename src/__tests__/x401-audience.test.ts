import { describe, it, expect } from 'vitest'
import { originOf, verifierOrigin, proofRequestTarget } from '../x401-audience'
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

/**
 * The AVG a proof request names. The wallet takes the verifier from the header, then checks it against the service's
 * registry card; here only the form of the header is checked: anything malformed is INVALID_PROOF_REQUEST, before any network call.
 */
describe('proofRequestTarget', () => {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url')
  const req = (uri: unknown, vdUri: unknown = uri, id = 'r1') =>
    enc({ request_id: id, request_uri: uri, verification_data: { requestUri: vdUri, nonce: 'n1' }, nonce: 'n1' })
  const codeOf = (header: string, network = 'zetrix:testnet'): string | undefined => {
    try {
      proofRequestTarget(header, network)
      return undefined
    } catch (err) {
      expect(err).toBeInstanceOf(ProveRefusal)
      return (err as ProveRefusal).code
    }
  }

  it('takes the AVG base and origin from request_uri, with the request id', () => {
    expect(proofRequestTarget(req('https://AVG.test:443/v1/presentation/r1'), 'zetrix:testnet')).toEqual({
      requestId: 'r1',
      avgBaseUrl: 'https://avg.test',
      avgOrigin: 'https://avg.test',
    })
  })

  it('keeps a path prefix in the base, which the x401 client fetches from', () => {
    expect(proofRequestTarget(req('https://avg.test/gw/v1/presentation/r1'), 'zetrix:testnet')).toMatchObject({ avgBaseUrl: 'https://avg.test/gw', avgOrigin: 'https://avg.test' })
  })

  it('accepts plain http only on a loopback host', () => {
    expect(proofRequestTarget(req('http://localhost:4000/v1/presentation/r1'), 'zetrix:testnet').avgOrigin).toBe('http://localhost:4000')
    expect(proofRequestTarget(req('http://127.0.0.1:4000/v1/presentation/r1'), 'zetrix:testnet').avgOrigin).toBe('http://127.0.0.1:4000')
    expect(codeOf(req('http://avg.test/v1/presentation/r1'))).toBe('INVALID_PROOF_REQUEST')
  })

  // Found in review: the definition is read from this address before the registry check, so it must not reach into the
  // owner's machine on mainnet, or into a private network anywhere.
  it('plain http to a loopback host only off mainnet', () => {
    for (const host of ['localhost:4000', '127.0.0.1:4000', '[::1]:4000']) {
      expect(codeOf(req(`http://${host}/v1/presentation/r1`), 'zetrix:testnet'), host).toBeUndefined()
      expect(codeOf(req(`http://${host}/v1/presentation/r1`), 'zetrix:mainnet'), host).toBe('INVALID_PROOF_REQUEST')
    }
  })

  it('no loopback host on mainnet, by name or IP literal, over https either', () => {
    for (const host of ['localhost', 'app.localhost', '127.0.0.1', '127.1.2.3', '[::1]', '[::ffff:127.0.0.1]']) {
      expect(codeOf(req(`https://${host}/v1/presentation/r1`), 'zetrix:mainnet'), host).toBe('INVALID_PROOF_REQUEST')
    }
  })

  it.each([
    '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.254', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1',
    '100.127.255.254', '224.0.0.1', '255.255.255.255', '[::]', '[fc00::1]', '[fd12:3456::1]', '[fe80::1]', '[febf::1]',
    '[::ffff:10.0.0.1]', '[::ffff:169.254.169.254]', '[::ffff:192.168.0.1]', '[64:ff9b::a00:1]', '[ff02::1]',
    // Forms the URL parser rewrites to a private dotted address: hex, a single number, short dotted.
    '0xa9.0xfe.0xa9.0xfe', '167772161', '10.1',
  ])('https to the non-public IP literal %s is refused on every network', (host) => {
    for (const network of ['zetrix:testnet', 'zetrix:mainnet']) {
      expect(codeOf(req(`https://${host}/v1/presentation/r1`), network), `${host} on ${network}`).toBe('INVALID_PROOF_REQUEST')
    }
  })

  it('a public IP literal or a host name is accepted over https on mainnet', () => {
    for (const host of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '[2606:4700::1111]', 'avg.zetrix.com']) {
      expect(codeOf(req(`https://${host}/v1/presentation/r1`), 'zetrix:mainnet'), host).toBeUndefined()
    }
  })

  it('INVALID_PROOF_REQUEST when request_uri or verification_data.requestUri is missing', () => {
    expect(codeOf(enc({ request_id: 'r1', request_uri: 'https://avg.test/v1/presentation/r1' }))).toBe('INVALID_PROOF_REQUEST')
    expect(codeOf(enc({ request_id: 'r1', verification_data: { requestUri: 'https://avg.test/v1/presentation/r1' } }))).toBe('INVALID_PROOF_REQUEST')
    expect(codeOf(enc({ request_id: 'r1' }))).toBe('INVALID_PROOF_REQUEST')
  })

  it('INVALID_PROOF_REQUEST when the two addresses disagree', () => {
    expect(codeOf(req('https://avg.test/v1/presentation/r1', 'https://other.test/v1/presentation/r1'))).toBe('INVALID_PROOF_REQUEST')
  })

  it('INVALID_PROOF_REQUEST for a wrong path: not /v1/presentation/{request_id}', () => {
    for (const uri of ['https://avg.test/v1/presentation/other', 'https://avg.test/v1/presentations/r1', 'https://avg.test/', 'https://avg.test/v1/presentation/r1/x']) {
      expect(codeOf(req(uri)), uri).toBe('INVALID_PROOF_REQUEST')
    }
  })

  it('INVALID_PROOF_REQUEST for a user name or password, a query or a fragment in the address', () => {
    expect(codeOf(req('https://user@avg.test/v1/presentation/r1'))).toBe('INVALID_PROOF_REQUEST')
    expect(codeOf(req('https://user:pw@avg.test/v1/presentation/r1'))).toBe('INVALID_PROOF_REQUEST')
    expect(codeOf(req('https://avg.test/v1/presentation/r1?x=1'))).toBe('INVALID_PROOF_REQUEST')
    expect(codeOf(req('https://avg.test/v1/presentation/r1#f'))).toBe('INVALID_PROOF_REQUEST')
  })

  it('INVALID_PROOF_REQUEST for an address that is not an http(s) URL, or not text', () => {
    for (const uri of ['javascript:alert(1)', 'ftp://avg.test/v1/presentation/r1', 'not a url', 42]) {
      expect(codeOf(req(uri)), String(uri)).toBe('INVALID_PROOF_REQUEST')
    }
  })

  it('INVALID_PROOF_REQUEST for non-base64, for JSON without request_id, and for a non-object', () => {
    expect(codeOf('%%% not base64 %%%')).toBe('INVALID_PROOF_REQUEST')
    expect(codeOf(Buffer.from('not json', 'utf8').toString('base64url'))).toBe('INVALID_PROOF_REQUEST')
    expect(codeOf(enc({ request_uri: 'https://avg.test/v1/presentation/r1' }))).toBe('INVALID_PROOF_REQUEST')
    expect(codeOf(enc(['r1']))).toBe('INVALID_PROOF_REQUEST')
  })

  it('matches a request id that needs encoding the way the x401 client encodes it', () => {
    expect(proofRequestTarget(req('https://avg.test/v1/presentation/a%20b', undefined, 'a b'), 'zetrix:testnet').requestId).toBe('a b')
  })
})
