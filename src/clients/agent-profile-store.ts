/**
 * The agent profile (PRD 2.9 BR-24): editable details of this agent that its owner sets, views and updates from chat.
 *
 * It holds the agent's role, purpose, autonomy, capabilities, the AI model it runs on and its running environment.
 * It lives only in this wallet: no issuer, no Wallet BE call and no identity check is involved, it is not a credential,
 * and nobody verifies it. Changing it never changes the Agent Cert, and the agentName is not part of it.
 *
 * Kept in the state directory, one file per network and holder account (scoped like the credential cache). A file
 * that is there but cannot be read is reported and never overwritten, so an owner's text is not lost to a bad read.
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const PROFILE_TEXT_FIELDS = ['role', 'purpose', 'autonomy', 'aiModel', 'runningEnvironment'] as const
export type ProfileTextField = (typeof PROFILE_TEXT_FIELDS)[number]

export const PROFILE_TEXT_MAX = 500
export const PROFILE_CAPABILITIES_MAX = 20
export const PROFILE_CAPABILITY_MAX = 100

export type AgentProfile = Partial<Record<ProfileTextField, string>> & { capabilities?: string[]; updatedAt?: string }

export type AgentProfileUpdate = Partial<Record<ProfileTextField, unknown>> & { capabilities?: unknown }

export type AgentProfileRead = { kind: 'ok'; profile: AgentProfile } | { kind: 'unreadable'; reason: string }

export interface AgentProfileStore {
  read(): Promise<AgentProfileRead>
  write(profile: AgentProfile): Promise<void>
  /**
   * Runs `fn` alone for this profile file within this process, so a read-change-write by one tool call cannot
   * interleave with another's (an agent may issue several set_agent_profile calls in one turn). Not a file lock:
   * a second process on the same state directory is not held back.
   */
  withLock<T>(fn: () => Promise<T>): Promise<T>
}

export function agentProfileFilePath(stateDir: string, network: string, zetrixAddress: string): string {
  const scope = createHash('sha256').update(`${network}:${zetrixAddress}`).digest('hex')
  return join(stateDir, 'agent-profile', `${scope}.json`)
}

/**
 * Applies a partial update. A field left out is kept; an empty string, or an empty capabilities list, clears it.
 * Returns the reasons for refusal instead when any value is not acceptable, so nothing is half-applied.
 */
export function applyProfileUpdate(
  current: AgentProfile,
  update: AgentProfileUpdate,
  now: Date,
): { ok: true; profile: AgentProfile; changed: string[] } | { ok: false; problems: string[] } {
  const problems: string[] = []
  const next: AgentProfile = { ...current }
  const changed: string[] = []

  for (const field of PROFILE_TEXT_FIELDS) {
    if (!(field in update) || update[field] === undefined) continue
    const value = update[field]
    if (typeof value !== 'string') {
      problems.push(`${field} must be text.`)
      continue
    }
    const text = value.trim()
    if (text.length > PROFILE_TEXT_MAX) {
      problems.push(`${field} is longer than ${PROFILE_TEXT_MAX} characters.`)
      continue
    }
    if (text === '') delete next[field]
    else next[field] = text
    changed.push(field)
  }

  if ('capabilities' in update && update.capabilities !== undefined) {
    const list = update.capabilities
    if (!Array.isArray(list) || list.some((c) => typeof c !== 'string')) {
      problems.push('capabilities must be a list of text items.')
    } else {
      const items = [...new Set((list as string[]).map((c) => c.trim()).filter((c) => c !== ''))]
      if (items.length > PROFILE_CAPABILITIES_MAX) problems.push(`capabilities has more than ${PROFILE_CAPABILITIES_MAX} items.`)
      else if (items.some((c) => c.length > PROFILE_CAPABILITY_MAX)) problems.push(`each capability must be at most ${PROFILE_CAPABILITY_MAX} characters.`)
      else {
        if (items.length === 0) delete next.capabilities
        else next.capabilities = items
        changed.push('capabilities')
      }
    }
  }

  if (problems.length > 0) return { ok: false, problems }
  if (changed.length === 0) return { ok: false, problems: ['Name at least one field to set.'] }
  next.updatedAt = now.toISOString()
  return { ok: true, profile: next, changed }
}

/** Keeps only the known fields of the expected types, so a hand-edited file cannot carry anything else to the agent. */
function toProfile(value: unknown): AgentProfile | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const profile: AgentProfile = {}
  for (const field of PROFILE_TEXT_FIELDS) {
    if (raw[field] === undefined) continue
    if (typeof raw[field] !== 'string') return null
    profile[field] = raw[field] as string
  }
  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities) || raw.capabilities.some((c) => typeof c !== 'string')) return null
    profile.capabilities = raw.capabilities as string[]
  }
  if (typeof raw.updatedAt === 'string') profile.updatedAt = raw.updatedAt
  return profile
}

/** The limits set_agent_profile keeps to, applied to a file read back too, so a hand-edited file cannot carry more. */
function withinLimits(profile: AgentProfile): boolean {
  if (PROFILE_TEXT_FIELDS.some((field) => (profile[field]?.length ?? 0) > PROFILE_TEXT_MAX)) return false
  const capabilities = profile.capabilities ?? []
  return capabilities.length <= PROFILE_CAPABILITIES_MAX && capabilities.every((c) => c.length <= PROFILE_CAPABILITY_MAX)
}

// One queue per profile file, shared by every store on that path in this process (as in ssivc-download-quarantine-store).
const locks = new Map<string, Promise<unknown>>()

export function createFsAgentProfileStore(filePath: string): AgentProfileStore {
  return {
    async read() {
      let raw: string
      try {
        raw = await readFile(filePath, 'utf8')
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        return code === 'ENOENT' ? { kind: 'ok', profile: {} } : { kind: 'unreadable', reason: code ?? 'read error' }
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return { kind: 'unreadable', reason: 'it is not valid JSON' }
      }
      const profile = toProfile(parsed)
      if (!profile) return { kind: 'unreadable', reason: 'it does not hold a profile' }
      if (!withinLimits(profile)) return { kind: 'unreadable', reason: 'it holds more text than a profile allows' }
      return { kind: 'ok', profile }
    },

    async write(profile) {
      const folder = dirname(filePath)
      await mkdir(folder, { recursive: true, mode: 0o700 })
      // mkdir's mode applies only to a folder it creates: tighten one that was already there.
      await chmod(folder, 0o700)
      // Written beside the file and renamed over it, so a crash mid-write leaves the old profile, not half a file.
      // The temp name is unique to this write: two writes must never share one, or one renames the other's file away.
      const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, JSON.stringify(profile, null, 2), { encoding: 'utf8', mode: 0o600 })
        await rename(temp, filePath)
      } catch (err) {
        await rm(temp, { force: true })
        throw err
      }
    },

    withLock(fn) {
      const previous = locks.get(filePath) ?? Promise.resolve()
      const next = previous.then(fn, fn)
      // Kept without its rejection, so one failed update does not fail every caller queued after it.
      locks.set(
        filePath,
        next.catch(() => undefined),
      )
      return next
    },
  }
}
