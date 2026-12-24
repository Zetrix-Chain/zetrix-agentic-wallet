/**
 * The owner checks this wallet holds: for each ID type, the Verified Agent Cert and the Identity VC issued together.
 *
 * Both Verified Agent Certs of an agent come from the same template, so the VC cache (one entry per template) can only hold
 * one of them. They also only count together: a service accepts an Identity VC only next to the cert with the same `id`
 * (`alpha-bot:PASSPORT`). So a pair is one file, written in one step, and the two can never come from different checks.
 *
 * One file per ID type under a holder-scoped folder. Folder 0700, file 0600: the Identity VC holds personal data, and no
 * message from here repeats any of it. Only a missing file reads as no pair. A damaged one is an error (IdentityPairStoreError),
 * because "no pair" would let the owner pay for a check they already have.
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { claimRootOf } from '../claim-root.js'
import { extractValidUntil } from './vc-cache.js'

export const ID_TYPES = ['NATIONAL_ID', 'PASSPORT'] as const
export type PairIdType = (typeof ID_TYPES)[number]

/** The gateway writes the display name ("National ID"), the Registry card the code (NATIONAL_ID): both name the same type. */
export function idTypeOf(value: string): PairIdType | undefined {
  if (value === 'NATIONAL_ID' || value === 'National ID') return 'NATIONAL_ID'
  if (value === 'PASSPORT' || value === 'Passport') return 'PASSPORT'
  return undefined
}

export interface PairedVc {
  templateId: string
  vcId: string
  vc: unknown
  /** The credential's own `validUntil`, as extractValidUntil reads it. */
  validUntil: string
}

export interface IdentityPair {
  idType: PairIdType
  /** The `id` claim both credentials carry. */
  pairId: string
  agentCert: PairedVc
  identityVc: PairedVc
  issuedAt: string
  /**
   * Set when the cert of this pair was revoked but its Identity VC was not (the second revoke call failed). The pair stays
   * so the owner can finish: the next revoke sends only the Identity VC.
   */
  agentCertRevokedAt?: string
}

export interface IdentityPairStore {
  get(idType: PairIdType): Promise<IdentityPair | null>
  /** Saves the pair in place of the one held for its ID type. The pair of the other type is not touched. */
  put(pair: IdentityPair): Promise<void>
  /** Every pair held, National ID first. */
  list(): Promise<IdentityPair[]>
  /** Drops the pair held for this ID type, once both of its credentials are revoked. No pair held is not an error. */
  remove(idType: PairIdType): Promise<void>
}

/** A pair file that cannot be read, or a pair that must not be saved. */
export class IdentityPairStoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IdentityPairStoreError'
  }
}

export function identityPairStoreDir(stateDir: string, network: string, address: string): string {
  return join(stateDir, 'identity-pairs', createHash('sha256').update(`${network}:${address}`).digest('hex'))
}

type Json = Record<string, unknown>
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

const isPairedVc = (v: unknown): v is PairedVc => isRecord(v) && isText(v.templateId) && isText(v.vcId) && isRecord(v.vc)

/** What is wrong with the VC id or expiry saved next to one credential, or undefined. Both must be the credential's own. */
function savedFieldsProblem(name: string, entry: PairedVc): string | undefined {
  if ((entry.vc as Json).id !== entry.vcId) return `the VC id saved for its ${name} is not the credential's own`
  if (!isText(entry.validUntil) || extractValidUntil(entry.vc) !== entry.validUntil) return `the expiry saved for its ${name} is not the credential's own`
  return undefined
}

/** What is wrong with a pair, or undefined. Checked on save and on read, so a file edited by hand is not presented either. */
function pairProblem(pair: unknown): string | undefined {
  if (!isRecord(pair) || !isText(pair.pairId) || !isText(pair.issuedAt) || !isPairedVc(pair.agentCert) || !isPairedVc(pair.identityVc)) {
    return 'it is incomplete'
  }
  if (!ID_TYPES.some((t) => t === pair.idType)) return 'its ID type is not known'
  if (pair.agentCertRevokedAt !== undefined && !isText(pair.agentCertRevokedAt)) return 'its revoke mark is not a date'
  const saved = savedFieldsProblem('cert', pair.agentCert) ?? savedFieldsProblem('Identity VC', pair.identityVc)
  if (saved) return saved
  const cert = claimRootOf(pair.agentCert.vc)
  const identity = claimRootOf(pair.identityVc.vc)
  if (!cert || !identity) return 'the claims of one of its credentials cannot be found'
  if (cert.claims.id !== pair.pairId || identity.claims.id !== pair.pairId) return 'its two credentials do not carry the same id'
  if (typeof identity.claims.ownerIdType !== 'string' || idTypeOf(identity.claims.ownerIdType) !== pair.idType) return 'its Identity VC is of another ID type'
  if (!isText(cert.subject.id) || cert.subject.id !== identity.subject.id) return 'its two credentials were not issued to the same agent'
  return undefined
}

export function createFsIdentityPairStore(dir: string): IdentityPairStore {
  const pathOf = (idType: PairIdType) => join(dir, `${idType.toLowerCase()}.json`)

  async function get(idType: PairIdType): Promise<IdentityPair | null> {
    const unreadable = (why: string) =>
      new IdentityPairStoreError(`The saved ${idType} credentials cannot be read (${why}). The file is left as it is.`)
    let text: string
    try {
      text = await readFile(pathOf(idType), 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') return null
      throw unreadable(code ?? 'read failed')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      // The parser's own message quotes the file, which holds personal data.
      throw unreadable('not valid JSON')
    }
    const problem = pairProblem(parsed) ?? ((parsed as IdentityPair).idType === idType ? undefined : 'its ID type is not the one of its file')
    if (problem) throw unreadable(problem)
    return parsed as IdentityPair
  }

  return {
    get,

    async put(pair) {
      const problem = pairProblem(pair)
      if (problem) throw new IdentityPairStoreError(`The new credentials were not saved: ${problem}. What was held is unchanged.`)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      // mkdir's mode applies only to a folder it creates: tighten one that was already there.
      await chmod(dir, 0o700)
      const path = pathOf(pair.idType)
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, JSON.stringify(pair), { encoding: 'utf8', mode: 0o600 })
        await rename(temp, path)
      } catch (err) {
        await rm(temp, { force: true })
        throw err
      }
    },

    async list() {
      const pairs = await Promise.all(ID_TYPES.map(get))
      return pairs.filter((p): p is IdentityPair => p !== null)
    },

    async remove(idType) {
      await rm(pathOf(idType), { force: true })
    },
  }
}
