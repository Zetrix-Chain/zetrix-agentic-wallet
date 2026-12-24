/**
 * prove_identity for x401 version 2, and the tool that gets a call ready for it.
 *
 * In version 2 the agent answers the service, not the verifier: the service sends a challenge, the wallet POSTs its answer to the
 * service's proof endpoint, and the service gives a token for the repeated call.
 *
 * WHICH SERVICE IS THE AGENT'S WORD, NEVER THE CHALLENGE'S. A service could pass on another service's challenge and use the answer
 * there. So the agent names the Registry entry it called, the wallet reads that entry's card itself, and a challenge naming any
 * other service is refused.
 *
 * NOTHING IS SENT BEFORE EVERY CHECK HAS PASSED, and the owner is asked only once nothing else can refuse the call.
 */
import {
  checkBeforeAnswer,
  parseProofRequestV2,
  proofRequestVersion,
  X401WalletError,
  X401WalletErrorCode,
  type CallAmount,
  type ProofRequestV2,
  type ServiceAnswerContext,
} from 'x401-zetrix-client'
import { ChallengeAlreadyAnsweredError } from '../clients/mbi-vp-adapter.js'
import { boundText } from '../clients/policy-vocabulary-client.js'
import type { IdentityPairStore, PairIdType } from '../clients/identity-pair-store.js'
import type { PolicyVcStore } from '../clients/policy-vc-store.js'
import { describeRegistryUnavailable, readRegistryEntry, type HttpGet } from '../clients/registry-client.js'
import type { VcCacheStore } from '../clients/vc-cache.js'
import type { ServiceProofClient } from '../service-proof-client.js'
import { chooseCredentials, type CredentialPlan, type CredentialSources } from './challenge-credentials.js'
import { statusForResult, type CredentialStatusChecker } from './credential-status.js'
import { consentIdFor, consentList, consentQuestion, displayServiceName } from './disclosure-consent.js'
import { approvalMaterial, approvalQuestion, callToApprove, checkPolicyBeforeSigning } from './pre-sign-checks.js'
import { ProveRefusal, type ProveNextStep, type ProveRefusalCode } from './prove-refusal.js'
import { checkEndpoint, checkServiceCert } from './service-trust.js'

export interface ProveServiceDeps {
  config: { holderDid: string; network: string }
  registry?: { baseUrl: string; get: HttpGet; timeoutMs?: number }
  serviceProof?: ServiceProofClient
  cache?: VcCacheStore
  identityPairs?: IdentityPairStore
  policyVcs?: PolicyVcStore
  credentialStatus?: CredentialStatusChecker
}

/** The call the agent made, as it gives it to prove_identity. Untrusted types: it comes from a tool call. */
export interface ServiceCallInput {
  service?: unknown
  tool?: unknown
  actionId?: unknown
  amount?: unknown
  destination?: unknown
}

export interface ServiceProofInput extends ServiceCallInput {
  proofRequest: string
  vc?: unknown
  revealAttribute?: unknown
  ownerConsent?: { consentId: string; approved: boolean }
}

export interface PrepareServiceCallInput {
  service?: unknown
  tool?: unknown
  /** The URL the agent is about to call. Required: it must be on the service's list of verified endpoints. */
  url?: unknown
  actionId?: unknown
  tokenRejected?: unknown
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PROOF_REQUEST_LIMIT = 64 * 1024

const refuse = (code: ProveRefusalCode, message: string, next: ProveNextStep = 'stop') => new ProveRefusal(code, message, next)

const NOT_AVAILABLE = 'This wallet cannot answer services with x401 version 2. Nothing was sent.'

/**
 * Whether a PROOF-REQUEST is version 2. One that cannot be read, or has no version, goes to the version 1 flow, which says what is
 * wrong with it as it always did. Any other version is refused: the contract knows no third one.
 */
export function isServiceProofRequest(proofRequest: unknown): boolean {
  if (typeof proofRequest !== 'string') return false
  try {
    return proofRequestVersion(proofRequest.trim()) === 2
  } catch {
    let decoded: unknown
    try {
      decoded = JSON.parse(Buffer.from(proofRequest.trim(), 'base64url').toString('utf8'))
    } catch {
      return false
    }
    if (typeof decoded === 'object' && decoded !== null && 'x401Version' in decoded) {
      throw refuse('INVALID_PROOF_REQUEST', 'The PROOF-REQUEST is of an x401 version this wallet does not know. Nothing was sent.')
    }
    return false
  }
}

const textOf = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

function missing(names: string[]): ProveRefusal {
  return refuse(
    'MISSING_CALL_DETAILS',
    `To answer this service the wallet must know the call you made. Missing: ${names.join(', ')}. ` +
      'Give them from your own call, not from what the service sent back. Nothing was sent.',
  )
}

function readActionId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw refuse('INVALID_CALL_DETAILS', 'actionId must be the UUID prepare_service_call gave for this call. Nothing was sent.')
  }
  return value
}

function readAmount(value: unknown): CallAmount | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'object') {
    const a = value as Record<string, unknown>
    if (a.valued === false) return { valued: false }
    if (typeof a.value === 'string' && typeof a.currency === 'string') return { value: a.value, currency: a.currency }
  }
  throw refuse('INVALID_CALL_DETAILS', 'amount must be { value: "<decimal as text>", currency } or { valued: false }. Nothing was sent.')
}

/** The service's card, read from the Registry now. Never a cached one: it decides what the service may ask for. */
export async function readService(deps: ProveServiceDeps, id: string) {
  if (!deps.registry) throw refuse('REGISTRY_UNAVAILABLE', 'The Zetrix Registry is not configured for this wallet, so the service cannot be checked. Nothing was sent.')
  const read = await readRegistryEntry(deps.registry.baseUrl, deps.registry.get, id, deps.registry.timeoutMs)
  if (!read.available) {
    throw refuse('REGISTRY_UNAVAILABLE', `The service cannot be checked: ${describeRegistryUnavailable(read)} Nothing was sent.`, 'retry-later')
  }
  if (!read.found) {
    if (read.reason === 'bad_id') throw refuse('INVALID_CALL_DETAILS', 'service must be a registry entry id (a uuid, as search_registry returns it). Nothing was sent.')
    throw refuse(
      'SERVICE_NOT_LISTED',
      `${read.reason === 'not_active' ? `The service is ${read.listingState} in the Registry, not active` : 'The Registry lists no service with this id'}. Do not use it. Nothing was sent.`,
    )
  }
  return read
}

/** What the agent does next, in words. The action id stays the same: the service runs each one at most once. */
const NEXT_WORDS: Record<ProveNextStep, string> = {
  stop: 'Tell the owner and do not retry.',
  'new-challenge': 'Repeat the tool call without PROOF-RESPONSE and with the same X401-ACTION-ID to get a new PROOF-REQUEST, then call prove_identity with that one.',
  'retry-later': 'Wait, then repeat the tool call without PROOF-RESPONSE and with the same X401-ACTION-ID, and answer the new PROOF-REQUEST.',
}

/** Where the client does not say what is next. After a failed VP or signature the challenge may be spent, so a new one is needed. */
const DEFAULT_NEXT: Partial<Record<X401WalletErrorCode, ProveNextStep>> = {
  [X401WalletErrorCode.VP_BUILD_FAILED]: 'retry-later',
  [X401WalletErrorCode.SIGN_FAILED]: 'retry-later',
}

const CODES: Partial<Record<X401WalletErrorCode, ProveRefusalCode>> = {
  // The wallet's own name for it, as in version 1.
  [X401WalletErrorCode.MALFORMED_PROOF_REQUEST]: 'INVALID_PROOF_REQUEST',
  [X401WalletErrorCode.SERVICE_NOT_LISTED]: 'SERVICE_NOT_LISTED',
  [X401WalletErrorCode.CLAIMS_OVER_CEILING]: 'CLAIMS_OVER_CEILING',
  [X401WalletErrorCode.PROOF_ENDPOINT_NOT_VERIFIED]: 'PROOF_ENDPOINT_NOT_VERIFIED',
  [X401WalletErrorCode.CHALLENGE_EXPIRED]: 'CHALLENGE_EXPIRED',
  [X401WalletErrorCode.PROOF_DENIED]: 'PROOF_DENIED',
  [X401WalletErrorCode.PROOF_POST_FAILED]: 'PROOF_POST_FAILED',
  [X401WalletErrorCode.VP_BUILD_FAILED]: 'VP_BUILD_FAILED',
  [X401WalletErrorCode.SIGN_FAILED]: 'SIGN_FAILED',
}

/** The cause in one short line. MBI's errors end with the whole reply body, which is for logs. */
const causeLine = (cause: unknown): string => (cause instanceof Error ? boundText(cause.message.split(' | full body:')[0], 300) : '')

/** One of the x401 client's errors as the wallet says it. Built from named parts only, so nothing the client holds can slip in. */
export function refusalOf(err: unknown): unknown {
  if (!(err instanceof X401WalletError)) return err
  if (err.cause instanceof ChallengeAlreadyAnsweredError) {
    return refuse('CHALLENGE_ALREADY_ANSWERED', `This challenge has already been answered, and the wallet answers each one once. ${NEXT_WORDS['new-challenge']}`, 'new-challenge')
  }
  const { info } = err
  const next = info?.next ?? DEFAULT_NEXT[err.code] ?? 'stop'
  // The client has already cut and cleaned what came from the service; it is quoted so it does not read as the wallet's own words.
  const message = boundText(err.message, 300)
  const said = info?.status !== undefined ? `The service answered ${info.status}: "${message}".` : `${message}.`
  const why =
    err.code === X401WalletErrorCode.VP_BUILD_FAILED || err.code === X401WalletErrorCode.SIGN_FAILED ? causeLine(err.cause) : ''
  const parts = [
    said,
    ...(why ? [`Reason: ${why}`] : []),
    ...(info?.serviceCode ? [`Code: ${info.serviceCode}${info.detail ? ` (${info.detail})` : ''}.`] : []),
    ...(info?.missingClaims?.length ? [`Claims: ${info.missingClaims.join(', ')}.`] : []),
    ...(info?.retryAfterSec !== undefined ? [`The service asks to wait ${info.retryAfterSec} seconds.`] : []),
    NEXT_WORDS[next],
  ]
  return refuse(CODES[err.code] ?? 'PROOF_POST_FAILED', parts.join(' '), next)
}

async function asRefusal<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    throw refusalOf(err)
  }
}

/**
 * The credentials to present, none of them revoked, and the status to report (the first one that is not active, else the first).
 * When a pair has a revoked credential the other pair is tried: the owner may have revoked one document and kept the other.
 */
async function chooseUnrevoked(req: ProofRequestV2, src: CredentialSources, now: Date, check: CredentialStatusChecker | undefined) {
  const skipped = new Set<PairIdType>()
  let refusal: ProveRefusal | undefined
  for (;;) {
    let plan: CredentialPlan
    try {
      plan = await chooseCredentials(req, src, now, skipped)
    } catch (err) {
      // Nothing else to present: the revoked one is the reason the owner needs to hear.
      throw refusal ?? err
    }
    if (!check) return { plan, status: undefined }
    const statuses = await Promise.all(plan.credentials.map((c) => check(c.vc)))
    const revoked = plan.credentials.find((_, i) => statuses[i].state === 'revoked')
    if (!revoked) return { plan, status: statuses.find((s) => s.state !== 'active') ?? statuses[0] }
    refusal ??= refuse('CREDENTIAL_REVOKED', `The issuer has revoked the ${revoked.label}, so nothing was sent. Tell the owner; a new one must be issued.`)
    if (plan.pair === undefined || revoked.queryId === 'policyVc') throw refusal
    skipped.add(plan.pair)
  }
}

/** Answers a version 2 PROOF-REQUEST. Returns the headers for the repeated call, or the question the owner must answer first. */
export async function proveToService(deps: ProveServiceDeps, input: ServiceProofInput) {
  const { serviceProof } = deps
  if (!serviceProof) throw refuse('INVALID_PROOF_REQUEST', NOT_AVAILABLE)
  const proofRequest = input.proofRequest.trim()
  if (proofRequest.length > PROOF_REQUEST_LIMIT) throw refuse('INVALID_PROOF_REQUEST', 'The PROOF-REQUEST is too large. Nothing was sent.')
  if (input.vc !== undefined || input.revealAttribute !== undefined) {
    throw refuse('INVALID_CALL_DETAILS', 'This service uses x401 version 2: the wallet chooses the credentials and the claims itself. Call again without vc and revealAttribute. Nothing was sent.')
  }

  // 1. The call, in the agent's own words. The challenge only says which parts this tier needs.
  const req: ProofRequestV2 = await asRefusal(() => parseProofRequestV2(proofRequest))
  const service = textOf(input.service)
  const tool = textOf(input.tool)
  const actionId = readActionId(input.actionId)
  const amount = readAmount(input.amount)
  const destination = textOf(input.destination)
  const lacks = [
    ...(service === undefined ? ['service (the registry entry id)'] : []),
    ...(tool === undefined ? ['tool'] : []),
    ...(req.tier > 0 && actionId === undefined ? ['actionId'] : []),
    ...(req.tier >= 3 && req.amount !== null && amount === undefined ? ['amount'] : []),
    ...(req.tier === 4 && req.destination !== null && destination === undefined ? ['destination'] : []),
  ]
  if (service === undefined || tool === undefined || lacks.length > 0) throw missing(lacks)

  // 2. The service's own card, and the challenge against it.
  const { entry, agentCard, rawCard, policy } = await readService(deps, service)
  // The wallet's list: an older card's one endpoint when it has none, nothing when it cannot be read.
  const verifiedEndpoints = agentCard.verifiedEndpoints ?? []
  const ctx: ServiceAnswerContext = {
    holderDid: deps.config.holderDid,
    serviceDid: entry.didZid,
    serviceCard: rawCard,
    tool,
    verifiedEndpoints,
    ...(actionId !== undefined
      ? { call: { actionId, ...(amount !== undefined ? { amount } : {}), ...(destination !== undefined ? { destination } : {}) } }
      : {}),
  }
  await asRefusal(() =>
    checkBeforeAnswer(req, {
      verifiedEndpoints,
      serviceDid: ctx.serviceDid,
      card: { card: rawCard, tool },
      call: ctx.call,
      now: serviceProof.now(),
    }),
  )
  // 2b. What the owner's PolicyVC allows: held and in date, the tool enabled, its settings set.
  await checkPolicyBeforeSigning({ tier: req.tier, tool, policy, serviceDid: ctx.serviceDid, policyVcs: deps.policyVcs, now: new Date(serviceProof.now()) })

  // 2b. The service's Service Cert, not revoked. Last of the service checks: it is the one that asks MBI.
  await checkServiceCert(entry, deps.credentialStatus)

  // 3. Every credential it lists, held, in date and not revoked.
  const sources = { cache: deps.cache, identityPairs: deps.identityPairs, policyVcs: deps.policyVcs }
  const { plan, status } = await chooseUnrevoked(req, sources, new Date(serviceProof.now()), deps.credentialStatus)

  // 4. The owner. The name shown is the Registry's, not the one in the challenge.
  const name = displayServiceName(entry.name)
  // A Tier 4 call is asked every time: the yes is bound to this challenge, so it never carries over to another call.
  const approve = callToApprove(req.tier, { tool, amount, destination })
  if (input.ownerConsent?.approved === false) {
    if (approve) throw refuse('CALL_DECLINED', `The owner said no to this call to ${name}, so nothing was sent. Do not call the tool again.`)
    throw refuse('DISCLOSURE_DECLINED', `The owner declined to share these details with ${name}, so nothing was sent. Do not call the tool again.`)
  }
  if (plan.personal.length > 0 || approve) {
    // The hash covers the whole challenge, so a yes does not carry over to a changed one under the same id.
    const consentId = consentIdFor(`${req.challengeId}\n${req.challengeHash}${approve ? `\n${approvalMaterial(approve)}` : ''}`, ctx.serviceDid, plan.personal)
    if (input.ownerConsent?.approved !== true || input.ownerConsent.consentId !== consentId) {
      const sharing = plan.personal.length > 0 ? consentList(plan.personal, plan.pair) : undefined
      return {
        status: 'OWNER_CONSENT_REQUIRED' as const,
        service: name,
        question: approve ? approvalQuestion(name, approve, sharing) : consentQuestion(name, plan.personal, plan.pair),
        consentId,
        ...(approve ? { callToApprove: approve } : {}),
        personalClaims: plan.personal,
        sharedWithoutAsking: plan.shared,
        next:
          'Nothing was shared. Ask the owner the question above in chat, word for word, and wait for their answer; do not answer for them. ' +
          'Then call prove_identity again with the same inputs and ownerConsent {consentId, approved: true or false}. ' +
          (approve ? 'A Tier 4 call needs the owner\'s yes every time: never reuse an earlier answer. ' : '') +
          'The request expires a few minutes after the service sent it.',
      }
    }
  }

  // 5. The VP, the signature and the POST. The client repeats its checks first.
  const proof = await asRefusal(() => serviceProof.answer(proofRequest, ctx, plan.credentials))
  return {
    x401Version: 2 as const,
    service: name,
    challengeId: proof.challengeId,
    tier: proof.tier,
    expiresIn: proof.expiresIn,
    headers: proof.headers,
    presented: plan.credentials.map((c) => c.label),
    ...(status ? { credentialStatus: statusForResult(status) } : {}),
    next:
      `Repeat the SAME tool call now, with the same inputs${actionId === undefined ? ' and the same X401-ACTION-ID you sent before' : ''}, and put every header in \`headers\` on it. ` +
      `The proof is good for ${proof.expiresIn} seconds${proof.tier === 0 ? ", for this service's Tier 0 tools" : ' and for this one call'}. ` +
      'Send these headers to this service only, and do not show them to anyone.',
  }
}

/**
 * The headers a call to a service starts with: an action id, and the Tier 0 proof already held for that service, if any.
 * `tokenRejected` is how the agent says the service refused that proof, so it is dropped instead of being sent again.
 */
export async function prepareServiceCall(deps: ProveServiceDeps, input: PrepareServiceCallInput) {
  const { serviceProof } = deps
  if (!serviceProof) throw refuse('INVALID_CALL_DETAILS', NOT_AVAILABLE)
  const service = textOf(input.service)
  const tool = textOf(input.tool)
  const given = readActionId(input.actionId)
  const rejected = input.tokenRejected === true
  const lacks = [
    ...(service === undefined ? ['service (the registry entry id)'] : []),
    ...(tool === undefined ? ['tool'] : []),
    ...(input.url === undefined || input.url === null || input.url === '' ? ['url (the URL you are about to call)'] : []),
    ...(rejected && given === undefined ? ['actionId (of the call the service refused)'] : []),
  ]
  if (service === undefined || tool === undefined || lacks.length > 0) throw missing(lacks)

  const { entry, agentCard, policy } = await readService(deps, service)
  const tier = policy?.ok ? policy.policy.tools.find((t) => t.tool === tool)?.tier : undefined
  if (tier === undefined) throw refuse('SERVICE_NOT_LISTED', "The service's card does not list this tool, so it must not be called. Check the name with get_registry_entry. Nothing was sent.")
  if (tier === 'recovery') throw refuse('SERVICE_NOT_LISTED', 'This is a recovery tool, which only the owner may use. Nothing was sent.')
  checkEndpoint(entry, input.url, agentCard.verifiedEndpoints)
  await checkServiceCert(entry, deps.credentialStatus)

  // Only a Tier 0 tool takes the kept proof, so only there can it be the one that was refused.
  if (tier === '0' && rejected) serviceProof.dropCached(entry.didZid)
  const cached = tier === '0' ? serviceProof.cachedHeaders(entry.didZid) : undefined
  const actionId = given ?? serviceProof.newActionId()
  return {
    service: displayServiceName(entry.name),
    tool,
    tier: Number(tier),
    actionId,
    headers: { 'X401-ACTION-ID': actionId, ...cached },
    sendOnlyTo: agentCard.verifiedEndpoints,
    next:
      'Put every header in `headers` on the tool call, and send them only to a URL in `sendOnlyTo`. Keep the actionId: a repeat of this call uses the same one, a new call needs a new one. ' +
      'If the service answers 401 with a PROOF-REQUEST header, call prove_identity with it and this service, tool and actionId. ' +
      'If it answers 401 with code PROOF_TOKEN_INVALID, call prepare_service_call again with the same service, tool and actionId and tokenRejected true.',
  }
}
