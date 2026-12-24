import { describe, it, expect } from 'vitest'
import { resolveTemplateAlias, deriveTemplateAttributes, validateTemplateAttributes, resolvePassDesignId, isVerifiedAgentCertName, agentCertKindOfName } from '../template-aliases'

// Testnet and mainnet: Basic Agent Cert 1.0.0. The mainnet AI Birthcert 2.0.0 it replaced (LEGACY_MAINNET_ID) is no
// longer resolved to.
const TESTNET_ID = 'did:zid:4f6de1238e749adcabc3302aa671bf263e8f65bf66e4b67f248731d8244f89d2'
const OLD_TESTNET_BIRTHCERT_ID = 'did:zid:3c0fb79adff08e14e06dcd6e3243205010dd65f533434a3d96c55575d1d3d959'
const MAINNET_ID = 'did:zid:f57f2270df54fab42e8ae95d21853bff5cd0ed755a668a3bf54e72d8a00bbe91'
const LEGACY_MAINNET_ID = 'did:zid:19091d19049abb8869b4b8e2f4a887bd1d1d86e5f5ebd0c8297000255f67765b'
const BASIC_TESTNET_PASS_DESIGN_ID = 'did:zid:c710e55bc93bbf444a2ac7ee9932994ab5d6a5e03599390b4c8f6cbce22b5fc9'
const OLD_BIRTHCERT_TESTNET_PASS_DESIGN_ID = 'did:zid:bb7202482ef6053be6d46ad8e2190b0ba1e3b2024d24ce7f37bc4c3747e2378f'
const BASIC_MAINNET_PASS_DESIGN_ID = 'did:zid:ff04c93a9906059ade4dfb95e724a1a47cdf43cf55bd3bfb121376958ab604c2'
const BIRTHCERT_MAINNET_PASS_DESIGN_ID = 'did:zid:717f726afd240e13bcdf2b450b13881e62ad357725f599457faf267192d0c228'

describe('resolveTemplateAlias', () => {
  it('resolves "AI Birthcert" to the testnet id on a testnet network', () => {
    expect(resolveTemplateAlias('AI Birthcert', 'zetrix:testnet')).toBe(TESTNET_ID)
  })

  it('resolves "ai-birthcert" to the mainnet id on a mainnet network', () => {
    expect(resolveTemplateAlias('ai-birthcert', 'zetrix:mainnet')).toBe(MAINNET_ID)
  })

  it('resolves "birth cert" (space-separated) to the testnet id', () => {
    expect(resolveTemplateAlias('birth cert', 'zetrix:testnet')).toBe(TESTNET_ID)
  })

  it('resolves "Birth Certificate" (longer phrasing) to the testnet id', () => {
    expect(resolveTemplateAlias('Birth Certificate', 'zetrix:testnet')).toBe(TESTNET_ID)
  })

  it('resolves "AI_BIRTH_CERT" (underscore-separated, upper case) to the testnet id', () => {
    expect(resolveTemplateAlias('AI_BIRTH_CERT', 'zetrix:testnet')).toBe(TESTNET_ID)
  })

  it('passes through a raw did:zid:... input unresolved (returns undefined)', () => {
    expect(resolveTemplateAlias('did:zid:someOtherTemplate', 'zetrix:testnet')).toBeUndefined()
  })

  it('returns undefined for an unrelated string with no matching alias', () => {
    expect(resolveTemplateAlias('agent-identity', 'zetrix:testnet')).toBeUndefined()
  })

  it('treats a network string without "testnet" as mainnet', () => {
    expect(resolveTemplateAlias('AI Birthcert', 'zetrix:mainnet')).toBe(MAINNET_ID)
  })
})

describe('resolvePassDesignId', () => {
  it('resolves the Basic Agent Cert testnet pass design id from the alias name', () => {
    expect(resolvePassDesignId('AI Birthcert', 'zetrix:testnet')).toBe(BASIC_TESTNET_PASS_DESIGN_ID)
  })

  it('resolves the mainnet Basic Agent Cert pass design (not the legacy AI Birthcert one)', () => {
    expect(resolvePassDesignId('AI Birthcert', 'zetrix:mainnet')).toBe(BASIC_MAINNET_PASS_DESIGN_ID)
    expect(resolvePassDesignId('AI Birthcert', 'zetrix:mainnet')).not.toBe(BIRTHCERT_MAINNET_PASS_DESIGN_ID)
  })

  it('resolves it from the already-resolved raw testnet templateId too', () => {
    expect(resolvePassDesignId(TESTNET_ID, 'zetrix:testnet')).toBe(BASIC_TESTNET_PASS_DESIGN_ID)
  })

  it('resolves it from the raw mainnet Basic Agent Cert id, and none from the legacy AI Birthcert id', () => {
    expect(resolvePassDesignId(MAINNET_ID, 'zetrix:mainnet')).toBe(BASIC_MAINNET_PASS_DESIGN_ID)
    expect(resolvePassDesignId(LEGACY_MAINNET_ID, 'zetrix:mainnet')).toBeUndefined()
  })

  it('returns undefined for a templateId that is not the Basic Birthcert (no passDesignId for other templates)', () => {
    expect(resolvePassDesignId('did:zid:someOtherTemplate', 'zetrix:testnet')).toBeUndefined()
    expect(resolvePassDesignId('agent-identity', 'zetrix:testnet')).toBeUndefined()
  })
})

// the mainnet entry is the Basic Agent Cert, the same schema as testnet's, so the AI Birthcert's
// id <- agentUsername derivation and its dob / countryOfOrigin checks are gone from mainnet too.
describe('the mainnet Basic Agent Cert entry (the same schema as testnet)', () => {
  it('derives nothing, by name or raw id', () => {
    const attrs = { agentName: 'Agent 007', agentUsername: 'agent-007' }
    expect(deriveTemplateAttributes('AI Birthcert', 'zetrix:mainnet', attrs)).toEqual(attrs)
    expect(deriveTemplateAttributes(MAINNET_ID, 'zetrix:mainnet', attrs)).toEqual(attrs)
    expect(deriveTemplateAttributes(LEGACY_MAINNET_ID, 'zetrix:mainnet', attrs)).toEqual(attrs)
  })

  it('validates nothing locally', () => {
    expect(validateTemplateAttributes('AI Birthcert', 'zetrix:mainnet', { dob: 'bad', countryOfOrigin: 'Narnia' })).toEqual([])
    expect(validateTemplateAttributes(MAINNET_ID, 'zetrix:mainnet', { dob: '17/05/1990' })).toEqual([])
  })
})

describe('the testnet Basic Agent Cert entry (agentName + agentPurpose only)', () => {
  it('derives nothing: there is no id to copy agentUsername into', () => {
    const attrs = { agentName: 'Agent 007', agentUsername: 'agent-007' }
    expect(deriveTemplateAttributes('AI Birthcert', 'zetrix:testnet', attrs)).toEqual(attrs)
    expect(deriveTemplateAttributes(TESTNET_ID, 'zetrix:testnet', attrs)).toEqual(attrs)
  })

  it('validates nothing: dob and countryOfOrigin are not in the schema, so they are not checked here', () => {
    expect(validateTemplateAttributes('AI Birthcert', 'zetrix:testnet', { dob: 'bad', countryOfOrigin: 'Narnia' })).toEqual([])
    expect(validateTemplateAttributes(TESTNET_ID, 'zetrix:testnet', { dob: '17/05/1990' })).toEqual([])
  })

  it('carries the new testnet pass design id', () => {
    expect(resolvePassDesignId(TESTNET_ID, 'zetrix:testnet')).toBe(BASIC_TESTNET_PASS_DESIGN_ID)
    expect(resolvePassDesignId(TESTNET_ID, 'zetrix:testnet')).not.toBe(OLD_BIRTHCERT_TESTNET_PASS_DESIGN_ID)
  })

  it('no longer recognises the retired testnet AI Birthcert template id', () => {
    expect(resolvePassDesignId(OLD_TESTNET_BIRTHCERT_ID, 'zetrix:testnet')).toBeUndefined()
    expect(deriveTemplateAttributes(OLD_TESTNET_BIRTHCERT_ID, 'zetrix:testnet', { agentUsername: 'a' })).toEqual({ agentUsername: 'a' })
  })

  it('does not match a raw id across networks', () => {
    expect(resolvePassDesignId(TESTNET_ID, 'zetrix:mainnet')).toBeUndefined()
    expect(resolvePassDesignId(MAINNET_ID, 'zetrix:testnet')).toBeUndefined()
  })
})

describe('Agent Cert names', () => {
  it.each(['Basic Agent Cert', 'agent cert', 'agent-cert', 'AGENT_CERT', 'BasicAgentCert'])('%s is the Basic one and resolves per network', (name) => {
    expect(agentCertKindOfName(name)).toBe('basic')
    expect(resolveTemplateAlias(name, 'zetrix:testnet')).toBe(TESTNET_ID)
    expect(resolveTemplateAlias(name, 'zetrix:mainnet')).toBe(MAINNET_ID)
    expect(resolvePassDesignId(name, 'zetrix:testnet')).toBe(BASIC_TESTNET_PASS_DESIGN_ID)
  })

  it.each(['Verified Agent Cert', 'verified_agent_cert', 'VerifiedAgentCert', 'Agent Cert (verified)'])(
    '%s is the Verified one and resolves to no template',
    (name) => {
      expect(agentCertKindOfName(name)).toBe('verified')
      expect(isVerifiedAgentCertName(name)).toBe(true)
      expect(resolveTemplateAlias(name, 'zetrix:testnet')).toBeUndefined()
      expect(resolveTemplateAlias(name, 'zetrix:mainnet')).toBeUndefined()
    },
  )

  it('Verified basic Agent Cert is unclear and resolves to no template', () => {
    expect(agentCertKindOfName('Verified basic Agent Cert')).toBe('unclear')
    expect(resolveTemplateAlias('Verified basic Agent Cert', 'zetrix:testnet')).toBeUndefined()
  })

  it('an unrelated name mentioning only "agent" is not the agent credential', () => {
    expect(agentCertKindOfName('agent identity')).toBeUndefined()
  })
})

// "Verified AI Birthcert" contains "birthcert", so it resolved to the BASIC template.
describe('a Verified AI Birthcert name never resolves to the Basic template', () => {
  it.each(['Verified AI Birthcert', 'verified_ai_birthcert', 'verified birthcert', 'VERIFIED-AI-BIRTH-CERT', 'AI Birthcert (Verified)'])(
    '%s is the Verified one and does not resolve to the Basic template',
    (name) => {
      expect(isVerifiedAgentCertName(name)).toBe(true)
      expect(resolveTemplateAlias(name, 'zetrix:testnet')).toBeUndefined()
    },
  )

  it.each(['AI Birthcert', 'Basic AI Birthcert', 'ai-birthcert', 'non-verified AI Birthcert', 'unverified birthcert', 'not verified birthcert'])(
    '%s is not the Verified one and still resolves to the Basic template',
    (name) => {
      expect(isVerifiedAgentCertName(name)).toBe(false)
      expect(resolveTemplateAlias(name, 'zetrix:testnet')).toBe(TESTNET_ID)
    },
  )

  it('a raw did:zid id and an unrelated name are not the Verified one', () => {
    expect(isVerifiedAgentCertName(TESTNET_ID)).toBe(false)
    expect(isVerifiedAgentCertName('verified passport')).toBe(false)
  })
})

// Review R1 (L4): verification wording means Verified; negated or self-declared wording means Basic.
describe('the Verified name check reads verification wording and negation', () => {
  it.each(['birthcert verification', 'AI Birthcert (verify with MyDigital ID)', 'MyDigital ID AI Birthcert', 'MyID verified birthcert', 'Onfido Agent Cert'])(
    '%s is the Verified one',
    (name) => {
      expect(isVerifiedAgentCertName(name)).toBe(true)
      expect(resolveTemplateAlias(name, 'zetrix:testnet')).toBeUndefined()
    },
  )

  it.each([
    'AI Birthcert, not yet verified',
    'AI Birthcert not MyDigital ID verified',
    'self-verified birthcert',
    'self-declared AI Birthcert',
    'AI Birthcert without verification',
  ])('%s is not the Verified one', (name) => {
    expect(isVerifiedAgentCertName(name)).toBe(false)
    expect(resolveTemplateAlias(name, 'zetrix:testnet')).toBe(TESTNET_ID)
  })
})

// Re-review follow-up: a name with both kinds of wording is unclear, not Basic.
describe('agentCertKindOfName', () => {
  it.each([
    // R3: a negator cancels the word after it, Basic wording too, so these say Verified twice over.
    ['Verified AI Birthcert, not the basic one', 'verified'],
    ['Verified AI Birthcert (not self-declared)', 'verified'],
    ['AI Birthcert, not self-declared but verified', 'verified'],
    ['Verified basic AI Birthcert', 'unclear'],
    ['AI Birthcert verifiable credential', 'basic'],
    ['AI Birthcert with no verification', 'basic'],
    ['Verified AI Birthcert', 'verified'],
    ['AI Birthcert', 'basic'],
    ['verified passport', undefined],
  ])('%s -> %s', (name, kind) => {
    expect(agentCertKindOfName(name)).toBe(kind)
  })

  it('an unclear name resolves to no template, so it is never quietly issued as the Basic one', () => {
    expect(resolveTemplateAlias('Verified basic AI Birthcert', 'zetrix:testnet')).toBeUndefined()
    expect(isVerifiedAgentCertName('Verified basic AI Birthcert')).toBe(false)
  })
})

// whole-word matching sent names written without separators to Basic.
describe('Verified names without separators', () => {
  it.each(['VerifiedAIBirthcert', 'verifiedaibirthcert', 'MyIDverified birthcert', 'MyDigitalID AI Birthcert', 'AIBirthcertVerified'])(
    '%s is the Verified one and never resolves to the Basic template',
    (name) => {
      expect(agentCertKindOfName(name)).toBe('verified')
      expect(resolveTemplateAlias(name, 'zetrix:testnet')).toBeUndefined()
    },
  )

  it.each(['AIBirthcertVerifiable', 'unverifiedaibirthcert', 'nonverified birthcert'])('%s is not the Verified one', (name) => {
    expect(agentCertKindOfName(name)).toBe('basic')
  })
})

// a negation written inside one word is seen too.
describe('a negation inside one word means Basic', () => {
  it.each(['AIBirthcertNotVerified', 'AIBirthcertUnverified', 'SelfVerifiedAIBirthcert', 'aibirthcertnonverified'])('%s is the Basic one', (name) => {
    expect(agentCertKindOfName(name)).toBe('basic')
  })

  it.each(['VerifiedAIBirthcert', 'MyIDverified birthcert', 'AIBirthcertVerified'])('%s is still the Verified one', (name) => {
    expect(agentCertKindOfName(name)).toBe('verified')
  })
})
