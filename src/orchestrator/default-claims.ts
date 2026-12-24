/**
 * The reveal list prove_identity builds a proof with, when the verifier's query does not say what to reveal.
 *
 * MBI reads an empty reveal list as "reveal every claim". A query that names no claims (no credentials, empty claims, or claims
 * that all fail to resolve against the credential) would otherwise produce exactly that list, and disclose the owner's name and ID
 * number to a service that never asked for them. So such a request gets the default claims of the credential being presented
 * (see default-reveal.ts): enough to show who the agent is and that its owner was checked, and nothing about the owner as a person.
 * A credential with no default claims is refused rather than revealed whole.
 *
 * A query that names claims, and a caller's own non-empty revealAttribute, are used exactly as before.
 */
import { dcqlToRevealAttributes, flattenLeafPaths, orderRevealPaths } from '../clients/mbi-vp-adapter.js'
import { AGENT_CERT_TEMPLATES, claimsUnder } from '../agent-cert-templates.js'
import { defaultRevealFor, type VerifiableCredentialKind } from '../default-reveal.js'
import { isVerifiedAgentCert } from './present-credential.js'
import { ProveRefusal } from './prove-refusal.js'

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const leavesOf = (vc: unknown): string[] => flattenLeafPaths(isRecord(vc) ? vc.credentialSubject : undefined)

/** Which credential this is, read from its claim root; undefined for any credential the wallet has no default claims for. */
export function presentedCredentialKind(vc: unknown): VerifiableCredentialKind | undefined {
  if (isVerifiedAgentCert(vc)) return 'verified'
  return AGENT_CERT_TEMPLATES.some((t) => t.kind === 'basic' && claimsUnder(t, vc) !== undefined) ? 'basic' : undefined
}

/**
 * The default claims of `vc` that it actually holds, ordered as the credential signed them (the order MBI needs). The set
 * follows the credential's own claim root, not the network. Undefined when the kind
 * is unknown or the credential holds none of its default claims. `network` is kept for callers; it no longer decides the set.
 */
export function defaultClaimsFor(vc: unknown, _network?: string): string[] | undefined {
  const kind = presentedCredentialKind(vc)
  if (kind === undefined) return undefined
  const leaves = new Set(leavesOf(vc))
  const held = defaultRevealFor(kind, vc).filter((path) => leaves.has(path))
  return held.length > 0 ? orderRevealPaths(held, vc) : undefined
}

/** True when `path` names a claim of the credential, or a parent with claims under it. */
const resolves = (path: string, leaves: readonly string[]): boolean => leaves.some((leaf) => leaf === path || leaf.startsWith(`${path}.`))

const NO_DEFAULT_CLAIMS =
  "The service's request names no claims the wallet can find in this credential, and the wallet has no default claims for this " +
  'kind of credential, so it will not reveal every claim instead. Nothing was presented. Tell the service NO_DEFAULT_CLAIMS: ' +
  'it has to name the claims it needs.'

/**
 * The reveal list for a prove_identity proof; never empty.
 *
 * - A caller's own non-empty `revealAttribute` is returned as is. An empty one names nothing, so it is treated as not passed.
 * - Otherwise the claims the verifier's query names, resolved against the credential (dcqlToRevealAttributes).
 * - When that names nothing, or none of it resolves to a claim of the credential, the credential's default claims.
 *
 * Throws ProveRefusal NO_DEFAULT_CLAIMS when the default claims are needed and the credential has none.
 */
export function proofRevealList(opts: { credentialQuery: unknown; vc: unknown; revealAttribute?: string[]; network: string }): string[] {
  if (opts.revealAttribute !== undefined && opts.revealAttribute.length > 0) return opts.revealAttribute
  const named = dcqlToRevealAttributes(opts.credentialQuery, opts.vc)
  const leaves = leavesOf(opts.vc)
  // With the credential's claims out of view nothing can be judged, so a named list goes on as before.
  if (named.length > 0 && (leaves.length === 0 || named.some((path) => resolves(path, leaves)))) return named
  const defaults = defaultClaimsFor(opts.vc, opts.network)
  if (defaults === undefined) throw new ProveRefusal('NO_DEFAULT_CLAIMS', NO_DEFAULT_CLAIMS)
  return defaults
}
