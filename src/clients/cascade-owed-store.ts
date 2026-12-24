/**
 * The Verified Agent Certs revoked in chat whose PolicyVC cascade has not finished yet. Kept on disk so a cascade cut short
 * by a process exit is still run by the next daily check: once both credentials are revoked the pair is deleted, and the
 * cert may no longer be anywhere else the check looks.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface CascadeOwedStore {
  /** The vcIds still owed. Throws when the file exists but cannot be read: never read as "nothing owed". */
  list(): Promise<string[]>
  add(vcId: string): Promise<void>
  remove(vcIds: readonly string[]): Promise<void>
}

export function cascadeOwedPath(stateDir: string, network: string, address: string): string {
  return join(stateDir, 'policy-vc-cascade', `${createHash('sha256').update(`${network}:${address}`).digest('hex')}.json`)
}

// One queue per file, shared by every store on that path in this process.
const locks = new Map<string, Promise<unknown>>()

function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (locks.get(key) ?? Promise.resolve()).then(fn, fn)
  locks.set(
    key,
    next.catch(() => undefined),
  )
  return next
}

export function createFsCascadeOwedStore(path: string): CascadeOwedStore {
  async function read(): Promise<string[]> {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return []
      throw new Error(`The saved PolicyVC cascade record cannot be read (${err instanceof Error ? err.message : String(err)}).`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (err) {
      throw new Error(`The saved PolicyVC cascade record cannot be read (${err instanceof Error ? err.message : String(err)}).`)
    }
    const ids = (parsed as { revokedCertVcIds?: unknown })?.revokedCertVcIds
    if (!Array.isArray(ids) || !ids.every((v) => typeof v === 'string')) {
      throw new Error('The saved PolicyVC cascade record cannot be read (unexpected shape).')
    }
    return ids
  }

  async function write(ids: string[]): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, JSON.stringify({ revokedCertVcIds: ids }), { encoding: 'utf8', mode: 0o600 })
      await rename(temp, path)
    } catch (err) {
      await rm(temp, { force: true })
      throw err
    }
  }

  return {
    list: () => withLock(path, read),
    add: (vcId) =>
      withLock(path, async () => {
        const ids = await read()
        if (!ids.includes(vcId)) await write([...ids, vcId])
      }),
    remove: (vcIds) =>
      withLock(path, async () => {
        const ids = await read()
        const left = ids.filter((id) => !vcIds.includes(id))
        if (left.length !== ids.length) await write(left)
      }),
  }
}
