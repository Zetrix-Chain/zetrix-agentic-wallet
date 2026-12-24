import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../config'
import { assertWithinPaymentCap, PaymentCapError, type PaymentRequirement } from '../payment-guard'
import { subscribeAndIssue } from '../orchestrator/subscribe'
import { issuePolicyVc, type PolicyVcDeps } from '../orchestrator/policy-vc'
import { renderCapBlocker } from '../orchestrator/preflight'
import { createFsPolicyVcStore } from '../clients/policy-vc-store'
import type { CardPolicy, HeldPolicyVc, PolicyVcSubject } from '../card-policy'
import { QuoteBook } from '../price-confirmation'
import { confirmedInput, subscribeBindingFor } from './helpers/confirmed-quote'

// with the default cap at {"*":"0"}, free issuance must still work end to end.
const base = { HSM_PASSWORD: 'x', WALLET_BE_URL: 'https://be.test', ZETRIX_NODE_HOST: 'n.test' }
const JMYR = 'ZTX3WeinXtt28YMyr4vUZ14ddTgEMGeuc1e6b'
const holderDid = 'did:zid:holder-self-1'
const opts = { templateId: 'did:zid:t-free', attributes: { agentName: 'Jak Sparrow' } }

/** A payer that enforces the wallet's real default credential cap, as index.ts's makePay does. */
function cappedPay() {
  const caps = loadConfig({ ...base } as never).credentialIssuanceCaps
  return vi.fn(async (accept: PaymentRequirement) => {
    assertWithinPaymentCap(accept, caps)
    return 'X-PAYMENT-B64'
  })
}

async function subscribe(deps: Record<string, unknown>, o: Record<string, unknown>) {
  const book = new QuoteBook()
  return subscribeAndIssue({ ...deps, quoteBook: book } as never, confirmedInput(o, subscribeBindingFor(o), book) as never)
}

describe('zero-fee MBI template issuance under the default 0 cap', () => {
  it('a free template that MBI issues synchronously is issued, and nothing is paid', async () => {
    const pay = cappedPay()
    const mbi = {
      quote: vi.fn().mockResolvedValue({ accepts: [{ asset: JMYR, maxAmountRequired: '1000000', payTo: 'ZTXissuer' }], paymentRequired: false }),
      applyChallenge: vi.fn().mockResolvedValue({ x402Version: 1, accepts: [], issued: { vcId: 'did:zid:vc', verifiableCredential: { id: 'vc' } } }),
      applySettle: vi.fn(),
    }
    const sign = vi.fn().mockResolvedValue({ signBlob: 'sig', publicKey: 'pk' })

    const out = (await subscribe({ mbi, sign, pay, holderDid }, opts)) as unknown as Record<string, unknown>

    expect(out).toMatchObject({ issued: true, vcId: 'did:zid:vc', paidAsset: 'none', amountPaid: '0' })
    expect(pay).not.toHaveBeenCalled()
  })

  it('a zero-fee x402 challenge (maxAmountRequired "0") passes the 0 cap and the credential is issued', async () => {
    const pay = cappedPay()
    const zeroAccept = { payTo: 'ZTXissuer', asset: JMYR, maxAmountRequired: '0', extra: { paymentId: 'pid-0' } }
    const mbi = {
      applyChallenge: vi.fn().mockResolvedValue({ x402Version: 2, accepts: [zeroAccept], paymentId: 'pid-0' }),
      applySettle: vi.fn().mockResolvedValue({ vcId: 'did:zid:vc0', verifiableCredential: { id: 'vc0' } }),
    }
    const sign = vi.fn().mockResolvedValue({ signBlob: 'sig', publicKey: 'pk' })

    const out = (await subscribe(
      { mbi, sign, pay, holderDid },
      { ...opts, confirm: { asset: JMYR, maxAmountRequired: '0', payTo: 'ZTXissuer', gasModel: 'self' } },
    )) as unknown as Record<string, unknown>

    expect(pay).toHaveBeenCalledWith(zeroAccept)
    expect(out).toMatchObject({ issued: true, vcId: 'did:zid:vc0' })
  })

  it('a paid template is refused by the 0 cap with a message telling the owner how to raise it', async () => {
    const pay = cappedPay()
    const paidAccept = { payTo: 'ZTXissuer', asset: JMYR, maxAmountRequired: '1000000', extra: { paymentId: 'pid-1' } }
    const mbi = {
      applyChallenge: vi.fn().mockResolvedValue({ x402Version: 2, accepts: [paidAccept], paymentId: 'pid-1' }),
      applySettle: vi.fn(),
    }
    const sign = vi.fn().mockResolvedValue({ signBlob: 'sig', publicKey: 'pk' })

    const run = subscribe(
      { mbi, sign, pay, holderDid },
      { ...opts, confirm: { asset: JMYR, maxAmountRequired: '1000000', payTo: 'ZTXissuer', gasModel: 'self' } },
    )

    await expect(run).rejects.toThrow(PaymentCapError)
    await expect(run).rejects.toThrow(/MAX_PAYMENT_AMOUNT/)
    expect(mbi.applySettle).not.toHaveBeenCalled()
  })
})

describe('credential_preflight cap blocker under the default 0 cap', () => {
  it('names MAX_PAYMENT_AMOUNT and the asset to raise it for, in human units only', () => {
    const blocker = renderCapBlocker(
      { asset: JMYR, capRaw: '0', matchedKey: '*', wouldPass: false },
      '1000000',
      { token: 'JMYR', balance: '0', decimals: 6 } as never,
    )
    expect(blocker).toContain('MAX_PAYMENT_AMOUNT')
    expect(blocker).toContain(`raising MAX_PAYMENT_AMOUNT for "${JMYR}"`)
    expect(blocker).not.toMatch(/\b1000000\b/)
  })
})

describe('PolicyVC apply under the default 0 cap', () => {
  const TEMPLATE = 'did:zid:policy-template'
  const SERVICE = 'did:zid:service-a'
  const NOW = new Date('2026-12-14T10:00:00.000Z')
  const VALID_UNTIL = '2027-06-01T00:00:00.000Z'
  const builtFrom: CardPolicy = { templateDid: TEMPLATE, serviceVersion: '1.0.0', tools: [] }
  const terms: HeldPolicyVc = { templateId: TEMPLATE, serviceDid: SERVICE, serviceVersion: '1.0.0', ownerDid: 'did:zid:owner', tools: [] }
  const subject = {
    templateId: TEMPLATE, serviceDid: SERVICE, serviceVersion: '1.0.0', ownerDid: 'did:zid:owner',
    tier0: '[]', tier1: '[]', tier2: '[]', tier3: '[]', tier4: '[]',
  } as PolicyVcSubject
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'zero-cap-policy-vc-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  // A PolicyVC is zero-fee through MBI and the apply path has no payer at all, so the cap is never consulted.
  it('is issued with nothing to pay, whatever the cap', async () => {
    expect(loadConfig({ ...base } as never).maxPaymentAmount).toEqual({ '*': '0' })
    const deps: PolicyVcDeps = {
      mbi: {
        quote: vi.fn(async () => ({ accepts: [], paymentRequired: false })),
        revoke: vi.fn(),
        revokeStatus: vi.fn(),
        applyChallenge: vi.fn(async () => ({ x402Version: 1, accepts: [], issued: { vcId: 'vc-new', verifiableCredential: { id: 'vc-new' } } })),
      } as unknown as PolicyVcDeps['mbi'],
      signBlob: vi.fn(async () => ({ signBlob: 'sig', publicKey: 'pk' })),
      signRequest: vi.fn(async () => ({ signBlob: 'rsig', publicKey: 'pk' })),
      store: createFsPolicyVcStore(join(root, 'policy-vc', 'holder'), () => NOW),
      now: () => NOW,
      sleep: async () => {},
    }

    const out = await issuePolicyVc(deps, { templateDid: TEMPLATE, serviceDid: SERVICE, subject, terms, validUntil: VALID_UNTIL, builtFrom })

    expect(out).toEqual({ status: 'issued', vcId: 'vc-new', validUntil: VALID_UNTIL })
    expect('pay' in deps).toBe(false)
  })
})
