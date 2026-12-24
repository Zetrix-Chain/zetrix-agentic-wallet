/**
 * Tool names that were renamed and still answer. ListTools advertises only the new names; a host or an
 * agent prompt that still calls an old name reaches the same handler, behind the same undeclared-input guard.
 */
export const LEGACY_TOOL_NAMES: Readonly<Record<string, string>> = Object.freeze({
  request_ai_birthcert_verification: 'request_agent_cert_verification',
  check_ai_birthcert_verification: 'check_agent_cert_verification',
})

/** The current name for `name`: an old name maps to its replacement, anything else is returned unchanged. */
export function canonicalToolName(name: string): string {
  return Object.prototype.hasOwnProperty.call(LEGACY_TOOL_NAMES, name) ? LEGACY_TOOL_NAMES[name] : name
}

/** The tool a call by `name` runs, old names included; undefined for an unknown name (never an inherited key). */
export function resolveTool<F>(tools: Record<string, F>, name: string): F | undefined {
  const canonical = canonicalToolName(name)
  return Object.prototype.hasOwnProperty.call(tools, canonical) ? tools[canonical] : undefined
}
