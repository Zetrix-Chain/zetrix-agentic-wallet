import { describe, expect, it } from 'vitest'
import { requiredEntries, singleEntryQuery, type DcqlEntry } from '../orchestrator/dcql-select.js'
import { ProveRefusal } from '../orchestrator/prove-refusal.js'

const e = (id: string): DcqlEntry => ({ id, format: 'zetrix_vc' })
const all = () => true

function refusal(fn: () => unknown): ProveRefusal {
  try {
    fn()
  } catch (err) {
    return err as ProveRefusal
  }
  throw new Error('expected a refusal')
}

describe('requiredEntries', () => {
  it('all entries required without credential_sets', () => {
    const q = { credentials: [e('a'), e('b')] }
    expect(requiredEntries(q, all)).toEqual({ entries: [e('a'), e('b')] })
  })

  it('credential_sets picks first answerable option', () => {
    const q = { credentials: [e('basic'), e('verified')], credential_sets: [{ options: [['basic'], ['verified']] }] }
    expect(requiredEntries(q, (x) => x.id === 'verified')).toEqual({ entries: [e('verified')] })
    expect(requiredEntries(q, all)).toEqual({ entries: [e('basic')] })
  })

  it('unanswerable set returns missing ids', () => {
    const q = { credentials: [e('basic'), e('verified')], credential_sets: [{ options: [['basic'], ['verified']] }] }
    expect(requiredEntries(q, () => false)).toEqual({ missing: ['basic'] })
  })

  it('missing lists only the failing ids of the first option', () => {
    const q = { credentials: [e('a'), e('b')], credential_sets: [{ options: [['a', 'b']] }] }
    expect(requiredEntries(q, (x) => x.id === 'a')).toEqual({ missing: ['b'] })
  })

  it('optional set (required:false) skipped when unanswerable', () => {
    const q = { credentials: [e('a'), e('b')], credential_sets: [{ options: [['a']] }, { required: false, options: [['b']] }] }
    expect(requiredEntries(q, (x) => x.id === 'a')).toEqual({ entries: [e('a')] })
  })

  it('answerable optional set is NOT included', () => {
    const q = { credentials: [e('a'), e('b')], credential_sets: [{ options: [['a']] }, { required: false, options: [['b']] }] }
    expect(requiredEntries(q, all)).toEqual({ entries: [e('a')] })
  })

  it('returns the union in query order', () => {
    const q = { credentials: [e('a'), e('b')], credential_sets: [{ options: [['b']] }, { options: [['a']] }] }
    expect(requiredEntries(q, all)).toEqual({ entries: [e('a'), e('b')] })
  })

  it('no credentials array gives empty entries', () => {
    expect(requiredEntries({}, all)).toEqual({ entries: [] })
    expect(requiredEntries(undefined, all)).toEqual({ entries: [] })
    expect(requiredEntries('x', all)).toEqual({ entries: [] })
  })

  it('rejects malformed queries with INVALID_PROOF_REQUEST', () => {
    const bad: unknown[] = [
      { credentials: 'nope' },
      { credentials: [{ format: 'x' }] },
      { credentials: [{ id: 3 }] },
      { credentials: [e('a'), e('a')] },
      { credentials: [e('a')], credential_sets: [{ options: [['zzz']] }] },
      { credentials: ['a', 'b', 'c', 'd', 'e', 'f'].map(e) },
    ]
    for (const q of bad) {
      const r = refusal(() => requiredEntries(q, all))
      expect(r).toBeInstanceOf(ProveRefusal)
      expect(r.code).toBe('INVALID_PROOF_REQUEST')
    }
  })

  it('applies the 5-entry cap to the resolved list, not the raw query', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map(e)
    const q = { credentials: six, credential_sets: [{ options: [['a'], ['b'], ['c'], ['d'], ['e'], ['f']] }] }
    expect(requiredEntries(q, all)).toEqual({ entries: [e('a')] })
  })
})

describe('singleEntryQuery', () => {
  it('wraps one entry', () => {
    expect(singleEntryQuery(e('a'))).toEqual({ credentials: [e('a')] })
  })
})
