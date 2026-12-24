/**
 * MbiVpAdapter — implements x401's `VcProofProvider` by driving MBI's `/v1/vp/ext/create` +
 * `/v1/vp/ext/submit` (with `includeVp: true`), keeping the Ed25519 signature in
 * Wallet BE:
 *
 *   1. POST /v1/vp/ext/create { vc, revealAttributes, rangeProof? }      → { blobId, blob(hex) }
 *   2. Ed25519-sign the hex `blob` via Wallet BE (injected `signHexBlob`) → { signBlob, publicKey }
 *   3. POST /v1/vp/ext/submit { blobId, signedBlob, publicKey, includeVp: true } → { id, vp }
 *   4. resolve the VC's *issuer* BBS+/Ed25519 keys (injected `resolveIssuerKeys`) for the
 *      OID4VP submit body — see `resolve-issuer-proof-keys.ts` for why.
 *
 * `/v1/vp/ext/*` accepts lightweight message-signing auth (no login/registration/subscription,
 * unlike the Zetrix BaaS the earlier VC-MCP-based adapter needed). The adapter passes its
 * `signMessage` to MbiClient, which signs each request with MBI's request-bound scheme
 * (`METHOD|PATH|sha256(body)|timestamp`) — one signature per call, never reused.
 *
 * The `ed25519PublicKey`/`bbsPublicKey` this returns are the VC's *issuer's* keys (resolved via
 * `resolveIssuerKeys`), not the holder's — confirmed against `openid4vp-verifier-be`'s
 * `VpCommonService.verifyCredentials`, which checks each VC's own issuer-signed proof(s) against
 * these two fields (its own DID-resolution fallback isn't implemented server-side). The holder's
 * Ed25519 key from `signHexBlob` above is a completely separate concern — it's what MBI's
 * `/vp/ext/submit` uses to verify *our* signature over the blob it gave us, unrelated to what the
 * OID4VP verifier checks.
 */

import type { VcProofProvider } from 'x401-zetrix-client'
import { MbiError, type MbiClient, type MbiVpCreateBody, type MbiVpMultiCreateBody, type MbiVpSingleCreateBody } from './mbi-client.js'
import type { PresentedNonceStore } from './presented-nonce-store.js'
import type { IssuerProofKeys } from './resolve-issuer-proof-keys.js'

/** Calls MBI's VP endpoints. Injectable so this is unit-testable without live HTTP. */
export type MbiVpCaller = Pick<MbiClient, 'createVp' | 'submitVp'>

/** Ed25519-signs a hex blob (→ Wallet BE `/sign-blob`). */
export type HexBlobSigner = (blobHex: string) => Promise<{ signBlob: string; publicKey: string }>

/** Ed25519-signs a UTF-8 message (→ Wallet BE `/sign-message`) — MBI's request-bound `/ext/` login. */
export type MessageSigner = (message: string) => Promise<{ signBlob: string; publicKey: string }>

/** Resolves the VC's issuer's BBS+/Ed25519 verification keys (via the ZID resolver). */
export type IssuerKeyResolver = (vc: unknown) => Promise<IssuerProofKeys>

/** One credential of a multi-credential presentation: the DCQL query id it answers, the VC, and the paths to reveal from it. */
export interface PresentedCredential {
  queryId: string
  vc: unknown
  revealAttribute: string[]
}

/** Per-request presentation inputs — supplied by the caller (the client holds the VC). */
export interface VcPresentInput {
  /**
   * Several credentials for one VP. With 2 or more entries this is used and `vc`, `revealAttribute` and `rangeProof` are ignored; with 0 or 1,
   * those fields are used as before.
   */
  credentials?: PresentedCredential[]
  vc: unknown
  /**
   * Dotted disclosure paths (explicit override). When set — including `[]` — it is used
   * verbatim. When omitted, the reveal set is derived from the challenge's DCQL
   * `credentialQuery` (see {@link dcqlToRevealAttributes}); a query naming no claims
   * falls back to `[]` = reveal everything. prove_identity, the only caller, always passes a
   * non-empty list (orchestrator/default-claims.ts), so it never relies on that fallback.
   */
  revealAttribute?: string[]
  rangeProof?: unknown
  /**
   * The VC's *issuer* BBS+/Ed25519 verification keys for the OID4VP submit body. When supplied,
   * it overrides {@link IssuerKeyResolver} — use it when the ZID resolver is unreachable
   * (e.g. behind a Cloudflare managed challenge for server-to-server calls) and the keys were
   * fetched out-of-band. When omitted, the injected resolver runs as before.
   */
  issuerKeys?: IssuerProofKeys
  /**
   * The origin of the verifier this wallet presents to (see x401-audience.ts), from the wallet's own configuration. Sent to MBI with the
   * verifier's nonce so both are written into what the holder signs. Left out when no usable verifier address is configured.
   */
  audience?: string
  /**
   * Whether the presentation is bound to the verifier's session at all: the nonce and audience sent to MBI, and each challenge answered once.
   * Default true; false is the `X401_BIND_PRESENTATION=false` setting.
   */
  bindSession?: boolean
}

/** Local structural guard — this package has no shared guards util. */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Depth-first search for the first property named `key`; returns its path from `obj`, or null. */
function findLeafPath(obj: unknown, key: string): string[] | null {
  if (!isRecord(obj)) return null
  for (const [k, v] of Object.entries(obj)) {
    if (k === key) return [k]
    const nested = findLeafPath(v, key)
    if (nested) return [k, ...nested]
  }
  return null
}

/**
 * The dotted path of every node (parent or leaf) under `obj`. A key with dots in it, such as the claim root
 * `verifiedAgentCert1.0.0`, is one step. A path listed twice is ambiguous: it names two different nodes.
 */
function nodePaths(obj: unknown, prefix = ''): string[] {
  if (!isRecord(obj)) return []
  return Object.entries(obj).flatMap(([k, v]) => [prefix + k, ...nodePaths(v, `${prefix}${k}.`)])
}

/**
 * The dotted path `segments` names in `subject`: itself when it is there, else the first property named by its last segment, else
 * itself unchanged. "There" is judged on the joined path, so a root with dots in it is found whether it came as one segment or
 * was split at its dots.
 */
function resolveSegments(subject: Record<string, unknown> | undefined, segments: string[]): string {
  const path = segments.join('.')
  if (!subject || nodePaths(subject).includes(path)) return path
  return findLeafPath(subject, segments[segments.length - 1])?.join('.') ?? path
}

/**
 * A caller's dotted reveal path read against the VC's `credentialSubject` the way a DCQL claim path is
 * (see dcqlToRevealAttributes): a bare name such as `ownerId` becomes the full path of the first property of
 * that name; a path that is already there, or that matches nothing, comes back unchanged.
 */
export function resolveRevealPath(path: string, vc?: unknown): string {
  const subject = isRecord(vc) && isRecord(vc.credentialSubject) ? vc.credentialSubject : undefined
  return resolveSegments(subject, path.split('.'))
}

/** Every leaf dotted path in `obj`, depth-first, in the object's own key order. */
export function flattenLeafPaths(obj: unknown, prefix: string[] = []): string[] {
  if (!isRecord(obj)) return prefix.length ? [prefix.join('.')] : []
  return Object.entries(obj).flatMap(([k, v]) => flattenLeafPaths(v, [...prefix, k]))
}

/**
 * Map an OID4VP DCQL `credentialQuery` to MBI dotted `revealAttributes`.
 *
 * The query is the verifier's `requirements`, echoed through the presentation definition
 * (`credential_query`) by the x401 client. Shape:
 *
 *   { credentials: [ { id?, format?, credentialTypes?, claims?: [ { path: string[] } ] } ] }
 *
 * MBI's `/vp/ext/create` `revealAttributes` are dotted paths **relative to `credentialSubject`,
 * walking into nested objects** (e.g. `agentIdentityCredential.agentName`). DCQL `claims[].path`,
 * however, may be either a full subject-relative path OR just a leaf claim name — the sandbox
 * sample uses leaf names (`["agentName"]`) while the Agent Identity Credential nests them under
 * `agentIdentityCredential`. To bridge both, when the presented `vc`
 * is supplied each DCQL path is resolved against `vc.credentialSubject`:
 *   1. if the path already walks to an existing node, it is used as-is (full-path passthrough);
 *   2. otherwise its leaf name is located by depth-first search and the discovered dotted path
 *      (relative to `credentialSubject`) is emitted (`agentName` → `agentIdentityCredential.agentName`);
 *   3. if neither resolves (or no `vc` given), the segments are joined verbatim.
 * Paths are collected across every credential and de-duplicated in first-seen order.
 *
 * The resolved paths are then reordered to match the field order MBI originally signed in
 * `vc.credentialSubject` (depth-first, the VC's own key order) rather than whatever order the
 * verifier's DCQL challenge happened to list its claims in. BBS+ is index-based: MBI's
 * `/vp/ext/create` builds the disclosed `credentialSubject` in the order `revealAttributes` is
 * given, so a challenge that lists claims out of the VC's signed order (e.g. `controllerName`
 * before `purpose`, when the VC signed `purpose` first) would otherwise produce a revealed object
 * whose field order doesn't match the signed one — observed to make the OID4VP verifier reject
 * the presentation outright. A path the VC doesn't contain (fallback verbatim-join case, or no
 * `vc` supplied at all) sorts after every resolved path, keeping its original relative order.
 *
 * Returns `[]` when the query names no claims — MBI reads that as "reveal all". So the result is never sent to MBI
 * as is: prove_identity puts the credential's default claims in its place (orchestrator/default-claims.ts).
 */
export function dcqlToRevealAttributes(credentialQuery: unknown, vc?: unknown): string[] {
  if (!isRecord(credentialQuery) || !Array.isArray(credentialQuery.credentials)) return []
  const subject = isRecord(vc) && isRecord(vc.credentialSubject) ? vc.credentialSubject : undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const cred of credentialQuery.credentials) {
    if (!isRecord(cred) || !Array.isArray(cred.claims)) continue
    for (const claim of cred.claims) {
      if (!isRecord(claim) || !Array.isArray(claim.path) || claim.path.length === 0) continue
      if (!claim.path.every((seg): seg is string => typeof seg === 'string')) continue
      const segments = claim.path as string[]
      const dotted = resolveSegments(subject, segments)
      if (!seen.has(dotted)) {
        seen.add(dotted)
        out.push(dotted)
      }
    }
  }
  return orderRevealPaths(out, vc)
}

/**
 * Reveal paths de-duplicated (first seen kept) and, when the VC carries a `credentialSubject`, ordered as the
 * VC signed its fields — the order MBI needs them in (see dcqlToRevealAttributes). A path the VC does not
 * contain sorts after every one it does, keeping its original relative order.
 */
export function orderRevealPaths(paths: string[], vc?: unknown): string[] {
  const unique = [...new Set(paths)]
  const subject = isRecord(vc) && isRecord(vc.credentialSubject) ? vc.credentialSubject : undefined
  if (!subject) return unique
  const canonicalIndex = new Map(flattenLeafPaths(subject).map((path, i) => [path, i]))
  return unique
    .map((path, i) => ({ path, key: canonicalIndex.get(path) ?? Number.MAX_SAFE_INTEGER, i }))
    .sort((a, b) => a.key - b.key || a.i - b.i)
    .map((entry) => entry.path)
}

/**
 * The attribute paths of the VC's `credentialSubject` that can be named for disclosure — names only, never values,
 * and without the subject's own `id`. Empty when there is no plain-object `credentialSubject`.
 */
export function revealablePaths(vc?: unknown): string[] {
  const subject = isRecord(vc) && isRecord(vc.credentialSubject) ? vc.credentialSubject : undefined
  if (!subject) return []
  return flattenLeafPaths(subject).filter((path) => path !== 'id')
}

/** True when one dotted path names two nodes of `obj`, which takes a key with a dot in it: `{"a.b": 1, a: {b: 2}}`. */
function hasAmbiguousPath(obj: unknown): boolean {
  const paths = nodePaths(obj)
  return new Set(paths).size !== paths.length
}

/**
 * The paths that are not a single attribute (a leaf) of the VC's `credentialSubject`: a typo, or a parent
 * such as `agentIdentityCredential` that would disclose a whole subtree.
 *
 * Returns `null` — "cannot tell", which is a different answer from `[]` ("all fine") — when the credential
 * cannot be judged: no plain-object `credentialSubject` (absent, an array, or the credential passed as a string
 * or null), or attribute names with dots in them that make one path mean two things. A caller that read
 * `null` as fine would let a parent path through.
 *
 * What counts as one attribute: a leaf of the plain-object tree. An array is one attribute, named whole (there
 * is no path by index), and an attribute whose value is an empty object has no leaf under it, so it cannot be
 * named.
 */
export function unresolvedRevealPaths(paths: string[], vc?: unknown): string[] | null {
  const subject = isRecord(vc) && isRecord(vc.credentialSubject) ? vc.credentialSubject : undefined
  if (!subject || hasAmbiguousPath(subject)) return null
  const leaves = new Set(flattenLeafPaths(subject))
  return paths.filter((path) => !leaves.has(path))
}

/** This wallet has already answered the challenge: a nonce is answered once. */
export class ChallengeAlreadyAnsweredError extends Error {
  constructor() {
    super('MbiVpAdapter: this challenge has already been answered, so it will not be answered again. Ask the resource for a new one.')
  }
}

/** A finished VP, and the credential whose issuer's keys an OID4VP verifier is given with it. */
interface SignedVp {
  vp: unknown
  issuerVc: unknown
}

export class MbiVpAdapter implements VcProofProvider {
  constructor(
    private readonly mbi: MbiVpCaller,
    private readonly signHexBlob: HexBlobSigner,
    private readonly signMessage: MessageSigner,
    private readonly resolveIssuerKeys: IssuerKeyResolver,
    private readonly present: VcPresentInput,
    /** The challenges already answered; when given, a nonce is answered once. Without it the adapter behaves as it always did. */
    private readonly answered?: PresentedNonceStore,
  ) {}

  async createVp(input: {
    credentialQuery: unknown
    nonce: string
    holderDid: string
  }): Promise<{ vp: unknown; ed25519PublicKey: string; bbsPublicKey: string; presentationSubmission: Record<string, unknown> }> {
    const { vp, issuerVc } = await this.signedVp(input)

    // 4. Issuer's BBS+/Ed25519 keys for the OID4VP submit body (see file docstring). A
    //    caller-supplied `issuerKeys` overrides the resolver — used when the ZID resolver is
    //    unreachable (Cloudflare-gated) and the keys were fetched out-of-band.
    const issuerKeys = this.present.issuerKeys ?? (await this.resolveIssuerKeys(issuerVc))

    // 5. DIF Presentation-Exchange submission the OID4VP verifier requires on submit
    // (`SubmitPresentationReqDto.presentation_submission` is `@NotNull`).
    // `createVp`'s input carries no presentation/definition id to correlate against,
    // but the verifier's own DcqlValidationService treats `descriptor_map` as only an optional
    // matching hint — it falls back to matching by the VC's own `id`, or by position, when empty
    // — so a minimal placeholder is sufficient. Session correlation itself is carried by the
    // top-level `presentation_id` field the SDK sends alongside this, not by these sub-fields.
    const presentationSubmission = { id: 'presentation', definition_id: 'presentation', descriptor_map: [] }

    return { vp, ed25519PublicKey: issuerKeys.ed25519PublicKey, bbsPublicKey: issuerKeys.bbsPublicKey, presentationSubmission }
  }

  /**
   * The VP alone, for a verifier that finds the issuers' keys itself (x401 v2). Same rules as createVp: the reveal list is never
   * empty and the nonce is answered once.
   */
  async createPresentation(nonce: string): Promise<unknown> {
    return (await this.signedVp({ credentialQuery: undefined, nonce })).vp
  }

  /** Steps 1 to 3: the VP, signed by the holder. */
  private async signedVp(input: { credentialQuery: unknown; nonce: string }): Promise<SignedVp> {
    // Reveal set: an explicit caller-supplied `revealAttribute` wins; otherwise derive minimal
    // disclosure from the verifier's DCQL query, resolving each claim path against the presented VC
    // so nested claims map to the right dotted path (`agentName` → `agentIdentityCredential.agentName`).
    // An empty list is never sent: MBI reads `[]` as "reveal all". prove_identity always
    // passes a non-empty list (the default claims when the query names none), so this only stops a
    // caller that forgot to.
    const multi = this.present.credentials && this.present.credentials.length >= 2 ? this.present.credentials : undefined
    if (multi) return this.createMultiVp(input, multi)
    const revealAttributes = this.present.revealAttribute ?? dcqlToRevealAttributes(input.credentialQuery, this.present.vc)
    if (revealAttributes.length === 0) {
      throw new Error('MbiVpAdapter: the reveal list is empty, which MBI reads as "reveal all", so nothing was presented. Name the claims to reveal.')
    }

    // A challenge is answered once. The claim is taken before anything is made and given back if the attempt fails before the holder has
    // signed anything: nothing exists for that nonce then, so the challenge may still be answered. After a signature it stays.
    const bind = this.present.bindSession !== false
    const answered = bind && input.nonce ? this.answered : undefined
    if (answered && !(await answered.claim(input.nonce))) {
      throw new ChallengeAlreadyAnsweredError()
    }
    let signing = false
    try {
      return await this.buildAndSign(input, revealAttributes, bind, () => {
        signing = true
      })
    } catch (e) {
      if (answered && !signing) await answered.release(input.nonce).catch(() => undefined)
      throw e
    }
  }

  /** Several credentials in one VP. Every refusal here comes before the nonce is claimed, so nothing is claimed or sent. */
  private async createMultiVp(input: { nonce: string }, credentials: PresentedCredential[]): Promise<SignedVp> {
    const audience = this.present.audience
    if (this.present.bindSession === false || !input.nonce || !audience) {
      throw new Error(
        "MbiVpAdapter: a VP of several credentials must be bound to the verifier's session (a nonce and the verifier's audience, with X401_BIND_PRESENTATION not false), so nothing was presented.",
      )
    }
    const body: MbiVpMultiCreateBody = {
      credentials: credentials.map((c) => ({ queryId: c.queryId, vc: c.vc, revealAttributes: orderRevealPaths(c.revealAttribute, c.vc) })),
      nonce: input.nonce,
      audience,
    }
    const empty = body.credentials.find((c) => c.revealAttributes.length === 0)
    if (empty) {
      throw new Error(`MbiVpAdapter: the reveal list for credential "${empty.queryId}" is empty, which MBI reads as "reveal all", so nothing was presented. Name the claims to reveal.`)
    }

    const answered = this.answered
    if (answered && !(await answered.claim(input.nonce))) {
      throw new ChallengeAlreadyAnsweredError()
    }
    let signing = false
    try {
      return await this.buildAndSign(
        input,
        [],
        true,
        () => {
          signing = true
        },
        body,
        credentials[0].vc,
      )
    } catch (e) {
      if (answered && !signing) await answered.release(input.nonce).catch(() => undefined)
      throw e
    }
  }

  /**
   * Create, sign and submit. `beforeSigning` is called just before the holder's key is asked to sign: from then on a signature may exist,
   * whatever the call returns, so the challenge counts as answered.
   */
  private async buildAndSign(
    input: { nonce: string },
    revealAttributes: string[],
    bind: boolean,
    beforeSigning: () => void,
    multiBody?: MbiVpMultiCreateBody,
    issuerVc: unknown = this.present.vc,
  ): Promise<SignedVp> {
    // 1. Derive the unsigned VP blob (BBS+ selective disclosure server-side, from the issuer's key). The verifier's nonce and audience go with
    //    it: MBI hands them to ms-credential, which writes them into the payload the holder signs in step 2.
    let createBody: MbiVpCreateBody
    if (multiBody) {
      createBody = multiBody
    } else {
      const single: MbiVpSingleCreateBody = { vc: this.present.vc, revealAttributes }
      if (this.present.rangeProof !== undefined) single.rangeProof = this.present.rangeProof
      if (bind && input.nonce) single.nonce = input.nonce
      if (bind && this.present.audience) single.audience = this.present.audience
      createBody = single
    }
    let created
    try {
      created = await this.mbi.createVp(createBody, this.signMessage)
    } catch (e) {
      if (multiBody && e instanceof MbiError && e.mbiStatus === 1002 && Array.isArray(e.details)) {
        const lines = (e.details as Array<{ queryId?: string; code?: string; message?: string }>).map((d) => [d.queryId, d.code].filter(Boolean).join(': ') + (d.message ? ` (${d.message})` : ''))
        throw new Error(`MbiVpAdapter: MBI refused the presentation of several credentials: ${lines.join('; ')}`, { cause: e })
      }
      throw e
    }
    if (multiBody && created.credentialCount !== undefined && created.credentialCount !== multiBody.credentials.length) {
      throw new Error(`MbiVpAdapter: the VP blob covers ${created.credentialCount} credentials but ${multiBody.credentials.length} were requested, so the blob does not match the request and was not signed.`)
    }

    const blobId = created.blobId
    const blob = created.blob
    if (!blobId || !blob) {
      throw new Error('MbiVpAdapter: /vp/ext/create did not return { blobId, blob }')
    }

    // 2. Holder Ed25519 signature over the hex blob — via Wallet BE (custody preserved). This key
    //    proves OUR signature to MBI; it is unrelated to the issuer keys resolved below.
    beforeSigning()
    const { signBlob, publicKey } = await this.signHexBlob(blob)

    // 3. Submit + get the finished VP back in the same call (no separate read-back).
    const submitted = await this.mbi.submitVp({ blobId, signedBlob: signBlob, publicKey, includeVp: true }, this.signMessage)
    if (!submitted.vp) {
      throw new Error('MbiVpAdapter: /vp/ext/submit did not return vp (includeVp not honored?)')
    }

    return { vp: submitted.vp, issuerVc }
  }
}
