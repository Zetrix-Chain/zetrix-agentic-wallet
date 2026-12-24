/**
 * The owner's DID (ownerDid): who this agent acts for, kept beside the agent's own holder DID.
 *
 * Phase 1.5 has no owner wallet to read it from, so the wallet makes one on first start: `did:zid:` plus 64 random hex
 * characters, with no key behind it. It is an identifier, not a credential: nothing signs with it and it is not secret.
 * An `OWNER_DID` setting (env, or `ownerDid` in the --config file) replaces it, for an owner who already has a DID.
 *
 * It is kept in the wallet's state directory, one file per network and holder account, because the wallet cannot write
 * the MCP host's own config file (see account-store.ts). Like the account file, it is never replaced silently: the
 * first value is created exclusively, and a file that is there but cannot be read is reported, not regenerated. A new
 * ownerDid would quietly give the agent a different owner.
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** `did:zid:` and 64 lowercase hex characters: the shape the wallet generates and the only one it accepts as a setting. */
export const OWNER_DID_PATTERN = /^did:zid:[0-9a-f]{64}$/

export function isOwnerDid(value: string): boolean {
  return OWNER_DID_PATTERN.test(value)
}

export function generateOwnerDid(random: (size: number) => Buffer = randomBytes): string {
  return `did:zid:${random(32).toString('hex')}`
}

/** The file for one network and holder account, scoped the same way as the credential cache. */
export function ownerDidFilePath(stateDir: string, network: string, zetrixAddress: string): string {
  const scope = createHash('sha256').update(`${network}:${zetrixAddress}`).digest('hex')
  return join(stateDir, 'owner-did', `${scope}.json`)
}

interface StoredOwnerDid {
  ownerDid: string
  createdAt: string
}

export type OwnerDidResolution =
  | { kind: 'ok'; ownerDid: string; source: 'config' | 'stored' | 'generated' }
  | { kind: 'unreadable'; filePath: string; reason: string }

async function readOwnerDidFile(filePath: string): Promise<{ kind: 'absent' } | { kind: 'ok'; ownerDid: string } | { kind: 'unreadable'; reason: string }> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unreadable', reason: code ?? 'read error' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { kind: 'unreadable', reason: 'it is not valid JSON' }
  }
  const ownerDid = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>).ownerDid : undefined
  return typeof ownerDid === 'string' && isOwnerDid(ownerDid) ? { kind: 'ok', ownerDid } : { kind: 'unreadable', reason: 'it holds no valid ownerDid' }
}

/**
 * The ownerDid this wallet reports: the configured one, else the stored one, else a new one saved for next time.
 * Two wallets starting at once on the same account agree on one value: the file is created exclusively, and the one
 * that loses the race reads back what the other wrote.
 */
export async function resolveOwnerDid(input: {
  configured?: string
  filePath: string
  generate?: () => string
  now?: () => Date
}): Promise<OwnerDidResolution> {
  if (input.configured) return { kind: 'ok', ownerDid: input.configured, source: 'config' }

  const existing = await readOwnerDidFile(input.filePath)
  if (existing.kind === 'ok') return { kind: 'ok', ownerDid: existing.ownerDid, source: 'stored' }
  if (existing.kind === 'unreadable') return { kind: 'unreadable', filePath: input.filePath, reason: existing.reason }

  const record: StoredOwnerDid = { ownerDid: (input.generate ?? generateOwnerDid)(), createdAt: (input.now?.() ?? new Date()).toISOString() }
  await mkdir(dirname(input.filePath), { recursive: true, mode: 0o700 })
  try {
    await writeFile(input.filePath, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    return { kind: 'ok', ownerDid: record.ownerDid, source: 'generated' }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  const raced = await readOwnerDidFile(input.filePath)
  if (raced.kind === 'ok') return { kind: 'ok', ownerDid: raced.ownerDid, source: 'stored' }
  return { kind: 'unreadable', filePath: input.filePath, reason: raced.kind === 'unreadable' ? raced.reason : 'it vanished after it was created' }
}
