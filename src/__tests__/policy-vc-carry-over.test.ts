import { describe, expect, it } from 'vitest'
import { policyVcCarryOver } from '../policy-vc-carry-over'
import type { PolicyVcRecord } from '../clients/policy-vc-store'

const record = (serviceDid: string, held?: { vcId: string; validUntil: string }): PolicyVcRecord =>
  ({
    templateDid: 'did:zid:policy-template',
    serviceDid,
    ...(held ? { held: { vc: {}, issuedAt: '2026-12-01T00:00:00Z', terms: {}, subject: {}, ...held } } : {}),
    history: [],
  }) as unknown as PolicyVcRecord

describe('policyVcCarryOver', () => {
  it('names each PolicyVC held, with its end date, after the cascade re-dated it', () => {
    const out = policyVcCarryOver(
      [record('did:zid:svc-a', { vcId: 'pvc-a2', validUntil: '2027-12-01T00:00:00Z' }), record('did:zid:svc-gone')],
      {
        action: 'redate',
        validUntil: '2027-12-01T00:00:00Z',
        services: [{ templateDid: 'did:zid:policy-template', serviceDid: 'did:zid:svc-a', status: 'reissued', vcId: 'pvc-a2', validUntil: '2027-12-01T00:00:00Z' }],
      },
    )
    expect(out?.policyVcs).toEqual([
      { serviceDid: 'did:zid:svc-a', templateDid: 'did:zid:policy-template', vcId: 'pvc-a2', validUntil: '2027-12-01T00:00:00Z' },
    ])
    expect(out?.message).toContain('Tell the owner')
    expect(out?.message).toContain('did:zid:svc-a')
    expect(out?.message).toContain('2027-12-01')
    expect(out?.message).not.toContain('still')
  })

  it('a PolicyVC whose re-date failed or waits for a retry is still carried over, its end date marked pending', () => {
    const out = policyVcCarryOver(
      [
        record('did:zid:svc-a', { vcId: 'pvc-a', validUntil: '2027-06-01T00:00:00Z' }),
        record('did:zid:svc-b', { vcId: 'pvc-b', validUntil: '2027-12-01T00:00:00Z' }),
      ],
      {
        action: 'redate',
        validUntil: '2027-12-01T00:00:00Z',
        services: [
          { templateDid: 'did:zid:policy-template', serviceDid: 'did:zid:svc-a', status: 'retry', reason: 'MBI down' },
          { templateDid: 'did:zid:policy-template', serviceDid: 'did:zid:svc-b', status: 'unchanged' },
        ],
      },
    )
    expect(out?.policyVcs).toEqual([
      expect.objectContaining({ serviceDid: 'did:zid:svc-a', endDatePending: true }),
      expect.not.objectContaining({ endDatePending: true }),
    ])
    expect(out?.message).toContain('did:zid:svc-a')
    expect(out?.message).toMatch(/end date .*still/i)
    expect(out?.message).not.toContain('MBI down')
  })

  it('a cascade run that did not finish (or none seen) marks every end date pending', () => {
    const held = [record('did:zid:svc-a', { vcId: 'pvc-a', validUntil: '2027-06-01T00:00:00Z' })]
    for (const cascade of [{ action: 'deferred', reason: 'x' } as const, undefined]) {
      expect(policyVcCarryOver(held, cascade)?.policyVcs).toEqual([expect.objectContaining({ endDatePending: true })])
    }
  })

  it('dates already in line: carried over, nothing pending', () => {
    const out = policyVcCarryOver([record('did:zid:svc-a', { vcId: 'pvc-a', validUntil: '2027-06-01T00:00:00Z' })], { action: 'none', reason: 'in_line' })
    expect(out?.policyVcs).toEqual([expect.not.objectContaining({ endDatePending: true })])
  })

  it('no PolicyVC held, or all revoked: no notice', () => {
    expect(policyVcCarryOver([record('did:zid:svc-gone')], { action: 'none', reason: 'no_policy_vc' })).toBeUndefined()
    expect(
      policyVcCarryOver([record('did:zid:svc-a', { vcId: 'pvc-a', validUntil: '2027-06-01T00:00:00Z' })], { action: 'revoke_all', services: [] }),
    ).toBeUndefined()
  })
})
