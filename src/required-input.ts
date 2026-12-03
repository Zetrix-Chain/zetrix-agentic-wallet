/**
 * A required name input read with `.toLowerCase()` / `.trim()` before it was checked. Called without it, or
 * with a number, the tool crashed with a raw TypeError ("Cannot read properties of undefined (reading 'toLowerCase')")
 * that told the agent nothing about which input was wrong.
 *
 * Returns the refusal text when `value` is missing, empty, whitespace-only or not a string, else undefined. The text
 * names the field and what it accepts, so the agent can correct the call. Nothing is fetched, priced or paid first.
 */
export function missingNameInput(field: string, value: unknown, accepts: string): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return undefined
  const got = value === undefined ? 'it was missing' : typeof value === 'string' ? 'it was empty' : `got ${describe(value)}`
  return `${field} is required and must be a non-empty string — ${accepts}; ${got}.`
}

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  return `a ${typeof value}`
}

/** What credential_preflight's `credential` accepts. */
export const PREFLIGHT_CREDENTIAL_ACCEPTS =
  'use "verified_ai_birthcert" for the Verified AI Birthcert, or a template id (did:zid:...) or known template name such as "AI Birthcert"'

/** What a template tool's `templateId` accepts. */
export const TEMPLATE_ID_ACCEPTS = 'use a template id (did:zid:...) or a known template name such as "AI Birthcert"'
