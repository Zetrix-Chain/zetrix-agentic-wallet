import { describe, it, expect, vi } from 'vitest'
import { createPayer, humanAmountPaid } from '../orchestrator/pay'
import { resolveAssetInfo, type ContractQuery } from '../clients/token-info-client'
import { publicLookup } from './helpers/public-lookup'

/**
 * After a payment, pay_and_fetch says what was paid in whole tokens with the symbol, as wallet_status's `display`
 * does. It used to return an empty `amountPaidHuman`, leaving the agent only the raw base units it must not quote.
 */
const JMYR_ADDRESS = 'ZTX3jmyrContract'

/** A chain that answers contractInfo for JMYR with the given decimals field, or fails the read. */
function chain(decimals: unknown | 'fail'): ContractQuery {
  return vi.fn(async () => {
    if (decimals === 'fail') throw new Error('node unreachable')
    return { errorCode: 0, result: { query_rets: [{ result: { value: JSON.stringify({ contractInfo: { symbol: 'JMYR', decimals } }) } }] } }
  }) as unknown as ContractQuery
}

/** pay_and_fetch against a URL that asks for `amount` of `asset`, then serves the resource once paid. */
async function payFor(asset: string, amount: string, query: ContractQuery) {
  const fetchFn = vi
    .fn()
    .mockResolvedValueOnce({ status: 402, json: async () => ({ accepts: [{ scheme: 'exact', asset, payTo: 'ZTX3pay', maxAmountRequired: amount }] }) })
    .mockResolvedValueOnce({ status: 200, text: async () => 'data' })
  // Wired as index.ts wires it.
  const payer = createPayer({ pay: async () => 'HDR', resolveAsset: (a) => resolveAssetInfo(a, query), fetchFn: fetchFn as never, lookup: publicLookup })
  return payer({ url: 'https://api.test/block-height' })
}

describe('pay_and_fetch amountPaidHuman', () => {
  it('a ZTP20 payment: whole tokens and the symbol, from the on-chain decimals', async () => {
    const out = await payFor(JMYR_ADDRESS, '100', chain(6))
    expect(out).toMatchObject({ paymentMade: true, amountPaid: '100', amountPaidHuman: '0.0001 JMYR', asset: 'JMYR' })
  })

  it('a ZTP20 payment of a whole amount drops the fraction', async () => {
    const out = await payFor(JMYR_ADDRESS, '2000000', chain('6'))
    expect(out.amountPaidHuman).toBe('2 JMYR')
  })

  it('a native ZTX payment uses ZTX decimals without a chain read', async () => {
    const query = chain('fail')
    const out = await payFor('ZTX', '1500000', query)
    expect(out).toMatchObject({ paymentMade: true, amountPaid: '1500000', amountPaidHuman: '1.5 ZTX', asset: 'ZTX' })
    expect(query).not.toHaveBeenCalled()
  })

  it('unreadable decimals: the raw amount, labelled as base units, never empty', async () => {
    const out = await payFor(JMYR_ADDRESS, '100', chain(null))
    expect(out).toMatchObject({ paymentMade: true, amountPaid: '100', amountPaidHuman: '100 base units of JMYR', asset: 'JMYR' })
  })

  it('a failed token read: base units of the raw asset, never empty', async () => {
    const out = await payFor(JMYR_ADDRESS, '100', chain('fail'))
    expect(out).toMatchObject({ paymentMade: true, amountPaidHuman: `100 base units of ${JMYR_ADDRESS}`, asset: JMYR_ADDRESS })
  })
})

describe('humanAmountPaid', () => {
  it('labels an unknown asset rather than leaving the unit blank', () => {
    expect(humanAmountPaid('5', { symbol: '', decimals: 0, decimalsReadable: false })).toBe('5 base units of (unknown asset)')
  })

  it('a genuine 0-decimal token is whole units', () => {
    expect(humanAmountPaid('5', { symbol: 'PTS', decimals: 0, decimalsReadable: true })).toBe('5 PTS')
  })
})
