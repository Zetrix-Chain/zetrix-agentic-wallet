// Types for the dev-only dummy gateway's shared response builders.
export const DUMMY_CLAIMS: string[]
export const TESTNET_VERIFIED_TEMPLATE_ID: string
export function okCompat(object: unknown): { success: true; object: unknown }
export function failCompat(code: string, message: string): { success: false; messages: Array<{ type: 'ERROR'; code: string; message: string }> }
export function buildQuery(templateId: string, claims?: string[]): { credentials: Array<{ id: string; format: string; claims: Array<{ path: string[] }> }> }
export function presentationDefinition(opts: {
  baseUrl: string
  presentationId: string
  nonce: string
  templateId: string
  state?: string
  service?: { name: string; did: string }
  /** The claim names asked for under `verifiedAgentCert`; defaults to DUMMY_CLAIMS. */
  claims?: string[]
}): { success: true; object: unknown }
export function signedResultPayload(opts: { presentationId: string; verified?: boolean; claims?: Record<string, unknown>; reasonCode?: string }): string
export function submitResult(opts: { presentationId: string; payload: string; timestamp: string; reasonCode?: string }): { success: true; object: unknown }
