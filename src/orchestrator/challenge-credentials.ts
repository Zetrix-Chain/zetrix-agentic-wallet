/**
 * Which credentials answer an x401 v2 challenge, and which of their claims are shown.
 *
 * The rules are the verification gateway's: it refuses a presentation that shows too little and one that shows too much, so each
 * credential gets an exact list of claims.
 *
 * A cert is found by the template id the challenge names, and an Identity VC only through the cert it was issued with: the
 * gateway refuses any other combination. Claims are read under whatever root the credential has (see claim-root.ts),
 * except a legacy AI Birthcert, which is no longer accepted.
 */
import type { ProofRequestV2 } from 'x401-zetrix-client'
import { isLegacyAiBirthcert } from '../agent-cert-templates.js'
import { orderRevealPaths, type PresentedCredential } from '../clients/mbi-vp-adapter.js'
import { claimRootOf, type HeldClaims } from '../claim-root.js'
import { IdentityPairStoreError, idTypeOf, type IdentityPair, type IdentityPairStore, type PairIdType } from '../clients/identity-pair-store.js'
import { PolicyVcStoreError, type PolicyVcStore } from '../clients/policy-vc-store.js'
import { extractValidUntil, isVcValid, type VcCacheStore } from '../clients/vc-cache.js'
import { ProveRefusal } from './prove-refusal.js'
import { aiBirthcertRetiredProveMessage, findHeldAiBirthcert } from '../retired-ai-birthcert.js'

/** Always shown by a Verified Agent Cert, whatever the challenge names; the gateway refuses one that shows fewer. */
const VERIFIED_CERT_CLAIMS: readonly string[] = ['agentName', 'ownerVerified', 'evidenceProvider', 'evidenceAssuranceLevel', 'evidenceDate']
const BASIC_CERT_CLAIMS: readonly string[] = ['agentName']
/** What the gateway's PolicyVC check reads, besides the terms of the challenge's tier. */
const POLICY_VC_CLAIMS: readonly string[] = ['ownerDid', 'serviceDid', 'templateId', 'serviceVersion']

/** Claim names and template ids come from the service and can reach the agent in a message. */
const CLAIM_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const TEMPLATE_ID = /^did:zid:[0-9a-fA-F]{64}$/
/** The nonce goes to MBI and is what the wallet remembers the challenge by. */
const NONCE = /^[\x21-\x7e]{16,512}$/

export type CertLevel = 'verified' | 'basic'

export interface ChosenCredential extends PresentedCredential {
  queryId: 'agentCert' | 'identityVc' | 'policyVc'
  /** How a refusal names it. */
  label: string
}

export interface CredentialPlan {
  credentials: ChosenCredential[]
  /** Shown without asking, as `<credential>.<claim>`. */
  shared: string[]
  /** The Identity VC claims that need the owner's yes, as `identityVc.<claim>`. */
  personal: string[]
  /** The pair the Agent Cert is from, when it is from one. */
  pair?: PairIdType
}

export interface CredentialSources {
  /** The Basic Agent Cert, and a Verified one that came without an Identity VC. */
  cache?: VcCacheStore
  identityPairs?: IdentityPairStore
  policyVcs?: PolicyVcStore
}

type Json = Record<string, unknown>
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const records = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isRecord) : [])
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const textOf = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)

const invalid = (why: string) => new ProveRefusal('INVALID_PROOF_REQUEST', `The service's challenge cannot be answered: ${why}. Nothing was sent.`, 'stop')
const refuse = (code: ProveRefusal['code'], message: string) => new ProveRefusal(code, message, 'stop')

/** A held claim is one plain value: a path to an object would reveal everything under it. */
const holds = (c: HeldClaims, name: string): boolean =>
  Object.hasOwn(c.claims, name) && ['string', 'number', 'boolean'].includes(typeof c.claims[name])

/** The ownerDid's reveal path: under the claims, or beside them. The gateway reads either, and never matches one it cannot see. */
function ownerDidPath(c: HeldClaims): string[] {
  if (holds(c, 'ownerDid')) return [`${c.root}.ownerDid`]
  return textOf(c.subject.ownerDid) ? ['ownerDid'] : []
}

/** The reveal paths of the named claims the credential holds, in the order it signed them. */
const revealPaths = (vc: unknown, c: HeldClaims, names: readonly string[], more: string[] = []): string[] =>
  orderRevealPaths([...names.filter((n) => holds(c, n)).map((n) => `${c.root}.${n}`), ...more], vc)

const unreadable = (label: string) =>
  refuse('CREDENTIAL_UNREADABLE', `The wallet cannot find the claims this service needs in the ${label} it holds, so nothing was sent. Tell the owner; it may need to be issued again.`)

interface CertChoice {
  level: CertLevel
  label: string
  vc: unknown
  claims: HeldClaims
  pair?: IdentityPair
}

async function heldPairs(src: CredentialSources): Promise<IdentityPair[]> {
  try {
    return (await src.identityPairs?.list()) ?? []
  } catch (err) {
    if (err instanceof IdentityPairStoreError) throw refuse('CREDENTIAL_UNREADABLE', `${err.message} Nothing was sent. Tell the owner.`)
    throw err
  }
}

/**
 * The usable Agent Certs of the best level the challenge accepts, never empty: the Verified ones when any is held, else (Tier 0
 * only) the Basic one. `revoked` names the pairs whose cert or Identity VC turned out to be revoked. Once there is one, Basic is no
 * longer an answer: the owner must learn that their cert was revoked.
 */
async function usableAgentCerts(req: ProofRequestV2, withIdentity: boolean, src: CredentialSources, now: Date, revoked: ReadonlySet<PairIdType>): Promise<CertChoice[]> {
  const entries = records(req.challenge.credentials).filter((c) => c.type === 'agentCert')
  if (entries.length !== 1) throw invalid('it must ask for exactly one Agent Cert')
  const accepted = records(entries[0].accepted)
  const idIssuers = strings(entries[0].acceptedIdIssuers)
  // A Basic one says nothing about the owner, so it is for Tier 0 only, and never goes with an Identity VC.
  const levels: CertLevel[] = req.tier === 0 && !withIdentity && revoked.size === 0 ? ['verified', 'basic'] : ['verified']
  const usable = levels.filter((level) => accepted.some((a) => a.level === level))
  if (usable.length === 0) throw invalid('this call needs a Verified Agent Cert and the challenge does not accept one')

  const pairs = usable.includes('verified') ? await heldPairs(src) : []
  const wanted: string[] = []
  let expired: string | undefined
  let broken: string | undefined
  let wrongIssuer = false
  for (const level of usable) {
    const label = level === 'verified' ? 'Verified Agent Cert' : 'Basic Agent Cert'
    const found: CertChoice[] = []
    for (const { templateId } of accepted.filter((a) => a.level === level)) {
      if (typeof templateId !== 'string' || !TEMPLATE_ID.test(templateId)) throw invalid('it names no usable Agent Cert template')
      wanted.push(`${label} (template ${templateId})`)
      const ofTemplate = level === 'verified' ? pairs.filter((p) => p.agentCert.templateId === templateId) : []
      const cached = await src.cache?.get(templateId)
      const copies: Array<{ vc: unknown; validUntil?: string; pair?: IdentityPair }> = [
        ...ofTemplate.filter((p) => !revoked.has(p.idType)).map((pair) => ({ ...pair.agentCert, pair })),
        // The cache can hold the cert of a pair as well: the pair's copy is the one that knows its Identity VC.
        ...(cached && !ofTemplate.some((p) => p.agentCert.vcId === cached.vcId) ? [cached] : []),
      ]
      for (const copy of copies) {
        // A legacy AI Birthcert is no longer accepted, whatever template the service names.
        if (isLegacyAiBirthcert(copy.vc)) continue
        if (!isVcValid(copy, now)) {
          expired ??= label
          continue
        }
        const claims = claimRootOf(copy.vc)
        // The gateway reads the level from the claims, not from the template.
        if (!claims || !holds(claims, 'agentName') || (level === 'verified' && claims.claims.ownerVerified !== 'true')) {
          broken ??= label
          continue
        }
        if (level === 'verified' && !idIssuers.includes(textOf(claims.claims.evidenceProvider)?.toLowerCase() ?? '')) {
          wrongIssuer = true
          continue
        }
        found.push({ level, label, vc: copy.vc, claims, ...(copy.pair ? { pair: copy.pair } : {}) })
      }
    }
    if (found.length > 0) return found
  }
  if (wrongIssuer) {
    throw refuse('ID_ISSUER_NOT_ACCEPTED', 'The service does not accept the company that checked the owner for the Verified Agent Cert held, so nothing was sent. Tell the owner.')
  }
  if (expired) throw refuse('CREDENTIAL_EXPIRED', `The held ${expired} has expired, so nothing was sent. Renew it, then call the tool again.`)
  if (broken) throw unreadable(broken)
  if (await findHeldAiBirthcert(src.cache, 'verified')) throw refuse('AI_BIRTHCERT_RETIRED', aiBirthcertRetiredProveMessage('held'))
  throw refuse('CREDENTIAL_NOT_HELD', `The service accepts: ${wanted.join(' or ')}. The wallet holds none, so nothing was sent. Get one first, then call the tool again.`)
}

/** An Identity VC of an accepted type and country holding every claim asked for, with the cert it was issued with. */
function choosePair(entry: Json, names: string[], certs: CertChoice[], now: Date): { cert: CertChoice; vc: unknown; claims: HeldClaims } {
  const anyCountry = entry.issuingCountries === 'any' || entry.issuingCountries === 'ANY'
  const countries = strings(entry.issuingCountries)
  let expired = false
  let lacking: string[] | undefined
  for (const idType of strings(entry.idTypes)) {
    const type = idTypeOf(idType)
    for (const cert of certs) {
      if (!cert.pair || cert.pair.idType !== type) continue
      const { vc, validUntil } = cert.pair.identityVc
      const claims = claimRootOf(vc)
      if (!claims) continue
      if (!anyCountry && !countries.includes(textOf(claims.claims.issuingCountry) ?? '')) continue
      if (!isVcValid({ validUntil }, now)) {
        expired = true
        continue
      }
      const lacks = names.filter((n) => !holds(claims, n))
      if (lacks.length > 0) {
        lacking ??= lacks
        continue
      }
      return { cert, vc, claims }
    }
  }
  if (lacking) throw refuse('CLAIMS_NOT_HELD', `The held Identity VC does not have every claim the service asks for (missing: ${lacking.join(', ')}), so nothing was sent. Tell the owner.`)
  if (expired) throw refuse('CREDENTIAL_EXPIRED', 'The held Identity VC has expired, so nothing was sent. The owner must get a new one.')
  throw refuse('IDENTITY_VC_NOT_HELD', 'This service needs an Identity VC (National ID or Passport) issued with the Agent Cert, and the wallet holds none that it accepts, so nothing was sent. Tell the owner.')
}

/** The PolicyVC the owner issued for this service. */
async function choosePolicyVc(req: ProofRequestV2, names: string[], src: CredentialSources, now: Date) {
  let held
  try {
    held = (await src.policyVcs?.findHeld(req.serviceDid))?.held
  } catch (err) {
    if (err instanceof PolicyVcStoreError) throw refuse('CREDENTIAL_UNREADABLE', `${err.message} Nothing was sent. Tell the owner.`)
    throw err
  }
  if (!held) {
    throw refuse('POLICY_VC_NOT_HELD', 'This call needs a PolicyVC for the service, and the owner has not set one up, so nothing was sent. Show the owner get_service_policy and let them choose with set_service_policy.')
  }
  if (!isVcValid(held, now) || !isVcValid({ validUntil: extractValidUntil(held.vc) }, now)) {
    throw refuse('CREDENTIAL_EXPIRED', 'The PolicyVC for this service has expired, so nothing was sent. Ask the owner to set the permissions again with set_service_policy.')
  }
  const claims = claimRootOf(held.vc)
  if (!claims || !names.every((n) => holds(claims, n))) throw unreadable('PolicyVC')
  return { vc: held.vc, claims }
}

/**
 * Chooses every credential the challenge lists, or refuses with a code: never some of them. Reads only what the wallet holds.
 * `req` must already have passed the client's checks against the service card.
 */
export async function chooseCredentials(req: ProofRequestV2, src: CredentialSources, now: Date, revoked: ReadonlySet<PairIdType> = new Set()): Promise<CredentialPlan> {
  const { challenge } = req
  if (typeof challenge.nonce !== 'string' || !NONCE.test(challenge.nonce)) throw invalid('it has no usable nonce')
  if (challenge.ageCheck !== null && challenge.ageCheck !== undefined) {
    throw refuse('AGE_CHECK_NOT_SUPPORTED', "This service asks for a proof of the owner's age, which this wallet cannot make yet, so nothing was sent. Tell the owner.")
  }
  const listed = records(challenge.credentials)
  const identity = listed.filter((c) => c.type === 'identityVc')
  const policy = listed.filter((c) => c.type === 'policyVc')
  if (identity.length > 1 || policy.length > 1) throw invalid('it asks for the same kind of credential twice')
  const asked = strings(challenge.requestedClaims)
  if (asked.some((c) => !CLAIM_NAME.test(c))) throw invalid('it asks for something that is not a claim name')

  const certs = await usableAgentCerts(req, identity.length > 0, src, now, revoked)
  // The gateway always wants ownerIdType. It is about the owner, so it is asked about with the rest.
  const idNames = [...new Set([...asked.filter((c) => !VERIFIED_CERT_CLAIMS.includes(c)), 'ownerIdType'])]
  const id = identity.length > 0 ? choosePair(identity[0], idNames, certs, now) : undefined
  const cert = id?.cert ?? certs[0]
  const verified = cert.level === 'verified'
  // The id pairs the cert with its Identity VC. It also tells which ID type the owner used, so it is shown only for that.
  const certNames = [...(verified ? VERIFIED_CERT_CLAIMS : BASIC_CERT_CLAIMS), ...(id ? ['id'] : [])]
  const certOwner = verified ? ownerDidPath(cert.claims) : []
  const credentials: ChosenCredential[] = [
    { queryId: 'agentCert', label: cert.label, vc: cert.vc, revealAttribute: revealPaths(cert.vc, cert.claims, certNames, certOwner) },
  ]
  const shared = [...certNames.filter((n) => holds(cert.claims, n)), ...(certOwner.length > 0 ? ['ownerDid'] : [])].map((n) => `agentCert.${n}`)

  let personal: string[] = []
  if (id) {
    credentials.push({ queryId: 'identityVc', label: 'Identity VC', vc: id.vc, revealAttribute: revealPaths(id.vc, id.claims, [...idNames, 'id'], ownerDidPath(id.claims)) })
    personal = idNames.map((n) => `identityVc.${n}`)
  }
  if (policy.length > 0) {
    const names = [...POLICY_VC_CLAIMS, `tier${req.tier}`]
    const p = await choosePolicyVc(req, names, src, now)
    credentials.push({ queryId: 'policyVc', label: 'PolicyVC', vc: p.vc, revealAttribute: revealPaths(p.vc, p.claims, names) })
    shared.push(...names.map((n) => `policyVc.${n}`))
  }
  return { credentials, shared, personal, ...(cert.pair ? { pair: cert.pair.idType } : {}) }
}
