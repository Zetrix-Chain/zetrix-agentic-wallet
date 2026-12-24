import { ProveRefusal } from './prove-refusal.js'
import { dcqlToRevealAttributes, flattenLeafPaths } from '../clients/mbi-vp-adapter.js'

export interface DcqlEntry {
  id: string
  [k: string]: unknown
}

const MAX_REQUIRED_ENTRIES = 5

function invalid(message: string): ProveRefusal {
  return new ProveRefusal('INVALID_PROOF_REQUEST', message)
}

/**
 * Decides which DCQL credential entries a verifier's query requires in one presentation. Without `credential_sets`
 * every entry is required; with it, each set whose `required !== false` contributes its first option whose ids all
 * pass `canAnswer`. Returns `{ entries: [] }` when the query carries no `credentials` array (the caller falls back to
 * single-credential selection), or `{ missing }` naming the ids of the first option of a required set nobody can answer.
 */
export function requiredEntries(
  query: unknown,
  canAnswer: (entry: DcqlEntry) => boolean,
): { entries: DcqlEntry[] } | { missing: string[] } {
  if (typeof query !== 'object' || query === null || !('credentials' in query)) return { entries: [] }
  const { credentials, credential_sets: sets } = query as { credentials: unknown; credential_sets?: unknown }
  if (!Array.isArray(credentials)) throw invalid('The proof request\'s "credentials" must be an array.')

  const byId = new Map<string, DcqlEntry>()
  for (const raw of credentials) {
    const id = (raw as { id?: unknown } | null)?.id
    if (typeof id !== 'string' || id === '') throw invalid('Every credential in the proof request needs a string "id".')
    if (byId.has(id)) throw invalid(`The proof request repeats the credential id "${id}".`)
    byId.set(id, raw as DcqlEntry)
  }

  let chosen: Set<string>
  if (sets === undefined || sets === null) {
    chosen = new Set(byId.keys())
  } else {
    if (!Array.isArray(sets)) throw invalid('The proof request\'s "credential_sets" must be an array.')
    chosen = new Set()
    for (const set of sets) {
      const options = (set as { options?: unknown } | null)?.options
      if (!Array.isArray(options) || options.some((o) => !Array.isArray(o) || o.some((i) => !byId.has(i as string)))) {
        throw invalid('Each credential_sets option must be a list of ids from the proof request\'s credentials.')
      }
      if ((set as { required?: unknown }).required === false) continue
      const ok = (options as string[][]).find((o) => o.every((i) => canAnswer(byId.get(i)!)))
      if (ok) {
        ok.forEach((i) => chosen.add(i))
      } else {
        const first = (options as string[][])[0] ?? []
        return { missing: first.filter((i) => !canAnswer(byId.get(i)!)) }
      }
    }
  }

  if (chosen.size > MAX_REQUIRED_ENTRIES) {
    throw invalid(`The proof request requires ${chosen.size} credentials; at most ${MAX_REQUIRED_ENTRIES} are supported.`)
  }
  return { entries: [...byId.values()].filter((e) => chosen.has(e.id)) }
}

/** The per-credential query the existing reveal helpers take unchanged. */
export function singleEntryQuery(entry: DcqlEntry): { credentials: [DcqlEntry] } {
  return { credentials: [entry] }
}

/**
 * For a query that asks for one credential out of alternatives ("either A or B", one required `credential_sets` entry), the
 * alternative the presented `vc` answers, so only its claims are revealed and the others' are not. Picked in this order: the
 * alternative whose id is one of `templateIds` (the template of the credential presented); else the first whose every claim
 * path names a claim the credential holds; else the first, as before. Undefined when the query has no `credential_sets`, or
 * does not require exactly one credential: the query is then used as it is.
 */
export function chosenAlternative(query: unknown, vc: unknown, templateIds: readonly string[]): DcqlEntry | undefined {
  if (typeof query !== 'object' || query === null) return undefined
  const sets = (query as { credential_sets?: unknown }).credential_sets
  if (!Array.isArray(sets) || sets.length === 0) return undefined
  const first = requiredEntries(query, () => true)
  if (!('entries' in first) || first.entries.length !== 1) return undefined

  const credentials = (query as { credentials: DcqlEntry[] }).credentials
  const byId = new Map(credentials.map((c) => [c.id, c]))
  // The one-credential options of the required sets, in the verifier's order.
  const alternatives: DcqlEntry[] = []
  for (const set of sets as Array<{ options: string[][]; required?: unknown }>) {
    if (set.required === false) continue
    for (const option of set.options) if (option.length === 1 && byId.has(option[0])) alternatives.push(byId.get(option[0])!)
  }
  const byTemplate = alternatives.find((e) => templateIds.includes(e.id))
  if (byTemplate) return byTemplate
  const subject = typeof vc === 'object' && vc !== null ? (vc as { credentialSubject?: unknown }).credentialSubject : undefined
  const leaves = new Set(flattenLeafPaths(subject))
  const answered = alternatives.find((e) => dcqlToRevealAttributes(singleEntryQuery(e), vc).every((path) => leaves.has(path)))
  return answered ?? first.entries[0]
}
