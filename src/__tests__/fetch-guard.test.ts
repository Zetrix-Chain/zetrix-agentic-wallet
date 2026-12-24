import { describe, it, expect, vi } from 'vitest'
import { checkDestination, checkUrlShape, createGuardedFetch, ipAddressKind, MAX_REDIRECTS } from '../fetch-guard'
import { createPayer, policyWriteUrlRefusal } from '../orchestrator/pay'

/**
 * pay_and_fetch fetched any URL the agent passed and returned the answer, so a (prompt-injected) agent could
 * read cloud metadata, this machine or the local network through the wallet. Every request and redirect hop now goes
 * through fetch-guard.ts.
 */

/** A DNS stand-in: each name answers with the addresses given, and an unknown name fails like NXDOMAIN. */
const dns = (table: Record<string, string[]>) =>
  vi.fn(async (hostname: string) => {
    const addresses = table[hostname]
    if (!addresses) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' })
    return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  })

const PUBLIC = dns({
  'api.example.com': ['93.184.216.34'],
  'cdn.example.com': ['2606:4700::1111', '104.16.0.1'],
  'internal.example.com': ['10.0.0.7'],
  'mixed.example.com': ['93.184.216.34', '192.168.1.20'],
  'metadata.example.com': ['169.254.169.254'],
  'v6loop.example.com': ['::1'],
  'mapped.example.com': ['::ffff:10.0.0.1'],
  'empty.example.com': [],
})

const refusedWith = async (p: Promise<unknown>) => {
  const err = await p.then(() => undefined, (e: unknown) => e)
  expect(err).toMatchObject({ code: 'DESTINATION_NOT_ALLOWED', next: 'stop' })
  return err as Error
}

describe('checkUrlShape: refused from the URL alone, before any DNS or request', () => {
  it.each([
    ['cloud metadata', 'https://169.254.169.254/latest/meta-data/'],
    ['cloud metadata over http', 'http://169.254.169.254/latest/meta-data/'],
    ['localhost', 'https://localhost/admin'],
    ['localhost with a port', 'https://localhost:8080/'],
    ['a .localhost name', 'https://api.localhost/'],
    ['127.0.0.1', 'https://127.0.0.1/'],
    ['another loopback address', 'https://127.10.20.30/'],
    ['127.0.0.1 with a trailing dot', 'https://127.0.0.1./'],
    ['10.x', 'https://10.1.2.3/'],
    ['172.16/12', 'https://172.20.0.1/'],
    ['192.168.x', 'https://192.168.0.10/'],
    ['CGNAT 100.64/10', 'https://100.100.1.1/'],
    ['0.0.0.0', 'https://0.0.0.0/'],
    ['multicast', 'https://224.0.0.1/'],
    ['broadcast', 'https://255.255.255.255/'],
    ['[::1]', 'https://[::1]/'],
    ['[::]', 'https://[::]/'],
    ['IPv4-mapped loopback ::ffff:127.0.0.1', 'https://[::ffff:127.0.0.1]/'],
    ['IPv4-mapped metadata', 'https://[::ffff:169.254.169.254]/'],
    ['IPv4-mapped, hex form', 'https://[::ffff:7f00:1]/'],
    ['IPv4-compatible ::10.0.0.1', 'https://[::10.0.0.1]/'],
    ['NAT64 of the metadata address', 'https://[64:ff9b::a9fe:a9fe]/'],
    ['6to4 of loopback', 'https://[2002:7f00:1::]/'],
    ['ULA fc00::/7', 'https://[fd12:3456::1]/'],
    ['link-local fe80::/10', 'https://[fe80::1]/'],
    ['decimal IPv4 (127.0.0.1)', 'https://2130706433/'],
    ['decimal IPv4 (169.254.169.254)', 'https://2852039166/'],
    ['hex IPv4', 'https://0x7f000001/'],
    ['octal IPv4', 'https://0177.0.0.1/'],
    ['short IPv4', 'https://127.1/'],
  ])('%s', async (_label, url) => {
    expect(() => checkUrlShape(url)).toThrow(/this machine|non-public|must be https/)
    const lookup = vi.fn()
    await refusedWith(checkDestination(url, lookup))
    expect(lookup).not.toHaveBeenCalled()
  })

  it.each([
    ['plain http to a public host (any network, mainnet included)', 'http://api.example.com/data'],
    ['file:', 'file:///etc/passwd'],
    ['data:', 'data:text/plain,hello'],
    ['ftp:', 'ftp://api.example.com/'],
  ])('refuses %s: https only', async (_label, url) => {
    const err = await refusedWith(checkDestination(url, PUBLIC))
    expect(err.message).toMatch(/must be https/)
    expect(err.message).toMatch(/Nothing was fetched or paid/)
  })

  it('refuses a user name or password in the URL', async () => {
    const err = await refusedWith(checkDestination('https://user:secret@api.example.com/', PUBLIC))
    expect(err.message).toMatch(/user name or password/)
    expect(err.message).not.toContain('secret')
  })

  it('refuses a string that is not a URL', async () => {
    await refusedWith(checkDestination('not a url', PUBLIC))
  })
})

describe('checkDestination: a host name is resolved, and refused when ANY address is not public', () => {
  it.each([
    ['resolves to 10.x', 'https://internal.example.com/'],
    ['one public and one private address', 'https://mixed.example.com/'],
    ['resolves to the metadata address', 'https://metadata.example.com/'],
    ['resolves to ::1', 'https://v6loop.example.com/'],
    ['resolves to ::ffff:10.0.0.1', 'https://mapped.example.com/'],
  ])('%s', async (_label, url) => {
    const err = await refusedWith(checkDestination(url, PUBLIC))
    expect(err.message).toMatch(/resolves to this machine or a private/)
  })

  it('refuses a name that does not resolve, or resolves to nothing', async () => {
    await refusedWith(checkDestination('https://nowhere.example.com/', PUBLIC))
    await refusedWith(checkDestination('https://empty.example.com/', PUBLIC))
  })

  it('accepts a public https URL, by name (IPv4 and IPv6 answers) or by public address', async () => {
    await expect(checkDestination('https://api.example.com/data?x=1', PUBLIC)).resolves.toBeInstanceOf(URL)
    await expect(checkDestination('https://cdn.example.com/', PUBLIC)).resolves.toBeInstanceOf(URL)
    await expect(checkDestination('https://93.184.216.34/', PUBLIC)).resolves.toBeInstanceOf(URL)
    await expect(checkDestination('https://[2606:4700::1111]/', PUBLIC)).resolves.toBeInstanceOf(URL)
  })
})

describe('ipAddressKind', () => {
  it('reads addresses as DNS returns them, zone included', () => {
    expect(ipAddressKind('fe80::1%eth0')).toBe('non-public')
    expect(ipAddressKind('::1')).toBe('loopback')
    expect(ipAddressKind('8.8.8.8')).toBe('public')
    expect(ipAddressKind('2001:4860:4860::8888')).toBe('public')
    expect(ipAddressKind('example.com')).toBeUndefined()
  })

  it('fails closed on IPv6-looking text it cannot read', () => {
    expect(ipAddressKind('1:2:3:4:5:6:7:8:9')).toBe('non-public')
  })
})

describe('createGuardedFetch: every redirect hop is checked', () => {
  const redirectTo = (location: string, status = 302) => ({ status, type: 'basic', headers: new Headers({ location }), text: async () => '' })
  const ok = { status: 200, type: 'basic', headers: new Headers(), text: async () => 'data' }

  it('never lets fetch follow a redirect itself', async () => {
    const fetchFn = vi.fn().mockResolvedValue(ok)
    await createGuardedFetch({ fetchFn: fetchFn as never, lookup: PUBLIC })('https://api.example.com/', {}, { followRedirects: true })
    expect(fetchFn.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
  })

  it('refuses a redirect to a private address: that address is never fetched', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(redirectTo('http://169.254.169.254/latest/meta-data/iam/'))
    const err = await refusedWith(createGuardedFetch({ fetchFn: fetchFn as never, lookup: PUBLIC })('https://api.example.com/', {}, { followRedirects: true }))
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(err).toMatchObject({ requestsSent: 1 })
    expect(err.message).not.toContain('169.254')
  })

  it('refuses a redirect to a name that resolves to a private address', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(redirectTo('https://internal.example.com/secret'))
    await refusedWith(createGuardedFetch({ fetchFn: fetchFn as never, lookup: PUBLIC })('https://api.example.com/', {}, { followRedirects: true }))
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it(`follows at most ${MAX_REDIRECTS} redirects`, async () => {
    const fetchFn = vi.fn().mockResolvedValue(redirectTo('/again'))
    const err = await refusedWith(createGuardedFetch({ fetchFn: fetchFn as never, lookup: PUBLIC })('https://api.example.com/', {}, { followRedirects: true }))
    expect(err.message).toMatch(/more than 5 times/)
    expect(fetchFn).toHaveBeenCalledTimes(MAX_REDIRECTS + 1)
  })

  it('resolves a relative Location against the current URL, and keeps headers on the same origin', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(redirectTo('/v2/data', 307)).mockResolvedValueOnce(ok)
    await createGuardedFetch({ fetchFn: fetchFn as never, lookup: PUBLIC })(
      'https://api.example.com/v1/data', { method: 'POST', body: '{}', headers: { 'x-payment': 'PAY', authorization: 'Bearer t' } }, { followRedirects: true },
    )
    expect(fetchFn.mock.calls[1][0]).toBe('https://api.example.com/v2/data')
    expect(fetchFn.mock.calls[1][1]).toMatchObject({ method: 'POST', body: '{}', headers: { 'x-payment': 'PAY', authorization: 'Bearer t' } })
  })

  it('drops credentials and the payment header on a redirect to another origin', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(redirectTo('https://cdn.example.com/data', 307)).mockResolvedValueOnce(ok)
    await createGuardedFetch({ fetchFn: fetchFn as never, lookup: PUBLIC })(
      'https://api.example.com/data', { headers: { 'x-payment': 'PAY', authorization: 'Bearer t', accept: 'application/json' } }, { followRedirects: true },
    )
    expect(fetchFn.mock.calls[1][1].headers).toEqual({ accept: 'application/json' })
  })

  it('turns a POST into a GET without a body on 303, as fetch would', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(redirectTo('/result', 303)).mockResolvedValueOnce(ok)
    await createGuardedFetch({ fetchFn: fetchFn as never, lookup: PUBLIC })(
      'https://api.example.com/submit', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }, { followRedirects: true },
    )
    expect(fetchFn.mock.calls[1][1]).toMatchObject({ method: 'GET', body: undefined, headers: {} })
  })
})

describe('pay_and_fetch (createPayer) refuses the destinations before anything is fetched or paid', () => {
  const ACCEPT = { scheme: 'exact', asset: 'ZTX3jmyr', payTo: 'ZTX3pay', maxAmountRequired: '1000' }
  const paymentRequired = { status: 402, type: 'basic', headers: new Headers(), text: async () => '', json: async () => ({ accepts: [ACCEPT] }) }
  const ok = { status: 200, type: 'basic', headers: new Headers(), text: async () => 'data' }
  const redirectTo = (location: string) => ({ status: 302, type: 'basic', headers: new Headers({ location }), text: async () => '' })
  const build = (replies: unknown[], opts: { lookup?: ReturnType<typeof dns>; policyWriteUrl?: string } = {}) => {
    const fetchFn = vi.fn()
    for (const r of replies) fetchFn.mockResolvedValueOnce(r)
    const pay = vi.fn().mockResolvedValue('xpay')
    const resolveAsset = vi.fn().mockResolvedValue({ symbol: 'JMYR', decimals: 6, decimalsReadable: true })
    const payer = createPayer({ pay, resolveAsset, fetchFn: fetchFn as never, lookup: opts.lookup ?? PUBLIC, refuseUrl: policyWriteUrlRefusal(opts.policyWriteUrl) })
    return { fetchFn, pay, payer }
  }

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'https://169.254.169.254/latest/meta-data/',
    'https://localhost/',
    'https://127.0.0.1:3000/',
    'https://10.0.0.1/',
    'https://192.168.1.1/',
    'https://[::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://2130706433/',
    'https://internal.example.com/',
    'http://api.example.com/',
  ])('%s', async (url) => {
    const b = build([ok])
    await refusedWith(b.payer({ url }))
    expect(b.fetchFn).not.toHaveBeenCalled()
    expect(b.pay).not.toHaveBeenCalled()
  })

  it('a Registry service URL (noRedirects) is checked the same way', async () => {
    const b = build([ok])
    await refusedWith(b.payer({ url: 'https://internal.example.com/x' }, { noRedirects: true }))
    expect(b.fetchFn).not.toHaveBeenCalled()
  })

  it('a public https URL still works: 402, pay, retry, body', async () => {
    const b = build([paymentRequired, ok])
    expect(await b.payer({ url: 'https://api.example.com/data' })).toMatchObject({ status: 200, body: 'data', paymentMade: true, asset: 'JMYR' })
    expect(b.pay).toHaveBeenCalledTimes(1)
    expect(b.fetchFn.mock.calls[1][1].headers).toMatchObject({ 'x-payment': 'xpay' })
  })

  it('a redirect to a private address on the first request: nothing paid, the address never fetched', async () => {
    const b = build([redirectTo('http://10.0.0.5/admin')])
    const err = await refusedWith(b.payer({ url: 'https://api.example.com/data' }))
    expect(err.message).toMatch(/Nothing was paid/)
    expect(b.fetchFn).toHaveBeenCalledTimes(1)
    expect(b.pay).not.toHaveBeenCalled()
  })

  it('a redirect to a private address after the payment: reported with the payment, the address never fetched', async () => {
    const b = build([paymentRequired, redirectTo('https://169.254.169.254/latest/meta-data/')])
    const out = await b.payer({ url: 'https://api.example.com/data' })
    expect(out).toMatchObject({ status: 0, body: '', paymentMade: true, amountPaid: '1000' })
    expect(out.reason).toMatch(/payment was sent/)
    expect(out.reason).toMatch(/do not call it/)
    expect(b.fetchFn).toHaveBeenCalledTimes(2)
  })

  it('a name that turns private between the first request and the paid one: the paid request is not sent', async () => {
    const lookup = vi.fn()
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
    const b = build([paymentRequired, ok], { lookup: lookup as never })
    const err = await refusedWith(b.payer({ url: 'https://rebind.example.com/data' }))
    expect(err.message).toMatch(/paid request was not sent, so nothing was paid/)
    expect(b.fetchFn).toHaveBeenCalledTimes(1)
  })

  it('control: the policy-write denylist still refuses its URL, with its own message', async () => {
    const base = 'https://public-api.zetrix.com/api'
    const b = build([ok], { policyWriteUrl: base })
    await expect(b.payer({ url: `${base}/pay/policy/adopt-template`, method: 'POST' })).rejects.toThrow(/use write_policy/)
    expect(b.fetchFn).not.toHaveBeenCalled()
  })
})
