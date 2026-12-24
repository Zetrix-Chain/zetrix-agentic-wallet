/**
 * The owner's personal data never reaches the AI model in a tool result. A credential that carries claims about the owner as a
 * person (name, ID number, date of birth and the like) goes out with only its non-personal claims; the rest stay in the wallet
 * and are shared only through prove_identity, after the owner says yes.
 */
import { describe, it, expect } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildToolList } from '../index'
import { createToolServer } from '../tool-server'
import { buildToolContent } from '../tool-result'
import { createTools } from '../mcp-tools'

/** Claim keys that name the owner as a person. Listed here on purpose, not imported, so the test does not move with the code. */
const PERSONAL_KEYS = ['ownerName', 'ownerId', 'ownerIdType', 'ownerPhoneNumber', 'dob', 'dateOfBirth', 'documentNumber', 'issuingCountry', 'countryOfOrigin']
const PERSONAL_VALUES = ['Siti Aminah', '900101-14-5678', 'National ID', '+60123456789', '1990-01-01', 'A12345678', 'Malaysia', 'MYS']

const HOLDER = 'did:zid:holder'
const ISSUER = 'did:zid:issuer'

const verifiedTestnet = {
  '@context': ['https://www.w3.org/2018/credentials/v1'],
  id: 'did:zid:vc-verified',
  type: ['VerifiableCredential'],
  issuer: ISSUER,
  validUntil: '2027-12-01T00:00:00Z',
  credentialSubject: {
    id: HOLDER,
    verifiedAgentCert: {
      id: 'alpha-bot:NATIONAL_ID',
      agentName: 'alpha-bot',
      ownerName: 'Siti Aminah',
      ownerId: '900101-14-5678',
      ownerIdType: 'National ID',
      ownerPhoneNumber: '+60123456789',
      dob: '1990-01-01',
      countryOfOrigin: 'Malaysia',
      ownerType: 'individual',
      ownerVerified: true,
      ownerConsent: true,
      ownerDid: 'did:zid:owner',
      evidenceMethod: 'nfc',
      evidenceProvider: 'mydigitalid',
      evidenceAssuranceLevel: 'high',
      evidenceDate: '2026-12-01',
    },
  },
  proof: { type: 'BbsBlsSignature2020', proofValue: 'sig' },
}

const verifiedMainnet = {
  id: 'did:zid:vc-mainnet',
  issuer: ISSUER,
  credentialSubject: {
    id: HOLDER,
    'verifiedAgentCert1.0.0': {
      agentName: 'alpha-bot',
      ownerName: 'Siti Aminah',
      dateOfBirth: '1990-01-01',
      ownerVerified: true,
      evidenceProvider: 'onfido',
      evidenceVerificationDate: '2026-12-01',
    },
  },
}

const identityVc = {
  id: 'did:zid:vc-identity',
  issuer: ISSUER,
  credentialSubject: {
    id: HOLDER,
    '(azw)NationalIdVc1.0.0': {
      id: 'alpha-bot:NATIONAL_ID',
      ownerName: 'Siti Aminah',
      ownerId: '900101-14-5678',
      ownerIdType: 'National ID',
      dob: '1990-01-01',
      documentNumber: 'A12345678',
      issuingCountry: 'MYS',
    },
  },
}

const basicCert = { id: 'did:zid:vc-basic', issuer: ISSUER, credentialSubject: { id: HOLDER, basicAgentCert: { agentName: 'alpha-bot', agentPurpose: 'help' } } }
const policyVc = { id: 'did:zid:vc-policy', issuer: ISSUER, credentialSubject: { id: HOLDER, policy: { templateId: 'did:zid:t', serviceDid: 'did:zid:s', ownerDid: 'did:zid:owner', tier1: '["a"]' } } }

/** One result per tool that can carry a credential, shaped as that tool returns it. */
const FIXTURES: Record<string, unknown> = {
  wallet_status: {
    holderDid: HOLDER,
    credentials: [verifiedTestnet, identityVc, basicCert, policyVc],
    credentialStatus: [{ id: 'did:zid:vc-verified', state: 'active' }],
  },
  check_agent_cert_verification: { status: 'issued', vcId: 'did:zid:vc-verified', vc: verifiedTestnet, validUntil: '2027-12-01T00:00:00Z' },
  subscribe_and_issue: { issued: false, alreadyHeld: true, fromCache: true, vcId: 'did:zid:vc-mainnet', vc: verifiedMainnet },
  credential_preflight: { held: { agentCert: { vc: verifiedTestnet }, identityVc: { vc: identityVc } } },
  // Owner claims lifted out of a credential, not inside one.
  prove_identity: { claims: { agentName: 'alpha-bot', ownerName: 'Siti Aminah', dob: '1990-01-01' } },
}

function keysOf(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out))
  else if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      out.push(k)
      keysOf(v, out)
    }
  }
  return out
}

async function callThroughServer(name: string): Promise<{ text: string; parsed: unknown }> {
  const tools = Object.fromEntries(Object.keys(FIXTURES).map((n) => [n, async () => FIXTURES[n]]))
  const server = createToolServer({ tools, toolList: buildToolList, version: '1' })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' }, { capabilities: {} })
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  const res = await client.callTool({ name, arguments: {} })
  await client.close()
  await server.close()
  const text = (res.content as Array<{ type: string; text?: string }>).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
  return { text, parsed: JSON.parse(text) }
}

describe('owner personal data stays out of tool results', () => {
  it.each(Object.keys(FIXTURES))('%s: no personal claim key or value reaches the model', async (name) => {
    const { text, parsed } = await callThroughServer(name)
    const keys = keysOf(parsed)
    for (const key of PERSONAL_KEYS) expect(keys, `${name} leaks the key ${key}`).not.toContain(key)
    for (const value of PERSONAL_VALUES) expect(text, `${name} leaks ${value}`).not.toContain(value)
  })

  it('the old tool name gets the same result', async () => {
    const { text } = await callThroughServer('check_ai_birthcert_verification')
    expect(text).toContain('alpha-bot')
    for (const value of PERSONAL_VALUES) expect(text).not.toContain(value)
  })

  it('keeps what the agent needs: ids, issuer, validity, agent name, the check and its provider', async () => {
    const { parsed } = await callThroughServer('check_agent_cert_verification')
    const out = parsed as { status: string; vcId: string; validUntil: string; vc: Record<string, unknown> & { credentialSubject: Record<string, Record<string, unknown>> } }
    expect(out).toMatchObject({ status: 'issued', vcId: 'did:zid:vc-verified', validUntil: '2027-12-01T00:00:00Z' })
    expect(out.vc).toMatchObject({ id: 'did:zid:vc-verified', issuer: ISSUER, validUntil: '2027-12-01T00:00:00Z', type: ['VerifiableCredential'] })
    expect(out.vc.credentialSubject.id).toBe(HOLDER)
    expect(out.vc.credentialSubject.verifiedAgentCert).toEqual({
      id: 'alpha-bot:NATIONAL_ID',
      agentName: 'alpha-bot',
      ownerType: 'individual',
      ownerVerified: true,
      ownerConsent: true,
      ownerDid: 'did:zid:owner',
      evidenceMethod: 'nfc',
      evidenceProvider: 'mydigitalid',
      evidenceAssuranceLevel: 'high',
      evidenceDate: '2026-12-01',
    })
    // Says how many claims were held back, so the agent can tell the user they exist.
    expect(out.vc.ownerDataWithheld).toBe(6)
  })

  it('leaves a credential with nothing personal in it as it is', async () => {
    const { parsed } = await callThroughServer('wallet_status')
    const creds = (parsed as { credentials: unknown[] }).credentials
    expect(creds[2]).toEqual(basicCert)
    expect(creds[3]).toEqual(policyVc)
    expect((creds[1] as { credentialSubject: Record<string, unknown> }).credentialSubject['(azw)NationalIdVc1.0.0']).toEqual({ id: 'alpha-bot:NATIONAL_ID' })
  })

  it('does not change the result the tool itself returns (the wallet still presents the signed credential)', async () => {
    await callThroughServer('wallet_status')
    expect(verifiedTestnet.credentialSubject.verifiedAgentCert.ownerName).toBe('Siti Aminah')
  })

  it('wallet_status from the real tool: a client-supplied Verified cert comes back without the owner data', async () => {
    const tools = createTools({ config: { holderDid: HOLDER, zetrixAddress: 'ZTX3H', network: 'zetrix:testnet' } } as never)
    const out = await tools.wallet_status({ heldCredentials: [verifiedTestnet, identityVc] })
    const [block] = await buildToolContent(out, async () => Buffer.from(''))
    const text = (block as { text: string }).text
    for (const key of PERSONAL_KEYS) expect(keysOf(JSON.parse(text))).not.toContain(key)
    for (const value of PERSONAL_VALUES) expect(text).not.toContain(value)
    expect(text).toContain('alpha-bot')
  })
})

describe('tool text does not ask the model to show the owner data', () => {
  const descriptions = JSON.stringify(buildToolList().map((t) => ({ name: t.name, description: (t as { description?: string }).description })))
  const byName = (name: string) => (buildToolList().find((t) => t.name === name) as { description: string }).description

  it('check_agent_cert_verification no longer asks for every claim, nor labels the owner claims', () => {
    const d = byName('check_agent_cert_verification')
    expect(d).not.toMatch(/EVERY claim/)
    for (const key of ['ownerName', 'ownerId', 'ownerPhoneNumber', 'dob', 'countryOfOrigin']) expect(d).not.toContain(`${key} ->`)
    expect(d).toContain('ownerDataWithheld')
  })

  it('subscribe_and_issue and wallet_status say the owner data is left out', () => {
    expect(byName('subscribe_and_issue')).not.toMatch(/show every claim under vc\.credentialSubject/)
    expect(byName('subscribe_and_issue')).toContain('ownerDataWithheld')
    expect(byName('wallet_status')).not.toMatch(/returned untouched/)
    expect(byName('wallet_status')).toContain('ownerDataWithheld')
  })

  it('no tool tells the model to show the owner name, ID number or date of birth', () => {
    expect(descriptions).not.toMatch(/ownerName -> |ownerId -> |dob -> /)
  })
})
