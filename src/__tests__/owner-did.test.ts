import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { generateOwnerDid, isOwnerDid, ownerDidFilePath, resolveOwnerDid } from '../clients/owner-did-store'
import { loadConfig } from '../config'
import { loadConfigFileEnv } from '../config-file'
import { buildToolConfig } from '../index'
import { createTools, type ToolDeps } from '../mcp-tools'

const A = `did:zid:${'a'.repeat(64)}`
const B = `did:zid:${'b'.repeat(64)}`

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'owner-did-test-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('ownerDid format', () => {
  it('generates did:zid: and 64 random lowercase hex characters, different each time', () => {
    const one = generateOwnerDid()
    expect(isOwnerDid(one)).toBe(true)
    expect(generateOwnerDid()).not.toBe(one)
  })

  it('accepts only that shape', () => {
    for (const bad of ['did:owner:abc', `did:zid:${'A'.repeat(64)}`, `did:zid:${'a'.repeat(63)}`, `did:zid:${'a'.repeat(65)}`, ` ${A}`, 'did:zid:']) {
      expect(isOwnerDid(bad)).toBe(false)
    }
  })
})

describe('ownerDidFilePath', () => {
  it('gives each network and account its own file', () => {
    const paths = new Set([
      ownerDidFilePath(dir, 'zetrix:testnet', 'ZTX3a'),
      ownerDidFilePath(dir, 'zetrix:mainnet', 'ZTX3a'),
      ownerDidFilePath(dir, 'zetrix:testnet', 'ZTX3b'),
    ])
    expect(paths.size).toBe(3)
    expect(ownerDidFilePath(dir, 'zetrix:testnet', 'ZTX3a')).toBe(ownerDidFilePath(dir, 'zetrix:testnet', 'ZTX3a'))
  })
})

describe('resolveOwnerDid', () => {
  const file = () => join(dir, 'owner-did', 'scope.json')

  it('generates one on first start, saves it, and returns the same one next time', async () => {
    const first = await resolveOwnerDid({ filePath: file(), generate: () => A })
    expect(first).toEqual({ kind: 'ok', ownerDid: A, source: 'generated' })
    expect(JSON.parse(readFileSync(file(), 'utf8')).ownerDid).toBe(A)
    expect(await resolveOwnerDid({ filePath: file(), generate: () => B })).toEqual({ kind: 'ok', ownerDid: A, source: 'stored' })
  })

  it('uses the configured one over the stored one, and does not write it', async () => {
    await resolveOwnerDid({ filePath: file(), generate: () => A })
    expect(await resolveOwnerDid({ configured: B, filePath: file() })).toEqual({ kind: 'ok', ownerDid: B, source: 'config' })
    expect(JSON.parse(readFileSync(file(), 'utf8')).ownerDid).toBe(A)
  })

  it('reports a file it cannot read and leaves it alone, never generating a new owner', async () => {
    mkdirSync(dirname(file()), { recursive: true })
    for (const contents of ['not json', '{"ownerDid":"did:owner:x"}', '{}']) {
      writeFileSync(file(), contents)
      const r = await resolveOwnerDid({ filePath: file(), generate: () => A })
      expect(r.kind).toBe('unreadable')
      expect(readFileSync(file(), 'utf8')).toBe(contents)
    }
  })

  it('agrees on one value when two starts race', async () => {
    const [x, y] = await Promise.all([
      resolveOwnerDid({ filePath: file(), generate: () => A }),
      resolveOwnerDid({ filePath: file(), generate: () => B }),
    ])
    expect(x.kind === 'ok' && y.kind === 'ok' && x.ownerDid === y.ownerDid).toBe(true)
  })
})

describe('OWNER_DID setting', () => {
  const base = { ZETRIX_NETWORK: 'zetrix:testnet', HSM_PASSWORD: 'pw123456' } as NodeJS.ProcessEnv

  it('passes a valid one through and leaves it unset otherwise', () => {
    expect(loadConfig({ ...base, OWNER_DID: A }).ownerDid).toBe(A)
    expect('ownerDid' in loadConfig(base)).toBe(false)
  })

  it('refuses a malformed one at startup rather than ignore it', () => {
    expect(() => loadConfig({ ...base, OWNER_DID: 'did:owner:me' })).toThrow(/OWNER_DID/)
  })

  it('can come from the --config file', () => {
    const env = loadConfigFileEnv(['node', 's.js', '--config', '/w.json'], () => JSON.stringify({ ownerDid: A }))
    expect(env.OWNER_DID).toBe(A)
  })
})

describe('wallet_status and the ownerDid', () => {
  const base = { network: 'zetrix:testnet' } as Parameters<typeof buildToolConfig>[0]
  const status = (resolution?: Parameters<typeof buildToolConfig>[4]) =>
    createTools({ config: buildToolConfig(base, 'did:zid:me', 'ZTX3me', undefined, resolution), queryTokenBalance: async () => ({}) } as unknown as ToolDeps).wallet_status({
      heldCredentials: [],
    })

  it('returns it beside the holder DID', async () => {
    expect(await status({ kind: 'ok', ownerDid: A, source: 'stored' })).toMatchObject({ holderDid: 'did:zid:me', ownerDid: A })
  })

  it('says why there is none when its file cannot be read', async () => {
    const r = await status({ kind: 'unreadable', filePath: '/x', reason: 'it is not valid JSON' })
    expect('ownerDid' in r).toBe(false)
    expect(r).toMatchObject({ ownerDidUnavailable: expect.stringContaining('not valid JSON') })
  })
})
