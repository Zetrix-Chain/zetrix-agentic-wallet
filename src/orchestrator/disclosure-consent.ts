/**
 * Owner consent before prove_identity shares personal claims.
 *
 * A Verified credential carries claims about the owner as a person. Three of them are shared without asking, because they say
 * who the agent is and that its owner was checked, and nothing about the owner: the agent name, the evidence provider and the
 * owner-verified flag. Anything else the presentation would disclose (the owner's name, ID number, the assurance level, or a
 * claim the wallet does not know) needs the owner's yes first. Fail closed: a claim is personal unless it is one of the three.
 *
 * The yes is bound to one request, one service and one set of claims by a consent id, so a yes given for one request cannot be
 * replayed for another that asks for more.
 *
 * The owner's ID number is never shared without its ID type: a reveal list that holds the ID number gets
 * the type beside it, and a credential with no ID type is refused rather than presented with the number alone. The owner is asked
 * about the two as one item. create_verification_qr applies the same rule to the attributes it is asked to reveal.
 *
 * The mainnet Verified AI Birthcert carries no ID type yet, so on mainnet a request for the ID number is refused for now.
 */
import { createHash } from 'node:crypto'
import { dcqlToRevealAttributes, flattenLeafPaths, orderRevealPaths, resolveRevealPath } from '../clients/mbi-vp-adapter.js'
import { BASIC_DEFAULT_REVEAL, MAINNET_BASIC_DEFAULT_REVEAL, MAINNET_VERIFIED_DEFAULT_REVEAL, VERIFIED_DEFAULT_REVEAL } from '../default-reveal.js'
import { ProveRefusal } from './prove-refusal.js'

/** The default claims, shared without asking, on either network, for the Verified and the Basic credential. */
const SHARED_WITHOUT_ASKING: ReadonlySet<string> = new Set([
  ...VERIFIED_DEFAULT_REVEAL,
  ...MAINNET_VERIFIED_DEFAULT_REVEAL,
  ...BASIC_DEFAULT_REVEAL,
  ...MAINNET_BASIC_DEFAULT_REVEAL,
])

/**
 * How each claim is named to the owner: every claim of the Verified Agent Cert (testnet) and of the Verified AI Birthcert (mainnet).
 * A claim not listed is shown by its own name, so it is never hidden.
 */
const CLAIM_WORDS: Record<string, string> = {
  id: "your agent's ID",
  agentName: "your agent's name",
  agentPurpose: "your agent's purpose",
  ownerType: 'whether you are an individual or an organisation',
  ownerVerified: 'that your identity was verified',
  ownerConsent: 'that you agreed to be named as the owner',
  ownerName: 'your name',
  ownerId: 'your ID number',
  ownerIdType: 'the type of your ID',
  ownerPhoneNumber: 'your phone number',
  dob: 'your date of birth',
  countryOfOrigin: 'your country of origin',
  ownerReference: "your agent's wallet ID",
  evidenceProvider: 'who verified your identity',
  evidenceMethod: 'how your identity was checked',
  evidenceAssuranceLevel: 'the assurance level of your identity check',
  evidenceDate: 'the date your identity was checked',
  evidenceReference: 'the reference number of your identity check',
  additionalDetails: 'the additional details on your credential',
}

/** The ID number and its type, asked about as one item. */
const OWNER_ID_WITH_TYPE = 'your ID number with its ID type'

const OWNER_ID = 'ownerId'
const OWNER_ID_TYPE = 'ownerIdType'

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The reveal list the presentation is built with: the caller's own list when it passed one (it wins over the query), else what
 * the verifier's query asks for. Empty means every claim (MBI reads an empty list as "reveal all"). prove_identity passes this
 * list to the wallet itself, so what is built is what the owner was asked about.
 */
export function revealSetFor(opts: RevealOpts): string[] {
  return withOwnerIdType(opts.revealAttribute ?? dcqlToRevealAttributes(opts.credentialQuery, opts.vc), opts.vc, opts.network)
}

/** What a reveal list is built from. `network` (config.network) only picks the wording of an OWNER_ID_TYPE_MISSING refusal. */
export type RevealOpts = { credentialQuery: unknown; vc: unknown; revealAttribute?: string[]; network?: string }

const leafOf = (path: string): string => path.split('.').pop() ?? path

/** The credential's claims, as dotted leaf paths under `credentialSubject`. */
const leavesOf = (vc: unknown): string[] => flattenLeafPaths(isRecord(vc) ? vc.credentialSubject : undefined)

/** The credential's claims that `named` reveals: a claim named itself or under a named parent; every claim when `named` is empty. */
const coveredBy = (named: readonly string[], leaves: readonly string[]): string[] =>
  named.length === 0 ? [...leaves] : leaves.filter((leaf) => named.some((path) => leaf === path || leaf.startsWith(`${path}.`)))

/** Why an ID number without its type was refused, in words that fit the network: mainnet cannot issue a credential with the type yet. */
function ownerIdTypeMissing(network: string | undefined): ProveRefusal {
  const lead =
    "The owner's ID number was asked for, but this credential holds no ID type (ownerIdType), and the ID number is never shared without its type. " +
    'Nothing was presented. Tell the service OWNER_ID_TYPE_MISSING; '
  const tail = network?.includes('mainnet')
    ? 'the Verified AI Birthcert issued on mainnet carries no ID type yet, so the ID number is not shared on mainnet for now. Ask again without the ID number.'
    : 'the owner needs a Verified Agent Cert issued with the ID type.'
  return new ProveRefusal('OWNER_ID_TYPE_MISSING', lead + tail)
}

/**
 * The reveal list with the ID type beside every ID number it reveals. Each path is first read as the credential claim it names
 * (a bare `ownerId` is the full `verifiedAgentCert.ownerId`), the way the verifier's query is; a path that names nothing in the
 * credential is kept as it is (it reveals nothing of the credential, and disclosedClaims still asks about it). When anything was
 * added or resolved, the list is ordered as the credential signed its claims (the order MBI needs). An empty list (every claim)
 * stays empty. Throws OWNER_ID_TYPE_MISSING when the credential holds an ID number that would be revealed but no ID type beside it.
 */
export function withOwnerIdType(named: string[], vc: unknown, network?: string): string[] {
  const leaves = leavesOf(vc)
  const resolved = named.map((path) => resolveRevealPath(path, vc))
  const covered = coveredBy(resolved, leaves)
  const missing: string[] = []
  for (const idPath of covered.filter((leaf) => leafOf(leaf) === OWNER_ID)) {
    const typePath = `${idPath}Type`
    if (!leaves.includes(typePath)) throw ownerIdTypeMissing(network)
    if (!covered.includes(typePath)) missing.push(typePath)
  }
  const changed = missing.length > 0 || resolved.some((path, i) => path !== named[i])
  return changed ? orderRevealPaths([...resolved, ...missing], vc) : named
}

/**
 * The claims a presentation would disclose, as dotted leaf paths under `credentialSubject`. A path naming a parent (a whole
 * subtree, e.g. `verifiedAgentCert`) reveals every claim under it, so it is listed as those claims: the owner is asked about the
 * owner name and ID number it carries, not about a container name. An empty reveal list is every claim of the credential. A path
 * that matches nothing in the credential is kept as it is, and so needs a yes.
 */
export function disclosedClaims(opts: RevealOpts): string[] {
  const named = revealSetFor(opts)
  const leaves = leavesOf(opts.vc)
  if (named.length === 0) return leaves
  const out = new Set<string>()
  for (const path of named) {
    const under = leaves.filter((leaf) => leaf === path || leaf.startsWith(`${path}.`))
    for (const leaf of under.length > 0 ? under : [path]) out.add(leaf)
  }
  return [...out]
}

/** The disclosed claims that need the owner's yes: every one outside the default set. */
export function personalClaims(disclosed: readonly string[]): string[] {
  return disclosed.filter((path) => !SHARED_WITHOUT_ASKING.has(path))
}

/** Binds a yes to this request, this service and exactly these claims. */
export function consentIdFor(requestId: string, serviceName: string, claims: readonly string[]): string {
  const material = [requestId, serviceName, ...[...claims].sort()].join('\n')
  return createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 16)
}

/** The service name as it may be shown: one line, no quotes, at most 100 characters. Registered by the service, so not trusted as text. */
export function displayServiceName(name: string | undefined): string {
  const clean = (name ?? '').replace(/[\u0000-\u001f\u007f"`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100)
  return clean === '' ? 'An unnamed service' : clean
}

/** How one claim is named to the owner: plain words for a known claim, its own name for any other. */
export function claimWords(path: string): string {
  const leaf = leafOf(path)
  return CLAIM_WORDS[leaf] ?? leaf
}

/** The items the owner is asked about, in order: one per claim, except an ID number and its type, which are one item. */
function consentItems(claims: readonly string[]): string[] {
  const asked = new Set(claims)
  const items: string[] = []
  for (const path of claims) {
    const leaf = leafOf(path)
    if (leaf === OWNER_ID_TYPE && asked.has(path.slice(0, -'Type'.length))) continue
    items.push(leaf === OWNER_ID && asked.has(`${path}Type`) ? OWNER_ID_WITH_TYPE : claimWords(path))
  }
  return items
}

/** The question the agent puts to the owner, word for word. */
export function consentQuestion(serviceName: string, claims: readonly string[]): string {
  const words = consentItems(claims)
  const list = words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`
  return `"${displayServiceName(serviceName)}" asks to see ${list}. Do you want to share this? (yes or no)`
}
