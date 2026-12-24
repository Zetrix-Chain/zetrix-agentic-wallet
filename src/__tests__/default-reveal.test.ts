import { describe, it, expect } from 'vitest'
import { AGENT_CERT_TEMPLATES, defaultRevealPaths } from '../agent-cert-templates'
import { defaultRevealFor } from '../default-reveal'

const agentCertVerified = { credentialSubject: { '(azw)VerifiedAgentCert': { agentName: 'a' } } }

describe('the standard set create_verification_qr reveals', () => {
  // the set follows the credential's claim root, not the network (dotted mainnet roots: dotted-claim-root.test.ts).
  describe('for an Agent Cert credential, on either network', () => {
    it('is agentName, evidenceProvider and ownerVerified for the Verified Agent Cert', () => {
      const expected = ['(azw)VerifiedAgentCert.agentName', '(azw)VerifiedAgentCert.evidenceProvider', '(azw)VerifiedAgentCert.ownerVerified']
      expect(defaultRevealFor('verified', agentCertVerified)).toEqual(expected)
      expect(defaultRevealFor('verified')).toEqual(expected)
    })

    it('is the agent name alone for the Basic Agent Cert', () => {
      expect(defaultRevealFor('basic')).toEqual(['(azw)BasicAgentCert.agentName'])
    })
  })

  // The point of a default is that it is safe to apply without asking: nothing about the owner as a person.
  it.each(['ownerName', 'ownerId', 'ownerIdType', 'ownerPhoneNumber', 'dob', 'dateOfBirth', 'ownerReference', 'ownerAddress', 'evidenceReference'])(
    'never includes %s',
    (field) => {
      for (const path of AGENT_CERT_TEMPLATES.flatMap(defaultRevealPaths)) {
        expect(path.endsWith('.' + field)).toBe(false)
      }
    },
  )

  it('hands out a copy, so a caller cannot change the standard set', () => {
    for (const vc of [undefined, agentCertVerified]) {
      const copy = defaultRevealFor('verified', vc)
      copy.push('(azw)VerifiedAgentCert.ownerDid')
      expect(defaultRevealFor('verified', vc)).not.toContain('(azw)VerifiedAgentCert.ownerDid')
      const basic = defaultRevealFor('basic', vc)
      basic.push('x.dob')
      expect(defaultRevealFor('basic', vc)).not.toContain('x.dob')
    }
  })
})
