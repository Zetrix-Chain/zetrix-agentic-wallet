/**
 * The public AI Birthcert names become Agent Cert names, and the old ones keep working as aliases
 * that are never advertised.
 */
import { describe, it, expect, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildToolList } from '../index'
import { LEGACY_TOOL_NAMES, resolveTool } from '../tool-aliases'
import { refuseUndeclaredInputs, UndeclaredInputError } from '../declared-inputs'
import { createDegradedServer } from '../degraded-server'
import { createToolServer } from '../tool-server'
import {
  credentialPreflight,
  isVerifiedAgentCertCredential,
  LEGACY_VERIFIED_AGENT_CERT,
  VERIFIED_AGENT_CERT,
} from '../orchestrator/preflight'
import { createHeldCredentialFinder } from '../held-credential'
import { createTools } from '../mcp-tools'
import { loadConfig } from '../config'
import type { CachedVc, VcCacheStore } from '../clients/vc-cache'

const NEW_NAMES = ['request_agent_cert_verification', 'check_agent_cert_verification']
const OLD_NAMES = ['request_ai_birthcert_verification', 'check_ai_birthcert_verification']

describe('MCP tool names', () => {
  it('ListTools advertises only the Agent Cert names', () => {
    const names = buildToolList().map((t) => t.name)
    for (const n of NEW_NAMES) expect(names).toContain(n)
    for (const n of OLD_NAMES) expect(names).not.toContain(n)
  })

  it('maps each old name to its new name, and every target is a listed tool', () => {
    expect(LEGACY_TOOL_NAMES).toEqual({
      request_ai_birthcert_verification: 'request_agent_cert_verification',
      check_ai_birthcert_verification: 'check_agent_cert_verification',
    })
    const names = buildToolList().map((t) => t.name)
    for (const target of Object.values(LEGACY_TOOL_NAMES)) expect(names).toContain(target)
  })

  it('dispatches an old name to the same handler as its new name', () => {
    const request = vi.fn()
    const check = vi.fn()
    const tools = { request_agent_cert_verification: request, check_agent_cert_verification: check }
    expect(resolveTool(tools, 'request_ai_birthcert_verification')).toBe(request)
    expect(resolveTool(tools, 'check_ai_birthcert_verification')).toBe(check)
    expect(resolveTool(tools, 'request_agent_cert_verification')).toBe(request)
    expect(resolveTool(tools, 'no_such_tool')).toBeUndefined()
    // Not inherited object keys either.
    expect(resolveTool(tools, 'toString')).toBeUndefined()
  })

  it('still refuses an undeclared input when the call uses an old name', async () => {
    const handler = vi.fn(async (_args: unknown) => ({ ok: true }))
    const tools = refuseUndeclaredInputs({ check_agent_cert_verification: handler }, buildToolList())
    const fn = resolveTool(tools, 'check_ai_birthcert_verification')
    expect(fn).toBeDefined()
    await expect(fn!({ bogusField: 1 })).rejects.toBeInstanceOf(UndeclaredInputError)
    expect(handler).not.toHaveBeenCalled()
  })

  it('the running server takes a call by an old name to the renamed tool, with the same input guard', async () => {
    const request = vi.fn(async (_args: unknown) => ({ ran: 'request' }))
    const check = vi.fn(async (_args: unknown) => ({ ran: 'check' }))
    const tools = refuseUndeclaredInputs({ request_agent_cert_verification: request, check_agent_cert_verification: check }, buildToolList())
    const server = createToolServer({ tools, toolList: buildToolList, version: '1' })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '1' }, { capabilities: {} })
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
    const ran = async (name: string, args: Record<string, unknown> = {}) =>
      JSON.parse(((await client.callTool({ name, arguments: args })).content as Array<{ text: string }>)[0].text).ran
    expect(await ran('request_ai_birthcert_verification', { agentName: 'bot' })).toBe('request')
    expect(request).toHaveBeenCalledWith({ agentName: 'bot' })
    expect(await ran('check_ai_birthcert_verification')).toBe('check')
    expect(await ran('check_agent_cert_verification')).toBe('check')
    await expect(ran('check_ai_birthcert_verification', { bogusField: 1 })).rejects.toThrow(/bogusField/)
    await expect(ran('no_such_tool')).rejects.toThrow(/Unknown tool: no_such_tool/)
    expect(check).toHaveBeenCalledTimes(2)
    await client.close()
    await server.close()
  })

  it('the running server logs an old tool name once, with the new one, and says nothing for a current name', async () => {
    const warn = vi.fn()
    const handler = vi.fn(async () => ({ ok: true }))
    const server = createToolServer({ tools: { request_agent_cert_verification: handler, check_agent_cert_verification: handler }, toolList: buildToolList, version: '1', warn })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '1' }, { capabilities: {} })
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
    await client.callTool({ name: 'check_agent_cert_verification', arguments: {} })
    expect(warn).not.toHaveBeenCalled()
    const res = await client.callTool({ name: 'check_ai_birthcert_verification', arguments: {} })
    await client.callTool({ name: 'check_ai_birthcert_verification', arguments: {} })
    await client.callTool({ name: 'request_ai_birthcert_verification', arguments: {} })
    expect(warn.mock.calls.map(([m]) => m)).toEqual([
      'The tool name check_ai_birthcert_verification is deprecated and will be removed in a later release; use check_agent_cert_verification.',
      'The tool name request_ai_birthcert_verification is deprecated and will be removed in a later release; use request_agent_cert_verification.',
    ])
    // The log only: the answer the agent reads does not mention it.
    expect(JSON.stringify(res.content)).not.toMatch(/deprecated/)
    await client.close()
    await server.close()
  })

  it('the degraded server answers an old name the same way as a new one', async () => {
    const server = createDegradedServer({ reason: 'broken', version: '1', tools: buildToolList })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '1' }, { capabilities: {} })
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
    const bodies = []
    for (const name of ['request_agent_cert_verification', 'request_ai_birthcert_verification']) {
      const res = await client.callTool({ name, arguments: {} })
      expect(res.isError).toBe(true)
      bodies.push(JSON.parse((res.content as Array<{ text: string }>)[0].text))
    }
    expect(bodies[1]).toEqual(bodies[0])
    expect(bodies[1].error).toBe('wallet_failed_to_start')
    await client.close()
    await server.close()
  })
})

describe('the Verified Agent Cert credential value', () => {
  it('is "verified_agent_cert", with "verified_ai_birthcert" still accepted', () => {
    expect(VERIFIED_AGENT_CERT).toBe('verified_agent_cert')
    expect(LEGACY_VERIFIED_AGENT_CERT).toBe('verified_ai_birthcert')
    expect(isVerifiedAgentCertCredential('verified_agent_cert')).toBe(true)
    expect(isVerifiedAgentCertCredential('verified_ai_birthcert')).toBe(true)
    expect(isVerifiedAgentCertCredential('AI Birthcert')).toBe(false)
    expect(isVerifiedAgentCertCredential(undefined)).toBe(false)
  })

  it('credentialPreflight prices the legacy value as the Verified one', async () => {
    const quoteVerified = vi.fn().mockResolvedValue({ quote: { asset: 'ZTX', maxAmountRequired: '1', payTo: 'ZTX3Payee', gasModel: 'sponsored' } })
    const quoteTemplate = vi.fn()
    await credentialPreflight(
      { quoteVerified, quoteTemplate, queryTokenBalance: vi.fn(async () => ({ token: 'ZTX', balance: '10', decimals: 6 })), caps: { '*': '100' } } as never,
      { credential: LEGACY_VERIFIED_AGENT_CERT },
    )
    expect(quoteVerified).toHaveBeenCalled()
    expect(quoteTemplate).not.toHaveBeenCalled()
  })

  it('the held-credential finder looks the legacy value up under the Verified template', async () => {
    const entry: CachedVc = {
      templateId: 'did:zid:verified',
      vc: { id: 'did:zid:vc' },
      vcId: 'did:zid:vc',
      issuedAt: '2026-09-28T00:00:00Z',
      validUntil: '2027-09-28T00:00:00Z',
    }
    const cache: VcCacheStore = { get: async (id) => (id === entry.templateId ? entry : null), set: async () => undefined, remove: async () => undefined, list: async () => [entry] }
    const find = createHeldCredentialFinder({ cache, network: 'zetrix:testnet', verifiedTemplateId: 'did:zid:verified', now: () => new Date('2026-12-15T00:00:00Z') })
    expect((await find(LEGACY_VERIFIED_AGENT_CERT))?.vcId).toBe('did:zid:vc')
    expect((await find(VERIFIED_AGENT_CERT))?.vcId).toBe('did:zid:vc')
  })

  it('credential_preflight (the MCP tool) treats both exact values as Verified', async () => {
    for (const credential of [VERIFIED_AGENT_CERT, LEGACY_VERIFIED_AGENT_CERT]) {
      const tools = createTools({ verifyAgentCert: undefined } as never)
      const out = (await tools.credential_preflight({ credential })) as { credential: string; ready: boolean }
      // Without the Verified flow wired, the Verified one is refused as not configured, never priced as a template.
      expect(out.credential).toBe(VERIFIED_AGENT_CERT)
      expect(out.ready).toBe(false)
    }
  })
})

describe('AGENT_CERT_VERIFIED_TEMPLATE_ID', () => {
  const base = { ZETRIX_NETWORK: 'zetrix:testnet', HSM_PASSWORD: 'pw123456' } as NodeJS.ProcessEnv
  const derived = loadConfig(base).agentCertVerifiedTemplateId

  it('reads the new name', () => {
    expect(loadConfig({ ...base, AGENT_CERT_VERIFIED_TEMPLATE_ID: 'did:zid:new' }).agentCertVerifiedTemplateId).toBe('did:zid:new')
  })

  it('still reads the legacy AI_BIRTHCERT_VERIFIED_TEMPLATE_ID', () => {
    expect(loadConfig({ ...base, AI_BIRTHCERT_VERIFIED_TEMPLATE_ID: 'did:zid:old' }).agentCertVerifiedTemplateId).toBe('did:zid:old')
  })

  it('prefers the new name when both are set', () => {
    expect(
      loadConfig({ ...base, AGENT_CERT_VERIFIED_TEMPLATE_ID: 'did:zid:new', AI_BIRTHCERT_VERIFIED_TEMPLATE_ID: 'did:zid:old' }).agentCertVerifiedTemplateId,
    ).toBe('did:zid:new')
  })

  describe('the deprecation warning on stderr', () => {
    const logged = (env: Record<string, string>) => {
      const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
      try {
        loadConfig({ ...base, ...env })
        return write.mock.calls.map(([m]) => String(m)).filter((m) => m.includes('AI_BIRTHCERT_VERIFIED_TEMPLATE_ID'))
      } finally {
        write.mockRestore()
      }
    }

    it('names the new setting when the old one is used', () => {
      expect(logged({ AI_BIRTHCERT_VERIFIED_TEMPLATE_ID: 'did:zid:old' })).toEqual([
        'agentic-wallet-mcp: AI_BIRTHCERT_VERIFIED_TEMPLATE_ID is deprecated and will be removed in a later release; use AGENT_CERT_VERIFIED_TEMPLATE_ID.\n',
      ])
    })

    it('says the old one is ignored when both are set', () => {
      const lines = logged({ AGENT_CERT_VERIFIED_TEMPLATE_ID: 'did:zid:new', AI_BIRTHCERT_VERIFIED_TEMPLATE_ID: 'did:zid:old' })
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatch(/is ignored because AGENT_CERT_VERIFIED_TEMPLATE_ID is set/)
    })

    it('says nothing when the old one is unset or blank', () => {
      expect(logged({})).toEqual([])
      expect(logged({ AI_BIRTHCERT_VERIFIED_TEMPLATE_ID: ' ' })).toEqual([])
      expect(logged({ AGENT_CERT_VERIFIED_TEMPLATE_ID: 'did:zid:new' })).toEqual([])
    })
  })

  it('treats a blank value as unset', () => {
    expect(loadConfig({ ...base, AGENT_CERT_VERIFIED_TEMPLATE_ID: '  ', AI_BIRTHCERT_VERIFIED_TEMPLATE_ID: 'did:zid:old' }).agentCertVerifiedTemplateId).toBe(
      'did:zid:old',
    )
    expect(loadConfig({ ...base, AGENT_CERT_VERIFIED_TEMPLATE_ID: '  ', AI_BIRTHCERT_VERIFIED_TEMPLATE_ID: ' ' }).agentCertVerifiedTemplateId).toBe(derived)
  })
})
