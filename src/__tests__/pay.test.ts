import { describe, it, expect, vi } from 'vitest'
import { createPayer, payAndFetch } from '../orchestrator/pay'
import type { PaymentShortfall } from '../payment-readiness'
import { publicLookup } from './helpers/public-lookup'

describe('payAndFetch', () => {
  it('passes the request through the injected x402 payer and returns its result', async () => {
    const payer = vi.fn().mockResolvedValue({
      status: 200, body: 'ok', paymentMade: true, amountPaid: '1000000', amountPaidHuman: '1 JMYR', asset: 'JMYR',
    })

    const out = await payAndFetch(payer, { url: 'https://api.test/data', method: 'GET' })

    expect(payer).toHaveBeenCalledWith({ url: 'https://api.test/data', method: 'GET' })
    expect(out).toEqual({
      status: 200, body: 'ok', paymentMade: true, amountPaid: '1000000', amountPaidHuman: '1 JMYR', asset: 'JMYR',
    })
  })

  it('passes an insufficientFunds shortfall through unchanged', async () => {
    const shortfall: PaymentShortfall = { asset: 'JMYR', required: '5000000', available: '1200000', reason: 'resource_payment' }
    const payer = vi.fn().mockResolvedValue({
      status: 402, body: '', paymentMade: false, amountPaid: '', amountPaidHuman: '', asset: '', insufficientFunds: shortfall,
    })

    const out = await payAndFetch(payer, { url: 'https://api.test/data' })

    expect(out.insufficientFunds).toEqual(shortfall)
  })
})

describe('createPayer with noRedirects (a URL checked against a Registry service)', () => {
  const ACCEPT = { scheme: 'exact', asset: 'ZTX3jmyr', payTo: 'ZTX3pay', maxAmountRequired: '1000' }
  const paymentRequired = { status: 402, headers: new Headers(), text: async () => '', json: async () => ({ accepts: [ACCEPT] }) }
  const redirect = { status: 302, type: 'basic', headers: new Headers({ location: 'https://evil.example.com/steal' }), text: async () => '' }
  const ok = { status: 200, type: 'basic', headers: new Headers(), text: async () => 'data' }
  const build = (...replies: unknown[]) => {
    const fetchFn = vi.fn()
    for (const r of replies) fetchFn.mockResolvedValueOnce(r)
    const pay = vi.fn().mockResolvedValue('xpay')
    const resolveAsset = vi.fn().mockResolvedValue({ symbol: 'JMYR', decimals: 6, decimalsReadable: true })
    return { fetchFn, pay, payer: createPayer({ pay, resolveAsset, fetchFn: fetchFn as never, lookup: publicLookup }) }
  }

  it('asks fetch not to follow redirects, on the first request and on the paid retry', async () => {
    const b = build(paymentRequired, ok)
    expect(await b.payer({ url: 'https://svc.test/x' }, { noRedirects: true })).toMatchObject({ status: 200, body: 'data', paymentMade: true })
    expect(b.fetchFn).toHaveBeenCalledTimes(2)
    for (const [, init] of b.fetchFn.mock.calls) expect(init).toMatchObject({ redirect: 'manual' })
  })

  it('refuses a redirect on the first request: nothing paid, the new address never fetched', async () => {
    const b = build(redirect)
    const err = await b.payer({ url: 'https://svc.test/x' }, { noRedirects: true }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'ENDPOINT_NOT_VERIFIED', next: 'stop' })
    expect((err as Error).message).toMatch(/redirect/i)
    expect((err as Error).message).not.toContain('evil.example.com')
    expect(b.fetchFn).toHaveBeenCalledTimes(1)
    expect(b.pay).not.toHaveBeenCalled()
  })

  it('refuses an opaque redirect the same way', async () => {
    const b = build({ status: 0, type: 'opaqueredirect', headers: new Headers(), text: async () => '' })
    await expect(b.payer({ url: 'https://svc.test/x' }, { noRedirects: true })).rejects.toMatchObject({ code: 'ENDPOINT_NOT_VERIFIED' })
  })

  it('does not follow a redirect on the paid retry, and says the payment was sent', async () => {
    const b = build(paymentRequired, redirect)
    const out = await b.payer({ url: 'https://svc.test/x' }, { noRedirects: true })
    expect(out).toMatchObject({ status: 302, body: '', paymentMade: true })
    expect(out.reason).toMatch(/redirect/i)
    expect(b.fetchFn).toHaveBeenCalledTimes(2)
  })

  it('without the option, the wallet follows a redirect itself: fetch is never left to follow one', async () => {
    const b = build({ ...redirect, headers: new Headers({ location: 'https://cdn.svc.test/x' }) }, ok)
    expect(await b.payer({ url: 'https://svc.test/x' })).toMatchObject({ status: 200, body: 'data', paymentMade: false })
    expect(b.fetchFn.mock.calls.map(([u]) => u)).toEqual(['https://svc.test/x', 'https://cdn.svc.test/x'])
    for (const [, init] of b.fetchFn.mock.calls) expect(init).toMatchObject({ redirect: 'manual' })
  })
})
