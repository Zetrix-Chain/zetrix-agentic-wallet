/**
 * Cached service card policies (PRD v1.5.4 2.11 BR-17), so the wallet can later tell exactly which card a PolicyVC was
 * built from, even after the service has published a newer version.
 *
 * One file per PolicyVC template and service (the file name is a hash of both, so no card text reaches the file
 * system), holding the card's `zetrix.policy` as the registry sent it, one per service version. Each is parsed again on
 * read, so a hand-edited or damaged entry is dropped rather than trusted. Only the newest versions are kept.
 *
 * Write-once per version: the first copy saved is kept. A later save of the same version with other content is the
 * service republishing that version; it is reported and not written, so the snapshot never drifts to the republished
 * card and the review (BR-17) can still see what changed.
 *
 * The card policy is public, so the cache is scoped by network only, not by holder. Writes go to a temp file of their
 * own and are renamed over the file, and each file's read-change-write runs in one in-process queue.
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canonicalizeJson } from '../canonical-json.js'
import { compareServiceVersions, parseCardPolicy, type CardPolicy } from '../card-policy.js'

/** Versions kept per template and service; the PolicyVC an owner holds is rarely more than a few versions behind. */
export const CARD_POLICY_VERSIONS_KEPT = 10

/**
 * What a save did: `saved` a version not cached yet, `unchanged` the cached copy is the same card policy, `republished`
 * the cached copy differs and is kept, `unreadable` the card policy cannot be read. Only `saved` writes.
 */
export type CardPolicyPutResult = 'saved' | 'unchanged' | 'republished' | 'unreadable'

export interface CardPolicySnapshotStore {
  /** Saves the card policy as the registry sent it, unless this version is already cached (first write wins). */
  put(serviceDid: string, rawPolicy: unknown): Promise<CardPolicyPutResult>
  /** The cached card policy of exactly this template, service and version, or null. */
  get(serviceDid: string, templateDid: string, serviceVersion: string): Promise<CardPolicy | null>
}

interface SnapshotFile {
  templateDid: string
  serviceDid: string
  /** Raw `zetrix.policy` objects, newest version first. */
  snapshots: unknown[]
}

export function cardPolicyFileName(templateDid: string, serviceDid: string): string {
  return `${createHash('sha256').update(`${templateDid}\n${serviceDid}`).digest('hex')}.json`
}

// One queue per file, shared by every store on that path in this process (as in ssivc-download-quarantine-store).
const locks = new Map<string, Promise<unknown>>()

function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (locks.get(key) ?? Promise.resolve()).then(fn, fn)
  // Kept without its rejection, so one failed write does not fail every caller queued after it.
  locks.set(
    key,
    next.catch(() => undefined),
  )
  return next
}

export function createFsCardPolicySnapshotStore(dir: string): CardPolicySnapshotStore {
  /** The readable snapshots in a file, newest version first; none for a missing or unreadable file. */
  async function readSnapshots(path: string, templateDid: string, serviceDid: string): Promise<{ raw: unknown; policy: CardPolicy }[]> {
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(path, 'utf8'))
    } catch {
      return []
    }
    const file = parsed as Partial<SnapshotFile> | null
    if (!file || file.templateDid !== templateDid || file.serviceDid !== serviceDid || !Array.isArray(file.snapshots)) return []
    const out: { raw: unknown; policy: CardPolicy }[] = []
    for (const raw of file.snapshots.slice(0, CARD_POLICY_VERSIONS_KEPT)) {
      const read = parseCardPolicy(raw)
      if (read.ok && read.policy.templateDid === templateDid) out.push({ raw, policy: read.policy })
    }
    return out
  }

  return {
    async put(serviceDid, rawPolicy) {
      const read = parseCardPolicy(rawPolicy)
      if (!read.ok) return 'unreadable'
      const { templateDid, serviceVersion } = read.policy
      const path = join(dir, cardPolicyFileName(templateDid, serviceDid))
      return withLock(path, async (): Promise<CardPolicyPutResult> => {
        const kept = await readSnapshots(path, templateDid, serviceDid)
        const cached = kept.find((s) => s.policy.serviceVersion === serviceVersion)
        // Compared as read, so key order or fields the wallet does not read are not a republish.
        if (cached) return canonicalizeJson(cached.policy) === canonicalizeJson(read.policy) ? 'unchanged' : 'republished'
        kept.push({ raw: rawPolicy, policy: read.policy })
        // Newest first; every version here passed parseCardPolicy, so the comparison never returns null.
        kept.sort((a, b) => compareServiceVersions(b.policy.serviceVersion, a.policy.serviceVersion) ?? 0)
        const file: SnapshotFile = { templateDid, serviceDid, snapshots: kept.slice(0, CARD_POLICY_VERSIONS_KEPT).map((s) => s.raw) }
        await mkdir(dir, { recursive: true, mode: 0o700 })
        // mkdir's mode applies only to a folder it creates: tighten one that was already there.
        await chmod(dir, 0o700)
        const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
        try {
          await writeFile(temp, JSON.stringify(file), { encoding: 'utf8', mode: 0o600 })
          await rename(temp, path)
        } catch (err) {
          await rm(temp, { force: true })
          throw err
        }
        return 'saved'
      })
    },

    async get(serviceDid, templateDid, serviceVersion) {
      const path = join(dir, cardPolicyFileName(templateDid, serviceDid))
      const snapshots = await readSnapshots(path, templateDid, serviceDid)
      return snapshots.find((s) => s.policy.serviceVersion === serviceVersion)?.policy ?? null
    },
  }
}
