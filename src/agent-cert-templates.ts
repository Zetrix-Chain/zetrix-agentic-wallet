/**
 * The Agent Cert template ids, per network, and the AI Birthcert ids they replaced.
 *
 * Both networks issue Agent Cert. The legacy AI Birthcert is no longer accepted on either network, as on the gateway: none is
 * issued, and one the wallet still stores is not found as held, presented or renewed. Its ids
 * and roots stay only to refuse it.
 */

export type AgentCertKind = 'basic' | 'verified'

/**
 * Testnet Agent Cert template ids: "(AZW) Basic Agent Cert" 2.0.0 and "(AZW) Verified Agent Cert" 2.0.0, read from the testnet
 * template registry (ZTX3JszqPgRUx743SAp7q7zURfjvkWuH2FMEz) on 2026-12-24. They replace Basic Agent Cert 1.0.0
 * (did:zid:3156551c…, which MBI no longer issues or presents) and Verified Agent Cert 1.1.0 (did:zid:6275ce61…). The issuer
 * builds the claim root from the template name (ms-credential `toCamelCaseKey`: lower-cased, first word kept, the others
 * capitalised, spaces dropped), so the roots are `(azw)BasicAgentCert` and `(azw)VerifiedAgentCert`, parentheses included.
 * Basic holds only agentName (mandatory). Verified holds id, agentName, ownerVerified, ownerDid, evidenceProvider,
 * evidenceAssuranceLevel and evidenceDate (all mandatory), and ownerType, ownerConsent and evidenceMethod.
 */
/** (AZW) Basic Agent Cert 2.0.0 (testnet). Its pass design is in template-aliases.ts. */
export const TESTNET_AGENT_CERT_BASIC_TEMPLATE_ID = 'did:zid:4f6de1238e749adcabc3302aa671bf263e8f65bf66e4b67f248731d8244f89d2'
/** (AZW) Verified Agent Cert 2.0.0 (testnet). */
export const TESTNET_AGENT_CERT_VERIFIED_TEMPLATE_ID = 'did:zid:e5632efa730f2ab9e9939c4f45d5a9fa7f401c9e5782510bc6435e1224b9b526'

/**
 * Mainnet Agent Cert template ids, read from the mainnet template registry (ZTX3GqJM1U6ifMPonwD4fGvrgoTKJua7b2cKX) on
 * 2026-12-15. Their names carry the version ("Basic Agent Cert 1.0.0"), and the issuer builds the claim root from the name,
 * so the roots do too: `basicAgentCert1.0.0` and `verifiedAgentCert1.0.0`, each one key with dots in it. Basic has agentName
 * (mandatory) and agentPurpose, with nothing derived or locally validated. Verified has `dateOfBirth` and
 * `evidenceVerificationDate` and no `ownerId` or `evidenceMethod`. AGENT_CERT_VERIFIED_TEMPLATE_ID still overrides the
 * Verified one.
 */
/** Basic Agent Cert 1.0.0 (mainnet). Its pass design is in template-aliases.ts. */
export const MAINNET_AGENT_CERT_BASIC_TEMPLATE_ID = 'did:zid:f57f2270df54fab42e8ae95d21853bff5cd0ed755a668a3bf54e72d8a00bbe91'
/** Verified Agent Cert 1.0.0 (mainnet). */
export const MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID = 'did:zid:9496ff2191057a607ff9a05612f46db64938d77784b391d882693bfe337a0857'

/** Basic AI Birthcert 2.0.0 (mainnet, legacy). Claims under `aiBirthcert`. No longer issued or accepted. */
export const LEGACY_MAINNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID = 'did:zid:19091d19049abb8869b4b8e2f4a887bd1d1d86e5f5ebd0c8297000255f67765b'
/**
 * Verified AI Birthcert 1.0.0 (mainnet, legacy), read from the mainnet template registry (ZTX3GqJM1U6ifMPonwD4fGvrgoTKJua7b2cKX)
 * on 2026-10-22. Claims under `verifiedAiBirthcert`. No longer issued or accepted.
 */
export const LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID = 'did:zid:2d8f9476809fe20de103c43438f738a122ef53665e0b615b7414bdf1f1b19b52'

/** Basic AI Birthcert 2.0.0 (testnet, legacy), read from chain on 2026-08-05. Claims under `aiBirthcert`. No longer issued or accepted. */
export const LEGACY_TESTNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID = 'did:zid:3c0fb79adff08e14e06dcd6e3243205010dd65f533434a3d96c55575d1d3d959'
/**
 * Verified AI Birthcert (testnet, legacy), read from chain on 2026-08-05; the wallet's testnet Verified template until 2026-11-27.
 * Claims under `verifiedAiBirthcert`. No longer issued or accepted.
 */
export const LEGACY_TESTNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID = 'did:zid:9641ee92552e9bcec672f300b071ff86d340ac78c83c225e95971cab8108fb80'

/** Every legacy AI Birthcert template, per network and kind. Only ever used to refuse one. */
const LEGACY_AI_BIRTHCERT_TEMPLATES: ReadonlyArray<{ templateId: string; network: 'testnet' | 'mainnet'; kind: AgentCertKind }> = [
  { templateId: LEGACY_MAINNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, network: 'mainnet', kind: 'verified' },
  { templateId: LEGACY_MAINNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID, network: 'mainnet', kind: 'basic' },
  { templateId: LEGACY_TESTNET_VERIFIED_AI_BIRTHCERT_TEMPLATE_ID, network: 'testnet', kind: 'verified' },
  { templateId: LEGACY_TESTNET_BASIC_AI_BIRTHCERT_TEMPLATE_ID, network: 'testnet', kind: 'basic' },
]

/** One template the wallet recognises, and what it needs to know to find and reveal the claims of a credential issued under it. */
export interface AgentCertTemplate {
  templateId: string
  network: 'testnet' | 'mainnet'
  kind: AgentCertKind
  /** The one key of `credentialSubject` the claims sit under. It may contain dots, which are part of the key. */
  root: string
  /** The claims under `root` revealed when nobody says which: who the agent is and that it was checked, nothing about the owner. */
  defaultReveal: readonly string[]
}

const VERIFIED_REVEAL = ['agentName', 'evidenceProvider', 'ownerVerified'] as const

/**
 * Every Agent Cert template the wallet recognises, in order of preference within a network and kind. A new template version is
 * a new row. Roots are matched exactly: a version with no row here is not recognised, because its claims are not known.
 */
export const AGENT_CERT_TEMPLATES: readonly AgentCertTemplate[] = [
  { templateId: TESTNET_AGENT_CERT_VERIFIED_TEMPLATE_ID, network: 'testnet', kind: 'verified', root: '(azw)VerifiedAgentCert', defaultReveal: VERIFIED_REVEAL },
  { templateId: TESTNET_AGENT_CERT_BASIC_TEMPLATE_ID, network: 'testnet', kind: 'basic', root: '(azw)BasicAgentCert', defaultReveal: ['agentName'] },
  { templateId: MAINNET_AGENT_CERT_VERIFIED_TEMPLATE_ID, network: 'mainnet', kind: 'verified', root: 'verifiedAgentCert1.0.0', defaultReveal: VERIFIED_REVEAL },
  { templateId: MAINNET_AGENT_CERT_BASIC_TEMPLATE_ID, network: 'mainnet', kind: 'basic', root: 'basicAgentCert1.0.0', defaultReveal: ['agentName'] },
]

/** The template's default claims as full paths under `credentialSubject`. */
export function defaultRevealPaths(template: AgentCertTemplate): string[] {
  return template.defaultReveal.map((claim) => `${template.root}.${claim}`)
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The claims object of `vc` under `template`'s root, or undefined when it has none. */
export function claimsUnder(template: AgentCertTemplate, vc: unknown): Record<string, unknown> | undefined {
  if (!isRecord(vc) || !isRecord(vc.credentialSubject)) return undefined
  const claims = vc.credentialSubject[template.root]
  return isRecord(claims) ? claims : undefined
}

/** The claim roots of the legacy AI Birthcert templates. */
const LEGACY_ROOTS = ['verifiedAiBirthcert', 'aiBirthcert'] as const

/** True when `vc` is a legacy AI Birthcert, read from its claim root. */
export function isLegacyAiBirthcert(vc: unknown): boolean {
  const subject = isRecord(vc) ? vc.credentialSubject : undefined
  return isRecord(subject) && LEGACY_ROOTS.some((root) => Object.prototype.hasOwnProperty.call(subject, root))
}

/** The stable code that starts every refusal to issue a new credential under a legacy AI Birthcert template. */
export const AI_BIRTHCERT_RETIRED = 'AI_BIRTHCERT_RETIRED'

/** The refusal text, code first. Says nothing was paid, what to use instead, and that the old certificate is no longer accepted. */
export function aiBirthcertRetiredMessage(kind: AgentCertKind): string {
  const instead =
    kind === 'verified'
      ? 'Use the Verified Agent Cert instead (request_agent_cert_verification).'
      : 'Use the Basic Agent Cert instead (the template name "Agent Cert").'
  return (
    `${AI_BIRTHCERT_RETIRED}: This is the old ${kind === 'verified' ? 'Verified' : 'Basic'} template, which is no longer issued. ` +
    `Nothing was paid and nothing was sent. ${instead} A certificate already issued under the old template is no longer accepted.`
  )
}

/**
 * The refusal for issuing (or pricing) `templateId` on `network`, or undefined when it may go ahead: a legacy AI Birthcert
 * template of that network, which Agent Cert replaces, is refused.
 */
export function legacyIssuanceRefusal(templateId: string | undefined, network: string): string | undefined {
  const on = network.includes('testnet') ? 'testnet' : 'mainnet'
  const id = templateId?.trim().toLowerCase()
  const legacy = LEGACY_AI_BIRTHCERT_TEMPLATES.find((t) => t.network === on && t.templateId === id)
  return legacy ? aiBirthcertRetiredMessage(legacy.kind) : undefined
}
