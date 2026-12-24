import { describe, it, expect } from 'vitest'
import { loadConfig } from '../config'
import { assertWithinPaymentCap, PaymentCapError } from '../payment-guard'

const JMYR = 'ZTX3WeinXtt28YMyr4vUZ14ddTgEMGeuc1e6b'
const JMYR_MAINNET = 'ZTX3NCkXBqbyJWjZZxciQez945Lu6tGAcjNJr'
const base = { HSM_PASSWORD: 'x', WALLET_BE_URL: 'https://be.test', ZETRIX_NODE_HOST: 'n.test' }
const fee = { asset: JMYR, maxAmountRequired: '1000000' } // the live 1 JMYR quote
const NETWORKS = ['zetrix:testnet', 'zetrix:mainnet'] as const
const jmyrOn = (net: string) => (net === 'zetrix:mainnet' ? JMYR_MAINNET : JMYR)

// an unconfigured wallet pays nothing. The owner opts in to paid calls by raising MAX_PAYMENT_AMOUNT.
describe('the out-of-the-box spending cap, end to end', () => {
  it('is {"*":"0"} for both the general and the credential cap, on both networks, and is not explicit', () => {
    for (const net of NETWORKS) {
      const cfg = loadConfig({ ...base, ZETRIX_NETWORK: net } as never)
      expect(cfg.maxPaymentAmount).toEqual({ '*': '0' })
      expect(cfg.credentialIssuanceCaps).toEqual({ '*': '0' })
      expect(cfg.paymentCapsExplicit).toBe(false)
    }
  })

  it('a blank MAX_PAYMENT_AMOUNT is the same as a missing one', () => {
    for (const blank of ['', '   ']) {
      const cfg = loadConfig({ ...base, MAX_PAYMENT_AMOUNT: blank } as never)
      expect(cfg.maxPaymentAmount).toEqual({ '*': '0' })
      expect(cfg.paymentCapsExplicit).toBe(false)
    }
  })

  it('a 0-amount payment requirement passes the 0 cap, in any asset, on both caps', () => {
    for (const net of NETWORKS) {
      const cfg = loadConfig({ ...base, ZETRIX_NETWORK: net } as never)
      for (const asset of [jmyrOn(net), 'ZTX', 'ZTXsomeOtherToken']) {
        expect(() => assertWithinPaymentCap({ asset, maxAmountRequired: '0' }, cfg.maxPaymentAmount)).not.toThrow()
        expect(() => assertWithinPaymentCap({ asset, maxAmountRequired: '0' }, cfg.credentialIssuanceCaps)).not.toThrow()
      }
      // An absent amount is read as 0 by the guard.
      expect(() => assertWithinPaymentCap({ asset: jmyrOn(net) }, cfg.credentialIssuanceCaps)).not.toThrow()
    }
  })

  it('refuses any amount above 0, the 1 JMYR credential fee included, on both caps and both networks', () => {
    for (const net of NETWORKS) {
      const cfg = loadConfig({ ...base, ZETRIX_NETWORK: net } as never)
      for (const caps of [cfg.maxPaymentAmount, cfg.credentialIssuanceCaps]) {
        expect(() => assertWithinPaymentCap({ asset: jmyrOn(net), maxAmountRequired: '1' }, caps)).toThrow(PaymentCapError)
        expect(() => assertWithinPaymentCap({ asset: jmyrOn(net), maxAmountRequired: '1000000' }, caps)).toThrow(PaymentCapError)
        expect(() => assertWithinPaymentCap({ asset: 'ZTX', maxAmountRequired: '1' }, caps)).toThrow(PaymentCapError)
      }
    }
  })

  it('the refusal tells the owner how to raise the limit, keyed by the asset and amount asked for', () => {
    const cfg = loadConfig({ ...base } as never)
    let message = ''
    try {
      assertWithinPaymentCap(fee, cfg.credentialIssuanceCaps)
    } catch (err) {
      message = (err as Error).message
    }
    expect(message).toMatch(/^payment blocked: this call needs 1000000 of asset/)
    expect(message).toContain('MAX_PAYMENT_AMOUNT')
    expect(message).toContain(`{"${JMYR}":"1000000","*":"0"}`)
  })

  it('an owner who already configured a cap keeps it exactly, on both caps', () => {
    for (const net of NETWORKS) {
      const cfg = loadConfig({ ...base, ZETRIX_NETWORK: net, MAX_PAYMENT_AMOUNT: '{"*":"1000000000"}' } as never)
      expect(cfg.maxPaymentAmount).toEqual({ '*': '1000000000' })
      expect(cfg.credentialIssuanceCaps).toEqual({ '*': '1000000000' })
      expect(cfg.paymentCapsExplicit).toBe(true)
      expect(() => assertWithinPaymentCap({ asset: jmyrOn(net), maxAmountRequired: '1000000' }, cfg.credentialIssuanceCaps)).not.toThrow()
    }
  })

  it('the ticker form still works, and resolves to the network contract', () => {
    for (const net of NETWORKS) {
      const cfg = loadConfig({ ...base, ZETRIX_NETWORK: net, MAX_PAYMENT_AMOUNT: '{"JMYR":"1000000","*":"0"}' } as never)
      expect(cfg.maxPaymentAmount).toEqual({ [jmyrOn(net)]: '1000000', '*': '0' })
      expect(() => assertWithinPaymentCap({ asset: jmyrOn(net), maxAmountRequired: '1000000' }, cfg.maxPaymentAmount)).not.toThrow()
      expect(() => assertWithinPaymentCap({ asset: jmyrOn(net), maxAmountRequired: '1000001' }, cfg.maxPaymentAmount)).toThrow()
    }
  })

  // Same value as the default, but set by the owner: an explicit cap is never stood aside by a spending policy.
  it('an explicit {"*":"0"} is still the owner\'s own limit', () => {
    const cfg = loadConfig({ ...base, MAX_PAYMENT_AMOUNT: '{"*":"0"}' } as never)
    expect(cfg.maxPaymentAmount).toEqual({ '*': '0' })
    expect(cfg.paymentCapsExplicit).toBe(true)
  })
})
