import { describe, it, expect, vi } from 'vitest'
import { createTools } from '../mcp-tools'
import { missingNameInput } from '../required-input'

/**
 * A missing or non-string name input is refused by name, before anything is fetched, priced or paid. These used to
 * reach `.toLowerCase()` unchecked and crash with a raw TypeError the agent could not act on.
 */
const BAD: [string, unknown][] = [
  ['missing', undefined],
  ['empty', ''],
  ['whitespace-only', '   '],
  ['a number', 123],
  ['null', null],
  ['an array', ['verified_ai_birthcert']],
]

function makeDeps() {
  const queryTokenBalance = vi.fn()
  const resolveTemplateFields = vi.fn()
  const mbi = { applyChallenge: vi.fn(), applySettle: vi.fn() }
  const pay = vi.fn()
  const sign = vi.fn()
  const verifyAiBirthcert = { request: vi.fn() }
  const deps = {
    config: { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network: 'zetrix:testnet' },
    makeWallet: vi.fn() as never,
    payer: vi.fn(),
    subscribeDeps: { mbi: mbi as never, sign, pay, holderDid: 'did:zid:h', resolveTemplateFields },
    queryTokenBalance,
    verifyAiBirthcert,
  }
  // Every seam that would fetch, price, sign or pay: none of them may be touched.
  const untouched = [queryTokenBalance, resolveTemplateFields, mbi.applyChallenge, mbi.applySettle, pay, sign, verifyAiBirthcert.request]
  return { tools: createTools(deps as never), untouched }
}

describe('missingNameInput', () => {
  it('accepts a non-empty string', () => {
    expect(missingNameInput('credential', 'AI Birthcert', 'x')).toBeUndefined()
  })

  it.each(BAD)('refuses a %s value, naming the field and what it accepts', (_label, value) => {
    const msg = missingNameInput('credential', value, 'use "verified_ai_birthcert"')
    expect(msg).toMatch(/^credential is required and must be a non-empty string/)
    expect(msg).toContain('use "verified_ai_birthcert"')
  })

  it('says what it got', () => {
    expect(missingNameInput('f', undefined, 'a')).toContain('it was missing')
    expect(missingNameInput('f', ' ', 'a')).toContain('it was empty')
    expect(missingNameInput('f', 7, 'a')).toContain('got a number')
    expect(missingNameInput('f', null, 'a')).toContain('got null')
    expect(missingNameInput('f', [], 'a')).toContain('got an array')
  })
})

describe('credential_preflight refuses a bad credential input', () => {
  it.each(BAD)('%s: a clear blocker naming credential, nothing fetched or priced', async (_label, value) => {
    const { tools, untouched } = makeDeps()
    const out = await tools.credential_preflight({ credential: value } as never)
    expect(out.ready).toBe(false)
    expect(out.nextStep).toBe('resolve_blockers')
    expect(out.blockers).toHaveLength(1)
    expect(out.blockers[0]).toMatch(/^credential is required/)
    expect(out.blockers[0]).toContain('verified_ai_birthcert')
    expect(out.blockers[0]).toContain('did:zid:')
    for (const fn of untouched) expect(fn).not.toHaveBeenCalled()
  })

  it('the call that found it: credentialType instead of credential', async () => {
    const { tools } = makeDeps()
    const out = await tools.credential_preflight({ credentialType: 'verified' } as never)
    expect(out.blockers[0]).toContain('it was missing')
  })
})

describe('subscribe_and_issue refuses a bad templateId', () => {
  it.each(BAD)('%s: refused by name, nothing paid', async (_label, value) => {
    const { tools, untouched } = makeDeps()
    const out = (await tools.subscribe_and_issue({ templateId: value, attributes: {} } as never)) as unknown as Record<string, unknown>
    expect(out.issued).toBe(false)
    expect(out.reason).toMatch(/^templateId is required/)
    expect(out.reason).toContain('Nothing was paid.')
    for (const fn of untouched) expect(fn).not.toHaveBeenCalled()
  })
})

describe('get_template_schema refuses a bad templateId', () => {
  it.each(BAD)('%s: an error naming templateId, nothing read', async (_label, value) => {
    const { tools, untouched } = makeDeps()
    const out = (await tools.get_template_schema({ templateId: value } as never)) as Record<string, unknown>
    expect(out.error).toMatch(/^templateId is required/)
    for (const fn of untouched) expect(fn).not.toHaveBeenCalled()
  })
})
