/**
 * The PolicyVC this wallet holds per PolicyVC template and service, the one durable operation in flight for it
 * (replace or revoke of an old PolicyVC, retried until it lands), and a short history.
 *
 * One file per template and service under a holder-scoped folder (`policy-vc/<sha256(network:address)>/`); the file name
 * is a hash of template and service, so no card text reaches the file system. Folder 0700, file 0600. Writes go to a
 * temp file of their own and are renamed over the file, and each file's read-change-write runs in one in-process queue.
 * Only a missing file reads as no record. An unreadable or damaged file is an error (PolicyVcStoreError) and is never
 * written over.
 *
 * `findHeld` looks a service up across templates: a card that moved to a new PolicyVC template must still find the
 * PolicyVC held under the old one.
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CardPolicy, HeldPolicyVc, PolicyVcSubject } from '../card-policy.js'

/** History entries kept per record; the newest. */
export const POLICY_VC_HISTORY_KEPT = 10

export interface HeldPolicyVcRecord {
  vc: unknown
  vcId: string
  issuedAt: string
  validUntil: string
  terms: HeldPolicyVc
  subject: PolicyVcSubject
  /** The card this PolicyVC was built from; absent only on records written before this field existed. */
  builtFrom?: CardPolicy
}

interface PendingBase {
  attempts: number
  nextAt: string
  failed?: true
  lastError?: string
}

export type PendingPolicyVcOp =
  | (PendingBase & {
      op: 'replace'
      stage: 'revoking' | 'issuing'
      oldVcId?: string
      subject: PolicyVcSubject
      terms: HeldPolicyVc
      validUntil: string
      builtFrom: CardPolicy
    })
  /** `alsoVcIds`: more PolicyVCs still to confirm revoked for this record (a cascade revoke that left several unconfirmed). */
  | (PendingBase & { op: 'revoke_old'; vcId: string; alsoVcIds?: string[] })

/** Every PolicyVC a revoke_old still has to confirm revoked. */
export function revokeOldVcIds(op: { vcId: string; alsoVcIds?: readonly string[] }): string[] {
  return [op.vcId, ...(op.alsoVcIds ?? [])]
}

/** The `vcId` / `alsoVcIds` fields naming these PolicyVCs (at least one). */
export function revokeOldFields(vcIds: readonly string[]): { vcId: string; alsoVcIds?: string[] } {
  const [vcId, ...rest] = vcIds
  return { vcId: vcId!, ...(rest.length > 0 ? { alsoVcIds: rest } : {}) }
}

export interface PolicyVcRecord {
  templateDid: string
  serviceDid: string
  held?: HeldPolicyVcRecord
  pending?: PendingPolicyVcOp
  history: Array<{ vcId: string; revokedAt?: string; replacedAt?: string }>
}

export interface PolicyVcStore {
  get(templateDid: string, serviceDid: string): Promise<PolicyVcRecord | null>
  /** The record holding a PolicyVC for this service under any template, newest issuedAt first; else null. */
  findHeld(serviceDid: string): Promise<PolicyVcRecord | null>
  /** Sets held; a previous held moves to history with replacedAt. */
  putHeld(templateDid: string, serviceDid: string, held: HeldPolicyVcRecord): Promise<void>
  /** Drops held into history with revokedAt; when vcId was already replaced, stamps revokedAt on its history entry. No-op otherwise. */
  retireHeld(templateDid: string, serviceDid: string, vcId: string, revokedAt: string): Promise<void>
  setPending(templateDid: string, serviceDid: string, pending: PendingPolicyVcOp): Promise<void>
  clearPending(templateDid: string, serviceDid: string): Promise<void>
  listPending(): Promise<PolicyVcRecord[]>
  list(): Promise<PolicyVcRecord[]>
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

export function policyVcFileName(templateDid: string, serviceDid: string): string {
  return `${sha256(`${templateDid}\n${serviceDid}`)}.json`
}

export function policyVcStoreDir(stateDir: string, network: string, address: string): string {
  return join(stateDir, 'policy-vc', sha256(`${network}:${address}`))
}

// One queue per file, shared by every store on that path in this process (as in card-policy-cache).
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A record file exists but cannot be read or parsed. Never means "no PolicyVC"; callers tell the owner. */
export class PolicyVcStoreError extends Error {
  constructor(cause: unknown) {
    super(`The saved PolicyVC record cannot be read (${cause instanceof Error ? cause.message : String(cause)}). It is left as it is.`)
    this.name = 'PolicyVcStoreError'
  }
}

/** Null only when the file does not exist; any other read or parse problem throws. */
async function readRecord(path: string): Promise<PolicyVcRecord | null> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw new PolicyVcStoreError(err)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    throw new PolicyVcStoreError(err)
  }
  if (!isRecord(parsed) || typeof parsed.templateDid !== 'string' || typeof parsed.serviceDid !== 'string' || !Array.isArray(parsed.history)) {
    throw new PolicyVcStoreError(new Error('unexpected shape'))
  }
  return parsed as unknown as PolicyVcRecord
}

/** `now` is accepted so callers can share one clock across stores; the store sets no timestamps of its own beyond replacedAt. */
export function createFsPolicyVcStore(dir: string, now: () => Date = () => new Date()): PolicyVcStore {
  const pathOf = (templateDid: string, serviceDid: string) => join(dir, policyVcFileName(templateDid, serviceDid))

  async function readAll(): Promise<PolicyVcRecord[]> {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return []
      throw new PolicyVcStoreError(err)
    }
    const out: PolicyVcRecord[] = []
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue
      const rec = await readRecord(join(dir, name))
      if (rec) out.push(rec)
    }
    return out
  }

  /** Read-change-write of one record under its file's lock; `change` returns null to leave the file as it is. */
  function update(
    templateDid: string,
    serviceDid: string,
    change: (rec: PolicyVcRecord | null) => PolicyVcRecord | null,
  ): Promise<void> {
    const path = pathOf(templateDid, serviceDid)
    return withLock(path, async () => {
      const next = change(await readRecord(path))
      if (!next) return
      await mkdir(dir, { recursive: true, mode: 0o700 })
      // mkdir's mode applies only to a folder it creates: tighten one that was already there.
      await chmod(dir, 0o700)
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 })
        await rename(temp, path)
      } catch (err) {
        await rm(temp, { force: true })
        throw err
      }
    })
  }

  const blank = (templateDid: string, serviceDid: string): PolicyVcRecord => ({ templateDid, serviceDid, history: [] })
  const capped = (history: PolicyVcRecord['history']) => history.slice(-POLICY_VC_HISTORY_KEPT)

  return {
    get: (templateDid, serviceDid) => readRecord(pathOf(templateDid, serviceDid)),

    async findHeld(serviceDid) {
      let best: PolicyVcRecord | null = null
      for (const rec of await readAll()) {
        if (rec.serviceDid !== serviceDid || !rec.held) continue
        if (!best || rec.held.issuedAt > (best.held?.issuedAt ?? '')) best = rec
      }
      return best
    },

    putHeld(templateDid, serviceDid, held) {
      return update(templateDid, serviceDid, (rec) => {
        const next = rec ?? blank(templateDid, serviceDid)
        const history = [...next.history]
        if (next.held) history.push({ vcId: next.held.vcId, replacedAt: now().toISOString() })
        return { ...next, held, history: capped(history) }
      })
    },

    retireHeld(templateDid, serviceDid, vcId, revokedAt) {
      return update(templateDid, serviceDid, (rec) => {
        if (rec && rec.held?.vcId !== vcId) {
          // Already replaced by a newer held: stamp the history entry instead.
          const i = rec.history.findIndex((h) => h.vcId === vcId && !h.revokedAt)
          if (i < 0) return null
          const history = rec.history.map((h, at) => (at === i ? { ...h, revokedAt } : h))
          return { ...rec, history }
        }
        if (!rec?.held) return null
        const { held: _dropped, ...rest } = rec
        return { ...rest, history: capped([...rec.history, { vcId, revokedAt }]) }
      })
    },

    setPending(templateDid, serviceDid, pending) {
      return update(templateDid, serviceDid, (rec) => ({ ...(rec ?? blank(templateDid, serviceDid)), pending }))
    },

    clearPending(templateDid, serviceDid) {
      return update(templateDid, serviceDid, (rec) => {
        if (!rec?.pending) return null
        const { pending: _dropped, ...rest } = rec
        return rest
      })
    },

    async listPending() {
      return (await readAll()).filter((rec) => rec.pending)
    },

    list: readAll,
  }
}
