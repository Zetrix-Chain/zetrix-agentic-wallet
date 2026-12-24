/**
 * "Does this wallet already hold a valid copy of this credential?" — answered locally and for free.
 *
 * It looks at the credentials the wallet has SAVED (the same cache subscribe_and_issue and
 * check_agent_cert_verification write to), under the template the credential is issued from. It makes no network call,
 * and it counts a credential as held only while it is still valid: an expired one is not worth keeping, and buying a new
 * one is then the right move. One exception: an expired Verified Agent Cert it can name is reported with
 * `expired: true`, because a new one replaces it and SSIVC prices a replacement as one (PRD v1.3.2 BR-07).
 *
 * What it cannot see: a credential that was paid for and issued but never collected with check_agent_cert_verification
 * is not in the cache yet. The paid request_agent_cert_verification call has the heavier guard for that case, which also
 * consults the session store; this is the cheap check that lets the free preflight say "you already have one" before the
 * agent has asked the user for anything.
 *
 * A legacy AI Birthcert, on either network, does not count as held: it is no longer accepted. It is
 * read from the claim root, because one can sit under the current Verified template's cache entry (collected before the
 * template changed), not only under its own.
 */

import { isLegacyAiBirthcert } from './agent-cert-templates.js'
import { isVcValid, type VcCacheStore } from './clients/vc-cache.js'
import { resolveTemplateAlias } from './template-aliases.js'
import { isVerifiedAgentCertCredential, type HeldCredential } from './orchestrator/preflight.js'

export interface HeldCredentialFinderDeps {
  cache: VcCacheStore
  network: string
  /** The Verified credential's own templateId; undefined means nothing can be said. */
  verifiedTemplateId?: string
  now?: () => Date
}

export function createHeldCredentialFinder(deps: HeldCredentialFinderDeps): (credential: string) => Promise<HeldCredential | undefined> {
  const basicTemplateId = resolveTemplateAlias('agent cert', deps.network)

  return async (credential) => {
    const isVerified = isVerifiedAgentCertCredential(credential)
    const templateId = isVerified ? deps.verifiedTemplateId : (resolveTemplateAlias(credential, deps.network) ?? credential)
    // Not a guess: with no template to look under, "nothing is held" would be a claim this cannot support.
    if (!templateId) return undefined

    const entry = await deps.cache.get(templateId)
    if (!entry || isLegacyAiBirthcert(entry.vc)) return undefined
    const expired = !isVcValid(entry, deps.now?.() ?? new Date())
    // Review: an expired Verified one it can name is reported, because a new one replaces it.
    if (expired && !(isVerified && entry.vcId)) return undefined

    const label = isVerified
      ? 'Verified Agent Cert'
      : templateId === basicTemplateId
        ? 'Basic Agent Cert'
        : `credential for template ${templateId.slice(0, 18)}…`
    return {
      label,
      ...(entry.vcId ? { vcId: entry.vcId } : {}),
      ...(entry.validUntil ? { validUntil: entry.validUntil } : {}),
      ...(expired ? { expired: true as const } : {}),
    }
  }
}
