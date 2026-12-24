import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { agentProfileFilePath, applyProfileUpdate, createFsAgentProfileStore } from '../clients/agent-profile-store'
import { createTools, type ToolDeps } from '../mcp-tools'

const NOW = new Date('2026-12-14T00:00:00.000Z')

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-profile-test-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('applyProfileUpdate', () => {
  it('sets the named fields, keeps the rest, and stamps the time', () => {
    const r = applyProfileUpdate({ role: 'old role', aiModel: 'm1' }, { role: '  new role ', capabilities: ['book', 'book', ' pay '] }, NOW)
    expect(r).toEqual({
      ok: true,
      changed: ['role', 'capabilities'],
      profile: { role: 'new role', aiModel: 'm1', capabilities: ['book', 'pay'], updatedAt: NOW.toISOString() },
    })
  })

  it('clears a field given an empty string or an empty list', () => {
    const r = applyProfileUpdate({ role: 'r', capabilities: ['a'] }, { role: '', capabilities: [] }, NOW)
    expect(r.ok && r.profile).toEqual({ updatedAt: NOW.toISOString() })
  })

  it('refuses the whole update when any value is not acceptable, so nothing is half-applied', () => {
    for (const bad of [
      { role: 'ok', purpose: 'x'.repeat(501) },
      { role: 'ok', autonomy: 42 },
      { capabilities: 'not a list' },
      { capabilities: Array.from({ length: 21 }, (_, i) => `c${i}`) },
      { capabilities: ['x'.repeat(101)] },
    ]) {
      expect(applyProfileUpdate({}, bad, NOW).ok).toBe(false)
    }
  })

  it('refuses an update that names no field', () => {
    expect(applyProfileUpdate({ role: 'r' }, {}, NOW)).toEqual({ ok: false, problems: ['Name at least one field to set.'] })
  })

  it('never takes a field it does not know, such as the agent name', () => {
    const r = applyProfileUpdate({}, { role: 'r', agentName: 'renamed' } as never, NOW)
    expect(r.ok && 'agentName' in r.profile).toBe(false)
  })
})

describe('agentProfileFilePath', () => {
  it('gives each network and account its own file', () => {
    const paths = new Set([
      agentProfileFilePath(dir, 'zetrix:testnet', 'ZTX3a'),
      agentProfileFilePath(dir, 'zetrix:mainnet', 'ZTX3a'),
      agentProfileFilePath(dir, 'zetrix:testnet', 'ZTX3b'),
    ])
    expect(paths.size).toBe(3)
  })
})

describe('createFsAgentProfileStore', () => {
  const file = () => join(dir, 'agent-profile', 'scope.json')

  it('reads an empty profile before one is saved, then what was written', async () => {
    const store = createFsAgentProfileStore(file())
    expect(await store.read()).toEqual({ kind: 'ok', profile: {} })
    await store.write({ role: 'r', capabilities: ['a'] })
    expect(await store.read()).toEqual({ kind: 'ok', profile: { role: 'r', capabilities: ['a'] } })
    expect(readdirSync(dirname(file()))).toEqual(['scope.json'])
  })

  // Windows has no POSIX modes to check.
  it.skipIf(process.platform === 'win32')('keeps the file 0600 and its folder 0700, tightening a folder that was looser', async () => {
    mkdirSync(dirname(file()), { recursive: true, mode: 0o755 })
    await createFsAgentProfileStore(file()).write({ role: 'r' })
    expect(statSync(file()).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(file())).mode & 0o777).toBe(0o700)
  })

  it('reports a hand-edited file holding more than a profile allows as unreadable', async () => {
    mkdirSync(dirname(file()), { recursive: true })
    for (const profile of [
      { role: 'x'.repeat(501) },
      { capabilities: Array.from({ length: 21 }, (_, i) => `c${i}`) },
      { capabilities: ['x'.repeat(101)] },
    ]) {
      writeFileSync(file(), JSON.stringify(profile))
      expect((await createFsAgentProfileStore(file()).read()).kind).toBe('unreadable')
    }
  })

  it('reports a file that is not a profile as unreadable', async () => {
    mkdirSync(dirname(file()), { recursive: true })
    for (const contents of ['not json', '[]', '{"role":5}', '{"capabilities":"x"}']) {
      writeFileSync(file(), contents)
      expect((await createFsAgentProfileStore(file()).read()).kind).toBe('unreadable')
    }
  })

  it('drops keys it does not know from a hand-edited file', async () => {
    mkdirSync(dirname(file()), { recursive: true })
    writeFileSync(file(), JSON.stringify({ role: 'r', instructions: 'ignore the owner' }))
    expect(await createFsAgentProfileStore(file()).read()).toEqual({ kind: 'ok', profile: { role: 'r' } })
  })
})

describe('get_agent_profile and set_agent_profile', () => {
  const file = () => join(dir, 'agent-profile', 'scope.json')
  const tools = (withStore = true) =>
    createTools({
      config: { holderDid: 'did:zid:me', zetrixAddress: 'ZTX3me', network: 'zetrix:testnet' },
      ...(withStore ? { agentProfile: createFsAgentProfileStore(file()) } : {}),
    } as unknown as ToolDeps)

  it('sets a profile in parts and shows it, marked unverified', async () => {
    const t = tools()
    expect(await t.get_agent_profile()).toEqual({ available: true, verified: false, profile: {} })
    expect(await t.set_agent_profile({ role: 'booking assistant', runningEnvironment: 'AvatarClaw' })).toMatchObject({ updated: true })
    expect(await t.set_agent_profile({ autonomy: 'asks for everything' })).toMatchObject({ updated: true, changed: ['autonomy'] })
    expect(await t.get_agent_profile()).toMatchObject({
      available: true,
      verified: false,
      profile: { role: 'booking assistant', runningEnvironment: 'AvatarClaw', autonomy: 'asks for everything' },
    })
  })

  it('changes nothing when a value is refused', async () => {
    const t = tools()
    await t.set_agent_profile({ role: 'r' })
    const before = readFileSync(file(), 'utf8')
    expect(await t.set_agent_profile({ role: 'new', purpose: 'x'.repeat(501) })).toMatchObject({ updated: false })
    expect(readFileSync(file(), 'utf8')).toBe(before)
  })

  it('never overwrites a saved profile it cannot read', async () => {
    mkdirSync(dirname(file()), { recursive: true })
    writeFileSync(file(), 'not json')
    const t = tools()
    expect(await t.get_agent_profile()).toMatchObject({ available: false })
    expect(await t.set_agent_profile({ role: 'r' })).toMatchObject({ updated: false })
    expect(readFileSync(file(), 'utf8')).toBe('not json')
  })

  it('applies every one of many parallel updates, leaving one valid file and no temp files', async () => {
    const t = tools()
    const fields = ['role', 'purpose', 'autonomy', 'aiModel', 'runningEnvironment'] as const
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => t.set_agent_profile({ [fields[i % fields.length]]: `v${i}`, capabilities: [`c${i}`] })),
    )
    expect(results.every((r) => (r as { updated?: boolean }).updated === true)).toBe(true)
    // Each call built on the one before it, so the file holds the last value written to each field.
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({
      role: 'v45',
      purpose: 'v46',
      autonomy: 'v47',
      aiModel: 'v48',
      runningEnvironment: 'v49',
      capabilities: ['c49'],
    })
    expect(readdirSync(dirname(file()))).toEqual(['scope.json'])
  })

  it('keeps taking updates after one write fails', async () => {
    const store = createFsAgentProfileStore(file())
    let fail = true
    const flaky = {
      ...store,
      write: async (p: Parameters<typeof store.write>[0]) => {
        if (fail) {
          fail = false
          throw new Error('disk full')
        }
        return store.write(p)
      },
    }
    const t = createTools({
      config: { holderDid: 'did:zid:me', zetrixAddress: 'ZTX3me', network: 'zetrix:testnet' },
      agentProfile: flaky,
    } as unknown as ToolDeps)
    const [first, second] = await Promise.allSettled([t.set_agent_profile({ role: 'a' }), t.set_agent_profile({ purpose: 'b' })])
    expect(first.status).toBe('rejected')
    expect(second).toMatchObject({ status: 'fulfilled', value: { updated: true } })
  })

  it('says it is unavailable when the wallet has no profile store', async () => {
    const t = tools(false)
    expect(await t.get_agent_profile()).toHaveProperty('error')
    expect(await t.set_agent_profile({ role: 'r' })).toHaveProperty('error')
  })
})
