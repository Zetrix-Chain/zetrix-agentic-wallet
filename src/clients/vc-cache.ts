/**
 * VcCacheStore — local filesystem cache of issued VCs, keyed by templateId, so
 * `subscribe_and_issue` can skip paying + re-issuing for a credential the holder
 * already has. One JSON file per templateId; the caller (index.ts) is responsible
 * for scoping the base directory per network + holder, so different identities or
 * networks never share a cache.
 *
 * Filenames are a sha256 hash of templateId, not the templateId itself — a real
 * templateId is a `did:zid:...` string, and `:` is not a valid filename character
 * on Windows.
 */

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface CachedVc {
  templateId: string
  vc: unknown
  vcId?: string
  txHash?: string
  paidAsset?: string
  amountPaid?: string
  issuedAt: string
  /** From the VC's own `validUntil`, or the `expirationDate` requested at issuance. Absent = no known expiry. */
  validUntil?: string
  /** Local file paths of the MBI pass-design PNG(s) for this VC, when fetched. See subscribe.ts's `resolveVcPassImagePaths`. */
  vcPassImagePaths?: string[]
}

export interface VcCacheStore {
  get(templateId: string): Promise<CachedVc | null>
  set(templateId: string, entry: CachedVc): Promise<void>
  list(): Promise<CachedVc[]>
  /** Drops the entry for this templateId. Nothing cached under it is not an error. */
  remove(templateId: string): Promise<void>
}

function cacheFileName(templateId: string): string {
  return `${createHash('sha256').update(templateId).digest('hex')}.json`
}

/** Minimal shape check so a truncated/corrupt cache file is treated as a cache miss, not served as a credential. */
function isCachedVcShape(value: unknown): value is CachedVc {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>).templateId === 'string' &&
    'vc' in value &&
    typeof (value as Record<string, unknown>).issuedAt === 'string'
  )
}

export function createFsVcCache(baseDir: string): VcCacheStore {
  return {
    async get(templateId) {
      try {
        const raw = await readFile(join(baseDir, cacheFileName(templateId)), 'utf8')
        const parsed: unknown = JSON.parse(raw)
        return isCachedVcShape(parsed) ? parsed : null
      } catch {
        return null
      }
    },

    async set(templateId, entry) {
      // Owner-only: cached VCs carry credentialSubject claims (potential PII), so the
      // directory and file must not be world/group-readable.
      await mkdir(baseDir, { recursive: true, mode: 0o700 })
      await writeFile(join(baseDir, cacheFileName(templateId)), JSON.stringify(entry), { encoding: 'utf8', mode: 0o600 })
    },

    async list() {
      let files: string[]
      try {
        files = await readdir(baseDir)
      } catch {
        return []
      }
      const entries = await Promise.all(
        files
          .filter((f) => f.endsWith('.json'))
          .map(async (f) => {
            try {
              const parsed: unknown = JSON.parse(await readFile(join(baseDir, f), 'utf8'))
              return isCachedVcShape(parsed) ? parsed : null
            } catch {
              return null
            }
          }),
      )
      return entries.filter((e): e is CachedVc => e !== null)
    },

    async remove(templateId) {
      // force: a missing file or directory is already the state asked for.
      await rm(join(baseDir, cacheFileName(templateId)), { force: true })
    },
  }
}

/**
 * True if `entry` has no known expiry, or its expiry is still in the future. Fails **closed**
 * on a malformed date — this gates whether a payment is skipped, so an unparseable expiry is
 * treated as expired (forcing re-issuance) rather than trusted indefinitely.
 */
export function isVcValid(entry: Pick<CachedVc, 'validUntil'>, now: Date = new Date()): boolean {
  if (!entry.validUntil) return true
  const expiry = new Date(entry.validUntil)
  if (Number.isNaN(expiry.getTime())) return false
  return expiry.getTime() > now.getTime()
}

/**
 * The claim keys a VC actually carries. They live nested under `credentialSubject.<wrapper>`
 * (e.g. `credentialSubject.aiBirthcert.agentUsername`), not at the top of `credentialSubject`,
 * so a plain `Object.keys(credentialSubject)` returns the wrapper name rather than the claims.
 * `credentialSubject.id` is skipped — it identifies the holder, it is not a claim.
 *
 * Used to compare a held VC against a template's currently-declared schema: `isVcValid` only
 * answers "has it expired?", which leaves a VC whose fields no longer match the template
 * looking perfectly good.
 */
export function extractAttributeKeys(vc: unknown): string[] {
  if (typeof vc !== 'object' || vc === null) return []
  const subject = (vc as Record<string, unknown>).credentialSubject
  if (typeof subject !== 'object' || subject === null) return []
  const keys = new Set<string>()
  for (const [key, value] of Object.entries(subject as Record<string, unknown>)) {
    if (key === 'id') continue
    if (typeof value === 'object' && value !== null) {
      for (const inner of Object.keys(value as Record<string, unknown>)) keys.add(inner)
    }
  }
  return [...keys]
}

/** Reads a freshly-issued VC's own `validUntil`, falling back to the expiry requested at issuance. */
export function extractValidUntil(vc: unknown, fallback?: string): string | undefined {
  if (typeof vc === 'object' && vc !== null && 'validUntil' in vc) {
    const v = (vc as Record<string, unknown>).validUntil
    if (typeof v === 'string') return v
  }
  return fallback
}
