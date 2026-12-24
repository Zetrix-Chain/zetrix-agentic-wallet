/**
 * prove_identity answering an x401 version 2 challenge, end to end: the real tool, the real x401 client and the real signer, with a
 * fake Registry, MBI, Wallet BE (a real Ed25519 key) and proof endpoint. The proof endpoint checks what the gateway checks.
 */
import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { challengeHash, holderDidOf, holderPublicKeyOf } from 'x401-zetrix-client'
import { IdentityPairStoreError, type IdentityPair } from '../clients/identity-pair-store'
import type { PresentedNonceStore } from '../clients/presented-nonce-store.js'
import { PolicyVcStoreError } from '../clients/policy-vc-store.js'
import { createTools } from '../mcp-tools.js'
import { createServiceProofClient } from '../service-proof-client.js'
import { WalletBeSigner } from '../signer.js'
import { describeToolError } from '../tool-error.js'
import { approvalMaterial } from '../orchestrator/pre-sign-checks.js'

type Json = Record<string, unknown>

const NOW = Date.parse('2026-12-17T08:00:00Z')
const ENTRY = '3f2b8c1e-5d4a-4e7b-9c3d-2a1b0c9d8e7f'
const ACTION = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const ENDPOINT = 'https://claims-agent.example.com/x401/proof'
const NONCE = 'n'.repeat(43)
const VERIFIED = 'did:zid:e5632efa730f2ab9e9939c4f45d5a9fa7f401c9e5782510bc6435e1224b9b526'
const BASIC = 'did:zid:4f6de1238e749adcabc3302aa671bf263e8f65bf66e4b67f248731d8244f89d2'
const NATIONAL_ID = 'did:zid:b4d3a9067956364a76520a3118a98044eea67912d745bf8185028bcb4446be94'
const POLICY = 'did:zid:742974c192eb7f27a369efbd600a692ae6aeef85b89713c6feb75d293b79bd96'
const OWNER = `did:zid:${'0f'.repeat(32)}`
const OTHER_SERVICE = `did:zid:${'ee'.repeat(32)}`

const published = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'registry-0.4.0.json'), 'utf8')) as { card: Json }
const SERVICE = ((published.card.zetrix as Json).didZid as Json).did as string

/** The published card, with a Tier 1 and a Tier 4 tool added. */
function card(change: (zetrix: Json) => void = () => {}): Json {
  const c = structuredClone(published.card)
  const z = c.zetrix as Json
  const settings = z.tierSettings as Json
  const tools = z.policy as Json
  settings.tier1 = { agentCert: 'either', idIssuers: ['mydigitalid', 'onfido'] }
  settings.tier4 = { agentCert: 'verified', idIssuers: ['mydigitalid', 'onfido'] }
  tools.tier1 = [{ tool: 'ReadClaim', endpoint: '/v1/claim', description: 'Read a claim' }]
  tools.tier4 = [{ tool: 'PayOut', endpoint: '/v1/payout', description: 'Pay out a claim' }]
  change(z)
  return c
}

const entry = (templateId: string, vc: Json, validUntil = '2099-01-01T00:00:00Z') => ({ templateId, vc, vcId: vc.id as string, issuedAt: '2026-12-01T00:00:00Z', validUntil })
const certClaims = { id: 'bot:NATIONAL_ID', agentName: 'bot', ownerVerified: 'true', evidenceProvider: 'mydigitalid', evidenceMethod: 'app', evidenceAssuranceLevel: 'HIGH', evidenceDate: '2026-12-01', ownerDid: OWNER, ownerType: 'Individual', ownerConsent: 'true' }
const without = (o: Json, ...keys: string[]): Json => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))

const raw = (key: KeyObject): Buffer => key.export({ format: 'der', type: 'spki' }).subarray(-32)

interface Options {
  certRoot?: string
  cert?: Json | null
  certValidUntil?: string
  basic?: boolean
  identity?: Json | null
  /** A second pair, for a passport, its cert from the same template. */
  passport?: Json
  identityUntil?: string
  pairsUnreadable?: boolean
  policyVc?: boolean | 'expired' | 'vc-expired' | 'unreadable' | 'incomplete'
  /** Changes the owner's choices in the PolicyVC, per tier attribute. */
  policyTools?: (tiers: Record<string, Json[]>) => void
  card?: Json
  registryDown?: boolean
  revoked?: string
  /** A credential id whose revocation status cannot be told. */
  unknown?: string
  /** Replaces the proof endpoint's answer. */
  reply?: (body: Json) => Response | Promise<Response>
  rawKey?: boolean
}

function setup(o: Options = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const holderPublicKey = holderPublicKeyOf(raw(publicKey))
  const holderDid = holderDidOf(holderPublicKey)
  const root = o.certRoot ?? 'verifiedAgentCert'
  const clock = { now: NOW }

  const held = new Map<string, ReturnType<typeof entry>>()
  if (o.cert !== null) held.set(VERIFIED, entry(VERIFIED, { id: 'vc-cert', credentialSubject: { id: holderDid, [root]: o.cert ?? certClaims } }, o.certValidUntil))
  if (o.basic) held.set(BASIC, entry(BASIC, { id: 'vc-basic', credentialSubject: { id: holderDid, '(azw)BasicAgentCert': { id: 'x', agentName: 'bot' } } }))
  // The identity pairs. The cache keeps the National ID cert too, as it would once issuance writes both.
  const pairOf = (idType: 'NATIONAL_ID' | 'PASSPORT', cert: Json, identity: Json, suffix: string): IdentityPair => ({
    idType,
    pairId: `bot:${idType}`,
    agentCert: { templateId: VERIFIED, vcId: `vc-cert${suffix}`, vc: { id: `vc-cert${suffix}`, credentialSubject: { id: holderDid, [root]: cert } }, validUntil: '2099-01-01T00:00:00Z' },
    identityVc: { templateId: NATIONAL_ID, vcId: `vc-id${suffix}`, vc: { id: `vc-id${suffix}`, credentialSubject: { id: holderDid, '(azw)NationalIdVc1.0.0': identity } }, validUntil: o.identityUntil ?? '2099-01-01T00:00:00Z' },
    issuedAt: '2026-12-01T00:00:00Z',
  })
  const pairs = [
    ...(o.identity ? [pairOf('NATIONAL_ID', o.cert ?? certClaims, o.identity, '')] : []),
    ...(o.passport ? [pairOf('PASSPORT', { ...certClaims, id: 'bot:PASSPORT', evidenceProvider: 'onfido' }, o.passport, '-passport')] : []),
  ]
  const identityPairs = {
    list: async () => {
      if (o.pairsUnreadable) throw new IdentityPairStoreError('The saved PASSPORT credentials cannot be read (not valid JSON).')
      return pairs
    },
  }

  // The owner's choices for the card above: every tool enabled, BuyPolicy with its two settings.
  const policyTools: Record<string, Json[]> = {
    tier0: [{ tool: 'GetQuote', endpoint: '/v1/quote', enable: true, policy: {} }],
    tier1: [{ tool: 'ReadClaim', endpoint: '/v1/claim', enable: true, policy: {} }],
    tier2: [],
    tier3: [{ tool: 'BuyPolicy', endpoint: '/v1/policy', enable: true, policy: { maxPremium: 500, cover: ['THIRD_PARTY'] } }],
    tier4: [{ tool: 'PayOut', endpoint: '/v1/payout', enable: true, policy: {} }],
  }
  o.policyTools?.(policyTools)
  const tiers = Object.fromEntries(Object.entries(policyTools).map(([k, v]) => [k, JSON.stringify(v)]))
  const policyClaims = { templateId: POLICY, serviceDid: SERVICE, serviceVersion: '1.0.0', ownerDid: OWNER, ...tiers }
  const policyStore = {
    findHeld: vi.fn(async (did: string) => {
      if (o.policyVc === 'unreadable') throw new PolicyVcStoreError(new Error('bad file'))
      if (!o.policyVc || did !== SERVICE) return null
      const claims = o.policyVc === 'incomplete' ? without(policyClaims, 'ownerDid') : policyClaims
      // 'vc-expired': the store's record is in date, but the VC's own validUntil has passed.
      const own = o.policyVc === 'vc-expired' ? { validUntil: '2026-12-01T00:00:00Z' } : {}
      return { held: { vc: { id: 'vc-policy', ...own, credentialSubject: { id: holderDid, '(azw)Policyvc': claims } }, validUntil: o.policyVc === 'expired' ? '2026-12-01T00:00:00Z' : '2099-01-01T00:00:00Z' } }
    }),
  }

  // Wallet BE signs the bytes the hex stands for.
  const signBlob = vi.fn(async (hex: string) => ({
    signBlob: sign(null, Buffer.from(hex, 'hex'), privateKey).toString('hex'),
    publicKey: o.rawKey ? raw(publicKey).toString('hex') : holderPublicKey,
  }))
  const signMessage = vi.fn(async () => ({ signBlob: 'as', publicKey: holderPublicKey }))

  // MBI: the VP shows exactly the leaves the reveal list names, and everything for an empty list.
  let made: Json = {}
  const reveal = (vc: Json, paths: string[]): Json => {
    const subject = vc.credentialSubject as Json
    const out: Json = { id: subject.id }
    for (const [key, value] of Object.entries(subject)) {
      if (typeof value !== 'object') continue
      const shown = Object.entries(value as Json).filter(([k]) => paths.length === 0 || paths.includes(`${key}.${k}`))
      if (shown.length) out[key] = Object.fromEntries(shown)
    }
    return { id: vc.id, credentialSubject: out }
  }
  const mbi = {
    createVp: vi.fn(async (body: Json) => {
      const list = (body.credentials as Array<{ vc: Json; revealAttributes: string[] }> | undefined) ?? [{ vc: body.vc as Json, revealAttributes: body.revealAttributes as string[] }]
      made = { holder: holderDid, verifiableCredential: list.map((c) => reveal(c.vc, c.revealAttributes)) }
      return { blobId: 'b1', blob: 'deadbeef' }
    }),
    submitVp: vi.fn(async () => ({ id: 'ref', vp: made })),
  }

  const claimed = new Set<string>()
  const answered: PresentedNonceStore = {
    claim: async (n) => (claimed.has(n) ? false : (claimed.add(n), true)),
    release: async (n) => void claimed.delete(n),
  }

  const proofFetch = vi.fn(async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Json
    if (o.reply) return o.reply(body)
    return Response.json({ x401Version: 2, challengeId: body.challengeId, proofToken: 'SECRET-TOKEN', expiresIn: 900 })
  })
  const registryGet = vi.fn(async () => {
    if (o.registryDown) throw new Error('ECONNREFUSED')
    return Response.json(o.card ?? card())
  })
  const be = { signBlob }
  const serviceProof = createServiceProofClient({
    holderDid,
    mbi: mbi as never,
    signer: new WalletBeSigner(be as never, 'ZTX3H', 'pw'),
    signHexBlob: signBlob,
    signMessage,
    answered,
    fetch: proofFetch as never,
    now: () => clock.now,
  })
  const credentialStatus = vi.fn(async (vc: unknown) =>
    (vc as Json).id === o.revoked
      ? { state: 'revoked' as const }
      : (vc as Json).id === o.unknown
        ? { state: 'unknown' as const, reason: 'MBI did not answer within 8 seconds' }
        : { state: 'active' as const },
  )
  const makeWallet = vi.fn()
  const tools = createTools({
    config: { holderDid, zetrixAddress: 'ZTX3H', network: 'zetrix:testnet', oid4vpBaseUrl: 'https://avg.test', agentCertVerifiedTemplateId: VERIFIED },
    cache: { get: async (id: string) => held.get(id) ?? null, set: async () => {}, list: async () => [...held.values()] },
    registry: { baseUrl: 'https://registry.test', get: registryGet },
    policyVc: { store: policyStore },
    serviceProof,
    identityPairs,
    credentialStatus,
    makeWallet,
  } as never)
  return { tools, mbi, proofFetch, registryGet, signBlob, makeWallet, publicKey, holderDid, holderPublicKey, clock, held, claimed, credentialStatus }
}

const CERT_CREDENTIAL = {
  type: 'agentCert',
  accepted: [{ level: 'verified', templateId: VERIFIED, issuerDid: null }, { level: 'basic', templateId: BASIC, issuerDid: null }],
  acceptedIdIssuers: ['mydigitalid', 'onfido'],
}
const VERIFIED_ONLY = { ...CERT_CREDENTIAL, accepted: [CERT_CREDENTIAL.accepted[0]] }
const IDENTITY_CREDENTIAL = { type: 'identityVc', idTypes: ['NATIONAL_ID'], issuingCountries: ['MYS'] }
const NATIONAL = { id: 'bot:NATIONAL_ID', ownerIdType: 'NATIONAL_ID', issuingCountry: 'MYS', ownerName: 'Ali', documentNumber: '900101', dob: '1990-01-01', ownerDid: OWNER }

const PASSPORT = { ...NATIONAL, id: 'bot:PASSPORT', ownerIdType: 'PASSPORT', issuingCountry: 'SGP' }

/** The challenge as the gateway returns it. */
function challenge(over: Json = {}): Json {
  return {
    challengeId: 'ch-1',
    nonce: NONCE,
    createdAt: '2026-12-17T07:59:00.000Z',
    expiresAt: '2026-12-17T08:04:00.000Z',
    tier: 0,
    actionId: null,
    credentials: [CERT_CREDENTIAL],
    service: { name: 'A name the service chose', did: SERVICE },
    amount: null,
    destination: null,
    ageCheck: null,
    requestedClaims: ['agentName'],
    ...over,
  }
}
const tier1 = (over: Json = {}) => challenge({ tier: 1, actionId: ACTION, credentials: [VERIFIED_ONLY, { type: 'policyVc' }], ...over })
const tier3 = (over: Json = {}) =>
  challenge({
    tier: 3,
    actionId: ACTION,
    credentials: [VERIFIED_ONLY, IDENTITY_CREDENTIAL, { type: 'policyVc' }],
    requestedClaims: ['agentName', 'ownerName', 'issuingCountry'],
    amount: { valued: true, value: '120.50', currency: 'MYR' },
    ...over,
  })
const header = (c: Json, proofEndpoint = ENDPOINT, version: unknown = 2) => Buffer.from(JSON.stringify({ x401Version: version, challenge: c, proofEndpoint }), 'utf8').toString('base64url')

const QUOTE = { service: ENTRY, tool: 'GetQuote' }
const CALL_URL = 'https://claims-agent.example.com/v1/claims'
/** prepare_service_call needs the URL about to be called. */
const PREP = { ...QUOTE, url: CALL_URL }
const READ = { service: ENTRY, tool: 'ReadClaim', actionId: ACTION }
const BUY = { service: ENTRY, tool: 'BuyPolicy', actionId: ACTION, amount: { value: '120.50', currency: 'MYR' } }

type Wallet = ReturnType<typeof setup>
const prove = (w: Wallet, c: Json, call: Json = QUOTE, more: Json = {}) => w.tools.prove_identity({ proofRequest: header(c), ...call, ...more } as never) as Promise<Json>
const posted = (w: Wallet) => JSON.parse(w.proofFetch.mock.calls[0][1].body) as { challengeId: string; presentation: Json; proof: string; holderPublicKey: string }

/** The refusal of a call, after checking that nothing was made, signed or sent. */
async function refusal(w: Wallet, p: Promise<unknown>) {
  const err = await p.then(() => { throw new Error('expected a refusal') }, (e: unknown) => e as { code: string; next: string; message: string })
  expect(w.mbi.createVp).not.toHaveBeenCalled()
  expect(w.signBlob).not.toHaveBeenCalled()
  expect(w.proofFetch).not.toHaveBeenCalled()
  return err
}

describe('prove_identity, x401 version 2: the answer', () => {
  it('posts a VP and a proof the gateway accepts, and returns the headers for the repeated call', async () => {
    const w = setup({ policyVc: true })
    const c = tier1()
    const out = await prove(w, c, READ)

    expect(w.proofFetch.mock.calls[0][0]).toBe(ENDPOINT)
    const body = posted(w)
    expect(Object.keys(body).sort()).toEqual(['challengeId', 'holderPublicKey', 'presentation', 'proof'])
    expect(body).toMatchObject({ challengeId: 'ch-1', holderPublicKey: w.holderPublicKey })

    // The JWS: exact header and payload, and an Ed25519 signature over exactly those bytes.
    const [head, payload, sig] = body.proof.split('.')
    expect(Buffer.from(head, 'base64url').toString()).toBe('{"alg":"EdDSA","typ":"JWT"}')
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({ challenge: challengeHash(c), holder: w.holderDid })
    const spki = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw(w.publicKey)]), format: 'der', type: 'spki' })
    expect(verify(null, Buffer.from(`${head}.${payload}`, 'ascii'), spki, Buffer.from(sig, 'base64url'))).toBe(true)

    expect(body.presentation).toEqual({
      holder: w.holderDid,
      verifiableCredential: [
        { id: 'vc-cert', credentialSubject: { id: w.holderDid, verifiedAgentCert: { agentName: 'bot', ownerVerified: 'true', evidenceProvider: 'mydigitalid', evidenceAssuranceLevel: 'HIGH', evidenceDate: '2026-12-01', ownerDid: OWNER } } },
        { id: 'vc-policy', credentialSubject: { id: w.holderDid, '(azw)Policyvc': { templateId: POLICY, serviceDid: SERVICE, serviceVersion: '1.0.0', ownerDid: OWNER, tier1: '[{"tool":"ReadClaim","endpoint":"/v1/claim","enable":true,"policy":{}}]' } } },
      ],
    })
    // Bound to the challenge's nonce and the called service, several credentials in MBI's credentials[] form.
    expect(w.mbi.createVp.mock.calls[0][0]).toMatchObject({ nonce: NONCE, audience: SERVICE, credentials: [{ queryId: 'agentCert' }, { queryId: 'policyVc' }] })

    expect(out).toMatchObject({ x401Version: 2, service: 'Insurance Claim Agent', tier: 1, challengeId: 'ch-1', expiresIn: 900, presented: ['Verified Agent Cert', 'PolicyVC'], credentialStatus: { state: 'active' } })
    const headers = out.headers as Record<string, string>
    expect(headers['X401-ACTION-ID']).toBe(ACTION)
    expect(JSON.parse(Buffer.from(headers['PROOF-RESPONSE'], 'base64url').toString())).toEqual({ x401Version: 2, challengeId: 'ch-1', proofToken: 'SECRET-TOKEN' })
    expect(out.next).toContain('SAME tool call')
    expect(w.makeWallet).not.toHaveBeenCalled()
  })

  it('presents one credential in the single form', async () => {
    const w = setup()
    await prove(w, challenge())
    const body = w.mbi.createVp.mock.calls[0][0]
    expect(Object.keys(body).sort()).toEqual(['audience', 'nonce', 'revealAttributes', 'vc'])
    expect(body).toMatchObject({ nonce: NONCE, audience: SERVICE })
  })

  it('accepts a raw 32-byte public key from Wallet BE', async () => {
    const w = setup({ rawKey: true })
    await prove(w, challenge())
    expect(posted(w).holderPublicKey).toBe(w.holderPublicKey)
  })

  it.each(['verifiedAgentCert', '(azw)VerifiedAgentCert', 'verifiedAgentCert1.0.0', '(azw)VerifiedAgentCert2.0.0'])('finds the claims under the root %s', async (root) => {
    const w = setup({ certRoot: root })
    await prove(w, challenge({ credentials: [VERIFIED_ONLY] }))
    expect(w.mbi.createVp.mock.calls[0][0].revealAttributes).toEqual(['agentName', 'ownerVerified', 'evidenceProvider', 'evidenceAssuranceLevel', 'evidenceDate', 'ownerDid'].map((k) => `${root}.${k}`))
  })

  it('reveals the ownerDid beside the claims when the credential keeps it there, and only the claims it has', async () => {
    const w = setup({ cert: without(certClaims, 'ownerDid', 'evidenceDate') })
    ;(w.held.get(VERIFIED)!.vc.credentialSubject as Json).ownerDid = OWNER
    await prove(w, challenge())
    expect(w.mbi.createVp.mock.calls[0][0].revealAttributes).toEqual(['agentName', 'ownerVerified', 'evidenceProvider', 'evidenceAssuranceLevel'].map((k) => `verifiedAgentCert.${k}`).concat('ownerDid'))
  })

  it('answers two calls at once with their own credentials', async () => {
    const w = setup({ policyVc: true })
    await Promise.all([prove(w, challenge({ challengeId: 'a', nonce: 'a'.repeat(43) })), prove(w, tier1({ challengeId: 'b', nonce: 'b'.repeat(43) }), READ)])
    const bodies = w.mbi.createVp.mock.calls.map(([b]) => b)
    expect(bodies.find((b) => b.nonce === 'a'.repeat(43))).not.toHaveProperty('credentials')
    expect(bodies.find((b) => b.nonce === 'b'.repeat(43))).toHaveProperty('credentials')
  })
})

describe('prove_identity, x401 version 2: Basic or Verified', () => {
  it('presents the Basic one on Tier 0 when it is the only one held, showing the agent name alone', async () => {
    const w = setup({ cert: null, basic: true })
    expect((await prove(w, challenge())).presented).toEqual(['Basic Agent Cert'])
    expect(w.mbi.createVp.mock.calls[0][0].revealAttributes).toEqual(['(azw)BasicAgentCert.agentName'])
  })

  it('prefers the Verified one when both are held and accepted', async () => {
    expect((await prove(setup({ basic: true }), challenge())).presented).toEqual(['Verified Agent Cert'])
  })

  it('falls back to the Basic one when the Verified one has expired, on Tier 0', async () => {
    expect((await prove(setup({ basic: true, certValidUntil: '2026-12-01T00:00:00Z' }), challenge())).presented).toEqual(['Basic Agent Cert'])
  })

  it('never presents the Basic one above Tier 0, even when the challenge accepts it', async () => {
    const w = setup({ cert: null, basic: true, policyVc: true })
    const err = await refusal(w, prove(w, tier1({ credentials: [CERT_CREDENTIAL, { type: 'policyVc' }] }), READ))
    expect(err.code).toBe('CREDENTIAL_NOT_HELD')
  })

  it('does not present a Basic one the challenge does not accept', async () => {
    const w = setup({ cert: null, basic: true })
    expect((await refusal(w, prove(w, challenge({ credentials: [VERIFIED_ONLY] })))).code).toBe('CREDENTIAL_NOT_HELD')
  })

  it('says an old AI Birthcert is no longer accepted when it is the only Verified one held', async () => {
    const w = setup({ cert: null })
    const legacy = { id: 'vc-legacy', credentialSubject: { id: w.holderDid, verifiedAiBirthcert: certClaims } }
    w.held.set('tpl-legacy', entry('tpl-legacy', legacy))
    const err = await refusal(w, prove(w, challenge({ credentials: [VERIFIED_ONLY] })))
    expect(err.code).toBe('AI_BIRTHCERT_RETIRED')
    expect(err.message).toMatch(/request_agent_cert_verification/)
  })
})

describe('prove_identity, x401 version 2: refusals, with nothing made, signed or sent', () => {
  const cases: Array<[string, Options, Json, Json, string, string]> = [
    ['no service and no tool', {}, challenge(), {}, 'MISSING_CALL_DETAILS', 'service (the registry entry id), tool'],
    ['no action id on Tier 1', { policyVc: true }, tier1(), { service: ENTRY, tool: 'ReadClaim' }, 'MISSING_CALL_DETAILS', 'actionId'],
    ['no amount on Tier 3', { policyVc: true, identity: NATIONAL }, tier3(), without(BUY, 'amount'), 'MISSING_CALL_DETAILS', 'amount'],
    ['no destination on Tier 4', { policyVc: true }, tier1({ tier: 4, destination: 'ACC-1' }), { ...READ, tool: 'PayOut' }, 'MISSING_CALL_DETAILS', 'destination'],
    ['an action id that is not a UUID', {}, challenge(), { ...QUOTE, actionId: 'one' }, 'INVALID_CALL_DETAILS', 'UUID'],
    ['an amount of the wrong shape', {}, challenge(), { ...QUOTE, amount: { value: 5, currency: 'MYR' } }, 'INVALID_CALL_DETAILS', 'amount'],
    ['a service id that is not a UUID', {}, challenge(), { ...QUOTE, service: 'claims' }, 'INVALID_CALL_DETAILS', 'registry entry id'],
    ['an explicit credential', {}, challenge(), { ...QUOTE, vc: {} }, 'INVALID_CALL_DETAILS', 'without vc'],
    ['an explicit reveal list', {}, challenge(), { ...QUOTE, revealAttribute: [] }, 'INVALID_CALL_DETAILS', 'revealAttribute'],
    ['the Registry is down', { registryDown: true }, challenge(), QUOTE, 'REGISTRY_UNAVAILABLE', 'next: retry-later'],
    ['the service is suspended', { card: card((z) => (z.listingState = 'Suspended')) }, challenge(), QUOTE, 'SERVICE_NOT_LISTED', 'Suspended'],
    ['the card does not list the tool', {}, challenge(), { ...QUOTE, tool: 'Other' }, 'SERVICE_NOT_LISTED', 'tool'],
    ["another service's challenge, passed on", {}, challenge({ service: { name: 'x', did: OTHER_SERVICE } }), QUOTE, 'INVALID_PROOF_REQUEST', 'another service'],
    ["another tier than the tool's", { policyVc: true }, tier1(), { ...READ, tool: 'GetQuote' }, 'CLAIMS_OVER_CEILING', 'Tier 1'],
    ['a claim over the ceiling', {}, challenge({ requestedClaims: ['agentName', 'ownerName'] }), QUOTE, 'CLAIMS_OVER_CEILING', 'Claims: ownerName'],
    ['an expired challenge', {}, challenge({ expiresAt: '2026-12-17T07:59:59Z' }), QUOTE, 'CHALLENGE_EXPIRED', 'next: new-challenge'],
    ['another action id', { policyVc: true }, tier1({ actionId: ENTRY }), READ, 'INVALID_PROOF_REQUEST', 'another action id'],
    ['another amount', { policyVc: true, identity: NATIONAL }, tier3(), { ...BUY, amount: { value: '1', currency: 'MYR' } }, 'INVALID_PROOF_REQUEST', 'another amount'],
    ['another destination', { policyVc: true }, tier1({ tier: 4, destination: 'ACC-1' }), { ...READ, tool: 'PayOut', destination: 'ACC-2' }, 'INVALID_PROOF_REQUEST', 'another destination'],
    ['a weak nonce', {}, challenge({ nonce: 'short' }), QUOTE, 'INVALID_PROOF_REQUEST', 'nonce'],
    ['only a legacy AI Birthcert held, under the template the service names', { certRoot: 'verifiedAiBirthcert' }, challenge(), QUOTE, 'AI_BIRTHCERT_RETIRED', 'request_agent_cert_verification'],
    ['no Agent Cert held', { cert: null }, challenge(), QUOTE, 'CREDENTIAL_NOT_HELD', VERIFIED],
    ['an expired Agent Cert', { certValidUntil: '2026-12-01T00:00:00Z' }, challenge(), QUOTE, 'CREDENTIAL_EXPIRED', 'Verified Agent Cert'],
    ['a revoked Agent Cert', { revoked: 'vc-cert' }, challenge(), QUOTE, 'CREDENTIAL_REVOKED', 'Verified Agent Cert'],
    ['a revoked PolicyVC', { policyVc: true, revoked: 'vc-policy' }, tier1(), READ, 'CREDENTIAL_REVOKED', 'PolicyVC'],
    ['a cert that does not say verified', { cert: { ...certClaims, ownerVerified: 'false' } }, challenge(), QUOTE, 'CREDENTIAL_UNREADABLE', 'Verified Agent Cert'],
    ['an ID issuer it does not accept', { cert: { ...certClaims, evidenceProvider: 'acme' } }, challenge(), QUOTE, 'ID_ISSUER_NOT_ACCEPTED', 'checked the owner'],
    ['no PolicyVC', {}, tier1(), READ, 'POLICY_VC_NOT_HELD', 'set_service_policy'],
    ['an expired PolicyVC', { policyVc: 'expired' }, tier1(), READ, 'POLICY_VC_EXPIRED', 'set_service_policy'],
    ['a PolicyVC file that cannot be read', { policyVc: 'unreadable' }, tier1(), READ, 'CREDENTIAL_UNREADABLE', 'cannot be read'],
    ['a PolicyVC without the claims the gateway reads', { policyVc: 'incomplete' }, tier1(), READ, 'CREDENTIAL_UNREADABLE', 'PolicyVC'],
    ['no Identity VC', { policyVc: true }, tier3(), BUY, 'IDENTITY_VC_NOT_HELD', 'Identity VC'],
    ['only an Identity VC of a type not asked for', { policyVc: true, passport: PASSPORT }, tier3(), BUY, 'IDENTITY_VC_NOT_HELD', 'Identity VC'],
    ['an expired Identity VC', { policyVc: true, identity: NATIONAL, identityUntil: '2026-12-01T00:00:00Z' }, tier3(), BUY, 'CREDENTIAL_EXPIRED', 'Identity VC'],
    ['a damaged pair file', { pairsUnreadable: true }, challenge(), QUOTE, 'CREDENTIAL_UNREADABLE', 'PASSPORT'],
    ['a revoked Identity VC with no other pair', { policyVc: true, identity: NATIONAL, revoked: 'vc-id' }, tier3(), BUY, 'CREDENTIAL_REVOKED', 'Identity VC'],
    ['a revoked cert of a pair, though Basic is held', { basic: true, identity: NATIONAL, revoked: 'vc-cert' }, challenge(), QUOTE, 'CREDENTIAL_REVOKED', 'Verified Agent Cert'],
    ['an Identity VC of another country', { policyVc: true, identity: { ...NATIONAL, issuingCountry: 'SGP' } }, tier3(), BUY, 'IDENTITY_VC_NOT_HELD', 'Identity VC'],
    ['an Identity VC without a claim asked for', { policyVc: true, identity: without(NATIONAL, 'ownerName') }, tier3(), BUY, 'CLAIMS_NOT_HELD', 'missing: ownerName'],
    ['an age check', { policyVc: true, identity: NATIONAL }, tier3({ ageCheck: { claim: 'dob', predicate: 'ageOver', value: 18, cutoffDate: '2008-12-17' } }), BUY, 'AGE_CHECK_NOT_SUPPORTED', 'age'],
  ]
  it.each(cases)('%s', async (_name, options, c, call, code, words) => {
    const w = setup(options)
    const err = await refusal(w, prove(w, c, call))
    expect(err.code).toBe(code)
    expect(err.message).toContain(words)
    expect(err.message).toContain(`(next: ${err.next})`)
  })

  it('a proof endpoint on another domain', async () => {
    const w = setup()
    const err = await refusal(w, w.tools.prove_identity({ proofRequest: header(challenge(), 'https://evil.test/proof'), ...QUOTE }))
    expect(err).toMatchObject({ code: 'PROOF_ENDPOINT_NOT_VERIFIED', next: 'stop' })
  })

  it('a version it does not know', async () => {
    const w = setup()
    const err = await refusal(w, w.tools.prove_identity({ proofRequest: header(challenge(), ENDPOINT, 3), ...QUOTE }))
    expect(err.code).toBe('INVALID_PROOF_REQUEST')
  })

  it('reads the card again at each call, so a service suspended since is refused', async () => {
    const w = setup()
    await prove(w, challenge())
    w.registryGet.mockImplementation(async () => Response.json(card((z) => (z.listingState = 'Suspended'))))
    await expect(prove(w, challenge({ challengeId: 'ch-2', nonce: 'm'.repeat(43) }))).rejects.toMatchObject({ code: 'SERVICE_NOT_LISTED' })
    expect(w.proofFetch).toHaveBeenCalledTimes(1)
  })

  // The gateway writes "National ID" where the Registry card says NATIONAL_ID, and the client compares the two as text.
  it("the gateway's own name for an ID type, which the x401 client 0.3.0 does not match to the card's", async () => {
    const w = setup({ policyVc: true, identity: NATIONAL })
    const c = tier3({ credentials: [VERIFIED_ONLY, { ...IDENTITY_CREDENTIAL, idTypes: ['National ID'] }, { type: 'policyVc' }] })
    expect((await refusal(w, prove(w, c, BUY))).code).toBe('CLAIMS_OVER_CEILING')
  })
})

describe('prove_identity, x401 version 2: owner consent', () => {
  const held: Options = { policyVc: true, identity: NATIONAL }

  it('asks before any Identity VC claim, naming the service as the Registry does and the document, and sends nothing', async () => {
    const w = setup(held)
    const out = await prove(w, tier3(), BUY)
    expect(out).toMatchObject({ status: 'OWNER_CONSENT_REQUIRED', service: 'Insurance Claim Agent', personalClaims: ['identityVc.ownerName', 'identityVc.issuingCountry', 'identityVc.ownerIdType'] })
    expect(out.question).toBe('"Insurance Claim Agent" asks to see your name, the country that issued your ID document and the type of your ID, from your National ID. Do you want to share this? (yes or no)')
    expect(w.mbi.createVp).not.toHaveBeenCalled()
    expect(w.proofFetch).not.toHaveBeenCalled()
  })

  it('a yes presents the Identity VC with only those claims, paired with the cert by the id', async () => {
    const w = setup(held)
    const { consentId } = await prove(w, tier3(), BUY)
    await prove(w, tier3(), BUY, { ownerConsent: { consentId, approved: true } })
    const root = '(azw)NationalIdVc1.0.0'
    const [cert, id, policy] = w.mbi.createVp.mock.calls[0][0].credentials as Array<{ revealAttributes: string[] }>
    expect(cert.revealAttributes).toContain('verifiedAgentCert.id')
    expect(id.revealAttributes).toEqual(['id', 'ownerIdType', 'issuingCountry', 'ownerName', 'ownerDid'].map((k) => `${root}.${k}`))
    expect(policy.revealAttributes).toContain('(azw)Policyvc.tier3')
    expect(policy.revealAttributes).not.toContain('(azw)Policyvc.tier1')
  })

  it('a no stops, with nothing sent', async () => {
    const w = setup(held)
    const err = await refusal(w, prove(w, tier3(), BUY, { ownerConsent: { consentId: 'x', approved: false } }))
    expect(err).toMatchObject({ code: 'DISCLOSURE_DECLINED', next: 'stop' })
  })

  it('a yes for another challenge, or for a changed one under the same id, is not a yes', async () => {
    const w = setup(held)
    const { consentId } = await prove(w, tier3({ challengeId: 'ch-0' }), BUY)
    const changed = await prove(w, tier3({ requestedClaims: ['agentName', 'ownerName'] }), BUY)
    for (const id of [consentId, changed.consentId]) {
      expect(await prove(w, tier3(), BUY, { ownerConsent: { consentId: id, approved: true } })).toMatchObject({ status: 'OWNER_CONSENT_REQUIRED' })
    }
    expect(w.mbi.createVp).not.toHaveBeenCalled()
  })
})

describe('prove_identity, x401 version 2: two owner checks held', () => {
  const both: Options = { policyVc: true, identity: NATIONAL, passport: PASSPORT }
  const either = (over: Json = {}) =>
    tier3({ credentials: [VERIFIED_ONLY, { ...IDENTITY_CREDENTIAL, idTypes: ['NATIONAL_ID', 'PASSPORT'], issuingCountries: ['MYS', 'SGP'] }, { type: 'policyVc' }], ...over })
  const bothTypes = () =>
    card((z) => {
      const settings = z.tierSettings as Record<string, Json>
      settings.tier3 = { ...settings.tier3, idTypes: ['NATIONAL_ID', 'PASSPORT'], issuingCountries: ['MYS', 'SGP'] }
    })
  const presented = async (w: Wallet, c: Json) => {
    const asked = await prove(w, c, BUY)
    await prove(w, c, BUY, { ownerConsent: { consentId: asked.consentId, approved: true } })
    return ((posted(w).presentation.verifiableCredential ?? posted(w).presentation.credentials) as Json[]).map((vc) => vc.id)
  }

  it('presents each Identity VC with the cert it was issued with', async () => {
    const w = setup({ ...both, card: bothTypes() })
    expect(await presented(w, either({ credentials: [VERIFIED_ONLY, { ...IDENTITY_CREDENTIAL, idTypes: ['PASSPORT'], issuingCountries: ['SGP'] }, { type: 'policyVc' }] }))).toEqual(['vc-cert-passport', 'vc-id-passport', 'vc-policy'])
  })

  it.each(['vc-cert', 'vc-id'])('uses the other pair when %s is revoked', async (revoked) => {
    const w = setup({ ...both, card: bothTypes(), revoked })
    expect(await presented(w, either())).toEqual(['vc-cert-passport', 'vc-id-passport', 'vc-policy'])
  })

  it('names the Passport in the consent question when the Passport pair is the one used', async () => {
    const w = setup({ ...both, card: bothTypes() })
    const out = await prove(w, either({ credentials: [VERIFIED_ONLY, { ...IDENTITY_CREDENTIAL, idTypes: ['PASSPORT'], issuingCountries: ['SGP'] }, { type: 'policyVc' }] }), BUY)
    expect(out.question).toBe('"Insurance Claim Agent" asks to see your name, the country that issued your ID document and the type of your ID, from your Passport. Do you want to share this? (yes or no)')
  })

  it('uses the cert whose ID issuer the service accepts', async () => {
    const w = setup({ ...both, cert: certClaims })
    const c = challenge({ credentials: [{ ...CERT_CREDENTIAL, acceptedIdIssuers: ['onfido'] }] })
    await prove(w, c)
    expect(JSON.stringify(posted(w).presentation)).toContain('onfido')
  })
})

describe('prove_identity, x401 version 2: after the answer is sent', () => {
  const reply = (status: number, body: Json, headers: Record<string, string> = {}) => () => Response.json({ x401Version: 2, ...body }, { status, headers })
  const failed = async (o: Options) => {
    const w = setup(o)
    const err = await prove(w, challenge()).then(() => { throw new Error('expected a refusal') }, (e: unknown) => e as { code: string; next: string; message: string })
    return { w, err, text: describeToolError(err) }
  }

  it('a refused proof: stop, with the reason and the claims', async () => {
    const { err, text } = await failed({ reply: reply(403, { code: 'MISSING_CLAIMS', message: 'Not enough', missingClaims: ['ownerDid'] }) })
    expect(err).toMatchObject({ code: 'PROOF_DENIED', next: 'stop' })
    expect(text).toContain('PROOF_DENIED: The service answered 403: "Not enough".')
    expect(text).toContain('Code: MISSING_CLAIMS.')
    expect(text).toContain('Claims: ownerDid.')
  })

  it.each([
    [410, 'CHALLENGE_EXPIRED', 'new-challenge'],
    [502, 'PROOF_POST_FAILED', 'new-challenge'],
    [503, 'PROOF_POST_FAILED', 'retry-later'],
  ])('a %i', async (status, code, next) => {
    const { err } = await failed({ reply: reply(status, { code: 'X', message: 'm', retryAfterSec: 7 }) })
    expect(err).toMatchObject({ code, next })
    if (status === 503) expect(err.message).toContain('wait 7 seconds')
  })

  it('bounds what the service writes, and never repeats a token', async () => {
    const { text } = await failed({ reply: reply(403, { code: 'BAD CODE '.repeat(50), message: `a‮\n${'z'.repeat(5000)}`, proofToken: 'SECRET-TOKEN' }) })
    expect(text.length).toBeLessThan(700)
    expect(text).not.toMatch(/[\n‮]|SECRET-TOKEN|BAD CODE/)
    const bad = await failed({ reply: () => Response.json({ x401Version: 2, challengeId: 'other', proofToken: 'SECRET-TOKEN', expiresIn: 900 }) })
    expect(bad.text).not.toContain('SECRET-TOKEN')
  })

  it('answers a challenge once', async () => {
    const w = setup()
    await prove(w, challenge())
    await expect(prove(w, challenge())).rejects.toMatchObject({ code: 'CHALLENGE_ALREADY_ANSWERED', next: 'new-challenge' })
    expect(w.proofFetch).toHaveBeenCalledTimes(1)
  })

  it('gives the challenge back when MBI failed before anything was signed, and says why in one line', async () => {
    const w = setup()
    w.mbi.createVp.mockRejectedValueOnce(new Error('MBI says no | full body: {"vc":"private"}'))
    const err = await prove(w, challenge()).catch((e: unknown) => e as Error & { code: string })
    expect(describeToolError(err)).toContain('MBI says no')
    expect(describeToolError(err)).not.toContain('private')
    expect(err).toMatchObject({ code: 'VP_BUILD_FAILED', next: 'retry-later' })
    expect(await prove(w, challenge())).toMatchObject({ tier: 0 })
  })
})

describe('prepare_service_call', () => {
  const prepare = (w: Wallet, input: Json = PREP) => w.tools.prepare_service_call(input as never) as Promise<Json & { headers: Record<string, string> }>

  it('gives a new action id for each call, and no proof before there is one', async () => {
    const w = setup()
    const a = await prepare(w)
    const b = await prepare(w)
    expect(a.headers).toEqual({ 'X401-ACTION-ID': a.actionId })
    expect(a.actionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(a.actionId).not.toBe(b.actionId)
    expect(a).toMatchObject({ tier: 0, service: 'Insurance Claim Agent', sendOnlyTo: ['https://claims-agent.example.com/.well-known/agent-card.json', 'https://claims-agent.example.com/v1/claims'] })
  })

  it('reuses a Tier 0 proof until it expires, for Tier 0 tools only', async () => {
    const w = setup()
    const proof = (await prove(w, challenge())).headers as Record<string, string>
    expect((await prepare(w)).headers['PROOF-RESPONSE']).toBe(proof['PROOF-RESPONSE'])
    expect((await prepare(w, { service: ENTRY, tool: 'ReadClaim', url: CALL_URL })).headers).not.toHaveProperty('PROOF-RESPONSE')
    w.clock.now += 900_000
    expect((await prepare(w)).headers).not.toHaveProperty('PROOF-RESPONSE')
  })

  it('never keeps a Tier 1 proof', async () => {
    const w = setup({ policyVc: true })
    await prove(w, tier1(), READ)
    expect((await prepare(w)).headers).not.toHaveProperty('PROOF-RESPONSE')
  })

  it('drops a proof the service refused, and keeps the action id', async () => {
    const w = setup()
    await prove(w, challenge())
    const again = await prepare(w, { ...PREP, actionId: ACTION, tokenRejected: true })
    expect(again.headers).toEqual({ 'X401-ACTION-ID': ACTION })
    expect((await prepare(w)).headers).not.toHaveProperty('PROOF-RESPONSE')
  })

  it.each([
    [{}, 'MISSING_CALL_DETAILS'],
    [QUOTE, 'MISSING_CALL_DETAILS'],
    [{ ...PREP, tokenRejected: true }, 'MISSING_CALL_DETAILS'],
    [{ ...PREP, tool: 'Nope' }, 'SERVICE_NOT_LISTED'],
    [{ ...PREP, tool: 'StopAllAgents' }, 'SERVICE_NOT_LISTED'],
  ])('refuses %j', async (input, code) => {
    await expect(prepare(setup(), input)).rejects.toMatchObject({ code })
  })

  it('refuses when the Registry is down', async () => {
    await expect(prepare(setup({ registryDown: true }))).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE', next: 'retry-later' })
  })
})

describe('prove_identity, version 1', () => {
  it('a header with no version, or none that can be read, takes the version 1 path with its own refusals', async () => {
    const w = setup()
    const v1 = Buffer.from(JSON.stringify({ request_id: 'r1', request_uri: 'https://elsewhere.test/x' })).toString('base64url')
    await expect(w.tools.prove_identity({ proofRequest: v1 })).rejects.toMatchObject({ code: 'UNTRUSTED_VERIFIER' })
    await expect(w.tools.prove_identity({ proofRequest: '%%%' })).rejects.toThrow('not valid base64url JSON')
    expect(w.registryGet).not.toHaveBeenCalled()
  })
})

it('the fixtures hash as the contract says: SHA-256 of sorted-key JSON', () => {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v
  expect(challengeHash(challenge())).toBe(createHash('sha256').update(JSON.stringify(sorted(challenge()))).digest('hex'))
})

describe('prove_identity, x401 version 2: the owner\'s PolicyVC before signing', () => {
  const tier4 = (over: Json = {}) => tier1({ tier: 4, destination: 'ACC-1', ...over })
  const PAY = { ...READ, tool: 'PayOut', destination: 'ACC-1' }
  const off = (tier: string, tool: string) => (t: Record<string, Json[]>) => {
    for (const item of t[tier]) if (item.tool === tool) item.enable = false
  }

  it.each<[string, Options, Json, Json, string, string]>([
    ['no PolicyVC, even when the challenge does not list one', {}, tier1({ credentials: [VERIFIED_ONLY] }), READ, 'POLICY_VC_NOT_HELD', 'set_service_policy'],
    ['an expired PolicyVC on Tier 0', { policyVc: 'expired' }, challenge(), QUOTE, 'POLICY_VC_EXPIRED', 'set_service_policy'],
    ["a PolicyVC whose own validUntil has passed, though the store's record is in date", { policyVc: 'vc-expired' }, tier1(), READ, 'POLICY_VC_EXPIRED', 'set_service_policy'],
    ['a PolicyVC whose own validUntil has passed, on Tier 0', { policyVc: 'vc-expired' }, challenge(), QUOTE, 'POLICY_VC_EXPIRED', 'set_service_policy'],
    ['a tool the owner did not enable', { policyVc: true, policyTools: off('tier1', 'ReadClaim') }, tier1(), READ, 'TOOL_NOT_ENABLED', 'ReadClaim'],
    ['a Tier 0 tool the owner did not enable', { policyVc: true, policyTools: off('tier0', 'GetQuote') }, challenge(), QUOTE, 'TOOL_NOT_ENABLED', 'get_service_policy'],
    ['a tool missing from the PolicyVC (added since)', { policyVc: true, policyTools: (t) => void (t.tier1 = []) }, tier1(), READ, 'POLICY_REVIEW_NEEDED', 'reviews'],
    ['a tool the PolicyVC holds at another tier', { policyVc: true, policyTools: (t) => void ((t.tier2 = t.tier1), (t.tier1 = [])) }, tier1(), READ, 'POLICY_REVIEW_NEEDED', 'ReadClaim'],
    ['a tool whose endpoint changed', { policyVc: true, policyTools: (t) => void (t.tier1[0].endpoint = '/v0/claim') }, tier1(), READ, 'POLICY_REVIEW_NEEDED', 'ReadClaim'],
    ['an enabled tool without an owner setting', { policyVc: true, identity: NATIONAL, policyTools: (t) => void (t.tier3[0].policy = { cover: ['THIRD_PARTY'] }) }, tier3(), BUY, 'OWNER_SETTINGS_MISSING', 'maxPremium'],
    ['an enabled tool with a setting value the card does not allow', { policyVc: true, identity: NATIONAL, policyTools: (t) => void (t.tier3[0].policy = { maxPremium: 500, cover: ['FLOOD'] }) }, tier3(), BUY, 'OWNER_SETTINGS_MISSING', 'cover'],
    ['a PolicyVC whose choices cannot be read', { policyVc: true, policyTools: (t) => void (t.tier1[0].endpoint = 'no path') }, tier1(), READ, 'CREDENTIAL_UNREADABLE', 'set_service_policy'],
    ['a card whose tool permissions cannot be read', { policyVc: true, card: card((z) => void ((z.policy as Json).serviceVersion = 'one')) }, challenge(), QUOTE, 'SERVICE_POLICY_UNREADABLE', 'cannot be read'],
  ])('refuses %s, with nothing made, signed or sent', async (_, options, c, call, code, words) => {
    const w = setup(options)
    const err = await refusal(w, prove(w, c, call))
    expect(err.code).toBe(code)
    expect(err.message).toContain(words)
    expect(err.next).toBe('stop')
  })

  it('answers Tier 0 with no PolicyVC: a Basic agent has none, and Tier 0 tools are public', async () => {
    const w = setup({ basic: true, cert: null })
    expect(await prove(w, challenge())).toMatchObject({ x401Version: 2, tier: 0 })
  })

  it('asks the owner about a Tier 4 call even when nothing personal is shared, naming the call', async () => {
    const w = setup({ policyVc: true })
    const out = await prove(w, tier4(), PAY)
    expect(out).toMatchObject({ status: 'OWNER_CONSENT_REQUIRED', callToApprove: { tool: 'PayOut', tier: 4, destination: 'ACC-1' }, personalClaims: [] })
    expect(out.question).toBe('"Insurance Claim Agent" asks your agent to run PayOut to ACC-1. This kind of call needs your yes every time. Do you approve this call? (yes or no)')
    expect(out.next).toContain('every time')
    expect(w.mbi.createVp).not.toHaveBeenCalled()
    expect(w.proofFetch).not.toHaveBeenCalled()
  })

  it('a yes answers that Tier 4 call only; the next call is asked again', async () => {
    const w = setup({ policyVc: true })
    const { consentId } = await prove(w, tier4(), PAY)
    expect(await prove(w, tier4(), PAY, { ownerConsent: { consentId, approved: true } })).toMatchObject({ x401Version: 2, tier: 4 })
    const next = tier4({ challengeId: 'ch-2', nonce: 'm'.repeat(43) })
    const again = await prove(w, next, PAY, { ownerConsent: { consentId, approved: true } })
    expect(again).toMatchObject({ status: 'OWNER_CONSENT_REQUIRED' })
    expect(again.consentId).not.toBe(consentId)
    expect(w.proofFetch).toHaveBeenCalledTimes(1)
  })

  it('asks one question for a Tier 4 call that also shares personal details', async () => {
    const withIdentity = card((z) => void ((z.tierSettings as Json).tier4 = (z.tierSettings as Json).tier3))
    const w = setup({ policyVc: true, identity: NATIONAL, card: withIdentity })
    const c = tier3({ tier: 4, destination: 'ACC-1' })
    const out = await prove(w, c, { ...BUY, tool: 'PayOut', destination: 'ACC-1' })
    expect(out.question).toBe(
      '"Insurance Claim Agent" asks your agent to run PayOut for 120.50 MYR to ACC-1. This kind of call needs your yes every time. ' +
        'It also asks to see your name, the country that issued your ID document and the type of your ID, from your National ID. Do you approve this call and sharing these details? (yes or no)',
    )
  })

  it.each<[string, Json]>([
    ['another destination', { ...PAY, destination: 'ACC-2' }],
    ['an amount', { ...PAY, amount: { value: '999.00', currency: 'MYR' } }],
    ['another tool', { ...PAY, tool: 'GetQuote' }],
  ])('a yes for a Tier 4 call, replayed with %s on the same challenge, is refused and nothing is sent', async (_, tampered) => {
    const w = setup({ policyVc: true })
    const { consentId } = await prove(w, tier4(), PAY)
    const err = await prove(w, tier4(), tampered, { ownerConsent: { consentId, approved: true } }).catch((e: unknown) => e)
    expect((err as { code?: string }).code ?? (err as Json).status).toBeDefined()
    expect((err as Json).x401Version).toBeUndefined()
    expect(w.mbi.createVp).not.toHaveBeenCalled()
    expect(w.proofFetch).not.toHaveBeenCalled()
  })

  it('binds the yes to the tool, amount and destination (approvalMaterial)', () => {
    const base = { tool: 'PayOut', tier: 4 as const, amount: { value: '120.50', currency: 'MYR' }, destination: 'ACC-1' }
    const variants = [base, { ...base, tool: 'PayOutFast' }, { ...base, destination: 'ACC-2' }, { ...base, amount: { value: '999.00', currency: 'MYR' } }, { tool: 'PayOut', tier: 4 as const }]
    expect(new Set(variants.map(approvalMaterial)).size).toBe(variants.length)
  })

  it('a no to a Tier 4 call stops with CALL_DECLINED', async () => {
    const w = setup({ policyVc: true })
    const err = await refusal(w, prove(w, tier4(), PAY, { ownerConsent: { consentId: 'x', approved: false } }))
    expect(err).toMatchObject({ code: 'CALL_DECLINED', next: 'stop' })
  })

  it('refuses a Tier 4 tool the owner did not enable before asking the owner', async () => {
    const w = setup({ policyVc: true, policyTools: off('tier4', 'PayOut') })
    const err = await refusal(w, prove(w, tier4(), PAY))
    expect(err.code).toBe('TOOL_NOT_ENABLED')
  })
})

describe('the Service Cert and the verified endpoints', () => {
  const CERT = ((published.card.zetrix as Json).serviceCert as Json).reference as string
  const prepare = (w: Wallet, input: Json = PREP) => w.tools.prepare_service_call(input as never) as Promise<Json>

  it("asks MBI about the service's own Service Cert before answering", async () => {
    const w = setup()
    await prove(w, challenge())
    expect(w.credentialStatus).toHaveBeenCalledWith({ id: CERT })
    const w2 = setup()
    await prepare(w2)
    expect(w2.credentialStatus).toHaveBeenCalledWith({ id: CERT })
  })

  it.each([
    ['revoked', { revoked: CERT }, 'stop', 'revoked'],
    ['cannot be checked', { unknown: CERT }, 'retry-later', 'could not be checked'],
    ['is not on the card', { card: card((z) => delete z.serviceCert) }, 'stop', 'no Service Cert'],
  ])('refuses to answer a service whose Service Cert %s, and sends nothing', async (_, o, next, words) => {
    const w = setup(o as Options)
    const err = await refusal(w, prove(w, challenge()))
    expect(err).toMatchObject({ code: 'SERVICE_CERT_INVALID', next })
    expect(err.message).toContain(words)
    await expect(prepare(setup(o as Options))).rejects.toMatchObject({ code: 'SERVICE_CERT_INVALID', next })
  })

  it("answers an older card with no endpoint list on its one endpoint's domain", async () => {
    const w = setup({ card: card((z) => delete z.verifiedEndpoints) })
    await prove(w, challenge())
    expect(w.proofFetch.mock.calls[0][0]).toBe(ENDPOINT)
    expect(await prepare(setup({ card: card((z) => delete z.verifiedEndpoints) }), { ...QUOTE, url: 'https://claims-agent.example.com/.well-known/agent-card.json' })).toMatchObject({
      sendOnlyTo: ['https://claims-agent.example.com/.well-known/agent-card.json'],
    })
  })

  it('answers nothing for a card whose endpoint list cannot be read', async () => {
    const bad = () => card((z) => (z.verifiedEndpoints = ['not a url']))
    const w = setup({ card: bad() })
    expect(await refusal(w, prove(w, challenge()))).toMatchObject({ code: 'PROOF_ENDPOINT_NOT_VERIFIED' })
    const err = await prepare(setup({ card: bad() }), { ...QUOTE, url: 'https://claims-agent.example.com/v1/claims' }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'ENDPOINT_NOT_VERIFIED', next: 'stop' })
  })

  it('checks the URL the agent is about to call against the list', async () => {
    const ok = await prepare(setup(), { ...QUOTE, url: 'https://Claims-Agent.example.com:443/v1/claims/?q=1' })
    expect(ok).toMatchObject({ tier: 0 })
    for (const url of ['https://claims-agent.example.com/v1/other', 'https://evil.example.com/v1/claims', 'http://claims-agent.example.com/v1/claims', 'not a url', 42]) {
      await expect(prepare(setup(), { ...QUOTE, url })).rejects.toMatchObject({ code: 'ENDPOINT_NOT_VERIFIED', next: 'stop' })
    }
  })
})
