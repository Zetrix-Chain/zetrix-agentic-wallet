import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cascadeOwedPath, createFsCascadeOwedStore } from '../clients/cascade-owed-store.js'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cascade-owed-test-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('createFsCascadeOwedStore', () => {
  it('is empty when nothing was saved, and keeps each vcId once across instances', async () => {
    const path = join(root, 'a', 'owed.json')
    expect(await createFsCascadeOwedStore(path).list()).toEqual([])
    await createFsCascadeOwedStore(path).add('cert-1')
    await createFsCascadeOwedStore(path).add('cert-1')
    await createFsCascadeOwedStore(path).add('cert-2')
    expect(await createFsCascadeOwedStore(path).list()).toEqual(['cert-1', 'cert-2'])
    await createFsCascadeOwedStore(path).remove(['cert-1'])
    expect(await createFsCascadeOwedStore(path).list()).toEqual(['cert-2'])
  })

  it('throws on an unreadable file instead of reading it as nothing owed', async () => {
    const path = join(root, 'owed.json')
    writeFileSync(path, '{not json')
    await expect(createFsCascadeOwedStore(path).list()).rejects.toThrow(/cannot be read/)
  })

  it('keeps one file per network and holder address', () => {
    expect(cascadeOwedPath('/s', 'testnet', 'ZTX1')).not.toBe(cascadeOwedPath('/s', 'mainnet', 'ZTX1'))
    expect(cascadeOwedPath('/s', 'testnet', 'ZTX1')).not.toBe(cascadeOwedPath('/s', 'testnet', 'ZTX2'))
  })
})
