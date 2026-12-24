/**
 * What create_verification_qr reveals when the caller does not say.
 *
 * The wallet, not the model, chooses which credential is presented, so the model cannot know the attribute names
 * to ask for — and left to guess it could reach for personal fields or reveal everything. So each supported
 * credential has a fixed minimal set: enough to show who the agent is and that it was checked, and nothing about
 * the owner as a person. Anything beyond it has to be asked for by name, or with revealAll.
 *
 * The sets are in the template table (agent-cert-templates.ts). The set follows the credential's own claim root, not the
 * network: an Agent Cert gets the Agent Cert claims under whichever root its template gave it.
 */
import { AGENT_CERT_TEMPLATES, claimsUnder, defaultRevealPaths, type AgentCertKind } from './agent-cert-templates.js'

/** The credentials create_verification_qr presents for human verification. */
export type VerifiableCredentialKind = AgentCertKind

/**
 * The standard set for `kind` as full claim paths: that of the template whose root `vc` carries. Without a recognised root (no
 * `vc`, or its claims are out of view) it is the first template of the kind, and the caller's own checks decide what happens.
 */
export function defaultRevealFor(kind: VerifiableCredentialKind, vc?: unknown): string[] {
  const templates = AGENT_CERT_TEMPLATES.filter((t) => t.kind === kind)
  const template = templates.find((t) => claimsUnder(t, vc) !== undefined) ?? templates[0]
  return defaultRevealPaths(template)
}
