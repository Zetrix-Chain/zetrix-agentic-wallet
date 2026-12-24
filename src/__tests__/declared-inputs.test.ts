import { describe, it, expect, vi } from 'vitest'
import { buildToolList } from '../index'
import { createTools } from '../mcp-tools'
import { refuseUndeclaredInputs, undeclaredInputRefusal, undeclaredInputs, UndeclaredInputError } from '../declared-inputs'

/**
 * A tool refuses an input it does not declare, before it runs: before any network call, signature or payment.
 * Found live: pay_and_fetch called with dryRun (it has none) paid at once, and remove_policy called with gasPayer
 * (it has none) let the agent believe it had chosen to pay gas.
 */
const PAID: Record<string, Record<string, unknown>> = {
  pay_and_fetch: { url: 'https://api.test/paid' },
  transfer_token: { token: 'ZTX', to: 'ZTX3to', amountHuman: '1' },
  subscribe_and_issue: { templateId: 'did:zid:tpl', attributes: {} },
  write_policy: { policyKey: 'k', attributes: [], templateId: 'did:zid:tpl' },
  update_policy: { policyKey: 'k', attributes: [], expectedUpdatedAtBlock: '1' },
  remove_policy: { policyKey: 'k' },
  request_agent_cert_verification: { agentName: 'Agent' },
}

/** Every seam that could fetch, sign or pay, and the real tools behind spies, wrapped as main() wraps them. */
function makeServerTools() {
  const payer = vi.fn().mockResolvedValue({ status: 200, body: 'ok', paymentMade: false, amountPaid: '', amountPaidHuman: '', asset: '' })
  const mbi = { applyChallenge: vi.fn(), applySettle: vi.fn() }
  const sign = vi.fn()
  const pay = vi.fn()
  const chainQuery = vi.fn()
  const deps = {
    config: { holderDid: 'did:zid:h', zetrixAddress: 'ZTX3H', network: 'zetrix:testnet' },
    makeWallet: vi.fn() as never,
    payer,
    subscribeDeps: { mbi: mbi as never, sign, pay, holderDid: 'did:zid:h' },
    chainQuery,
  }
  const real = createTools(deps as never) as unknown as Record<string, (a: unknown) => unknown>
  const inner: Record<string, ReturnType<typeof vi.fn>> = {}
  for (const [name, fn] of Object.entries(real)) inner[name] = vi.fn((a: unknown) => fn(a))
  const tools = refuseUndeclaredInputs(inner as Record<string, (a: unknown) => unknown>, buildToolList())
  const seams = [payer, mbi.applyChallenge, mbi.applySettle, sign, pay, chainQuery]
  return { tools, inner, seams, payer }
}

describe('declared schemas', () => {
  it('every tool closes its input schema', () => {
    for (const t of buildToolList()) expect(t.inputSchema.additionalProperties, t.name).toBe(false)
  })

  it('every tool the server dispatches has a definition, so none escapes the check', () => {
    const { inner } = makeServerTools()
    const defined = new Set(buildToolList().map((t) => t.name))
    for (const name of Object.keys(inner)) expect(defined.has(name), name).toBe(true)
  })
})

describe('paid tools refuse an undeclared input, and nothing is paid', () => {
  it.each(Object.keys(PAID))('%s', async (name) => {
    const { tools, inner, seams } = makeServerTools()
    const call = async () => tools[name]({ ...PAID[name], notAnInput: true })
    await expect(call()).rejects.toThrow(UndeclaredInputError)
    await expect(call()).rejects.toThrow(new RegExp(`^${name} does not accept the input "notAnInput".*nothing was sent, signed or paid`))
    expect(inner[name]).not.toHaveBeenCalled()
    for (const fn of seams) expect(fn).not.toHaveBeenCalled()
  })

  it.each(Object.keys(PAID))('%s still runs with only declared inputs', async (name) => {
    const { tools, inner } = makeServerTools()
    try {
      await tools[name](PAID[name])
    } catch (err) {
      // The fake deps may make the tool itself fail further on; only the guard's refusal is wrong here.
      expect(err).not.toBeInstanceOf(UndeclaredInputError)
    }
    expect(inner[name]).toHaveBeenCalledWith(PAID[name])
  })
})

describe('the calls that found it', () => {
  it('pay_and_fetch with dryRun: refused, says it always pays, and pays nothing', async () => {
    const { tools, payer } = makeServerTools()
    const err = await Promise.resolve(tools.pay_and_fetch({ url: 'https://api.test/paid', dryRun: true })).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(UndeclaredInputError)
    expect((err as UndeclaredInputError).fields).toEqual(['dryRun'])
    expect((err as Error).message).toMatch(/no dry run and no free quote/)
    expect((err as Error).message).toContain('Its inputs are: url, service, method, headers, body.')
    expect(payer).not.toHaveBeenCalled()
  })

  it('pay_and_fetch with only url pays through the payer as before', async () => {
    const { tools, payer } = makeServerTools()
    await tools.pay_and_fetch({ url: 'https://api.test/paid' })
    expect(payer).toHaveBeenCalledTimes(1)
  })

  it('remove_policy with gasPayer: refused, says removal is sponsored', async () => {
    const { tools, inner } = makeServerTools()
    const err = await Promise.resolve(tools.remove_policy({ policyKey: 'k', gasPayer: 'self', confirm: true })).catch((e: unknown) => e)
    expect((err as Error).message).toMatch(/free and always sponsored, so there is no gas payer to choose/)
    expect(inner.remove_policy).not.toHaveBeenCalled()
  })
})

describe('undeclaredInputRefusal', () => {
  const tool = { name: 'demo', inputSchema: { properties: { a: {}, b: {} } } }

  it('passes declared inputs, an empty call, and a non-object', () => {
    expect(undeclaredInputRefusal(tool, { a: 1, b: null })).toBeUndefined()
    expect(undeclaredInputRefusal(tool, {})).toBeUndefined()
    expect(undeclaredInputs(tool, undefined)).toEqual([])
  })

  it('names every unknown field, even one sent as null', () => {
    const msg = undeclaredInputRefusal(tool, { a: 1, x: null, y: 2 })
    expect(msg).toMatch(/^demo does not accept the inputs "x", "y"/)
    expect(msg).toContain('Its inputs are: a, b.')
  })

  it('a tool with no inputs says so', () => {
    expect(undeclaredInputRefusal({ name: 'none', inputSchema: { properties: {} } }, { x: 1 })).toContain('It takes no inputs.')
  })

  it('does not treat inherited names as declared', () => {
    expect(undeclaredInputs(tool, { toString: 'x', constructor: 1 })).toEqual(['toString', 'constructor'])
  })
})
