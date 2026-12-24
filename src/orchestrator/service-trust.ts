/**
 * Before the wallet shares anything with a Registry service or pays it: the service must hold a Service Cert that has not been
 * revoked, and the URL must be one the service lists as verified.
 *
 * THE SERVICE CERT. The card names it (`zetrix.serviceCert.reference`); the wallet asks MBI whether it has been revoked, with the
 * same checker it uses for its own credentials (credential-status.ts). Unlike those, a Service Cert that cannot be checked is
 * refused: nothing is shared with, or paid to, a service whose cert the wallet could not see is good. When MBI gives no answer
 * within 5 seconds (the Registry read has the same limit), the refusal is REGISTRY_UNAVAILABLE, still failing closed; when MBI
 * answers but the status cannot be told, it is SERVICE_CERT_INVALID.
 *
 * THE ENDPOINTS. The card's `zetrix.verifiedEndpoints` (its one endpoint on a card from before the list). A URL matches a listed
 * one when the scheme, host, port and path are the same; the query and fragment are not compared, a trailing slash is ignored,
 * and the host is compared without case. No list, or one that could not be read, matches nothing.
 */
import { REGISTRY_TIMEOUT_MS, type RegistryEntry } from '../clients/registry-client.js'
import type { CredentialStatus, CredentialStatusChecker } from './credential-status.js'
import { displayServiceName } from './disclosure-consent.js'
import { ProveRefusal } from './prove-refusal.js'

const MAX_ENDPOINTS = 50
const MAX_URL_CHARS = 2048

function parsed(url: unknown): URL | undefined {
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL_CHARS) return undefined
  try {
    const u = new URL(url)
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username !== '' || u.password !== '') return undefined
    return u
  } catch {
    return undefined
  }
}

const pathOf = (u: URL): string => (u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname) || '/'

/** Whether `url` is one of the listed endpoints (see the header for the rule). */
export function isVerifiedEndpoint(url: unknown, list: readonly string[] | null | undefined): boolean {
  const u = parsed(url)
  if (!u || !list) return false
  return list.some((listed) => {
    const v = parsed(listed)
    return v !== undefined && v.protocol === u.protocol && v.host === u.host && pathOf(v) === pathOf(u)
  })
}

/**
 * A Service Cert's `verifiedEndpoints`: VC attributes are strings, so the list is compact JSON text. Null when it is not a
 * non-empty list of http(s) URLs. The wallet has no read of a Service Cert's attributes yet, so the card's list is what is used.
 */
export function parseEndpointList(text: unknown): string[] | null {
  if (typeof text !== 'string') return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ENDPOINTS) return null
  return value.every((v) => parsed(v) !== undefined) ? (value as string[]) : null
}

/** How long MBI is given to say whether a Service Cert is revoked: the same 5 seconds as the Registry read. */
export const SERVICE_CERT_CHECK_TIMEOUT_MS = REGISTRY_TIMEOUT_MS

async function statusWithin(check: CredentialStatusChecker, id: string, ms: number): Promise<CredentialStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<CredentialStatus>((resolve) => {
    timer = setTimeout(() => resolve({ state: 'unknown', reason: `MBI did not answer within ${Math.round(ms / 1000)} seconds`, unreachable: true }), ms)
  })
  try {
    return await Promise.race([check({ id }), late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Refuses unless the service's Service Cert is known not to be revoked: SERVICE_CERT_INVALID for no cert, a revoked one or one
 * MBI could not tell about; REGISTRY_UNAVAILABLE when MBI gave no answer within 5 seconds.
 */
export async function checkServiceCert(entry: Pick<RegistryEntry, 'name' | 'serviceCertId'>, check: CredentialStatusChecker | undefined): Promise<void> {
  const name = displayServiceName(entry.name)
  const invalid = (why: string, next: 'stop' | 'retry-later' = 'stop') =>
    new ProveRefusal('SERVICE_CERT_INVALID', `${why} Do not share anything with ${name} or pay it. Nothing was sent.`, next)
  if (entry.serviceCertId === null) throw invalid(`The Registry shows no Service Cert for ${name}.`)
  if (!check) throw invalid(`This wallet cannot check the Service Cert of ${name}.`)
  const status = await statusWithin(check, entry.serviceCertId, SERVICE_CERT_CHECK_TIMEOUT_MS)
  if (status.state === 'unknown' && status.unreachable) {
    throw new ProveRefusal(
      'REGISTRY_UNAVAILABLE',
      `The Service Cert of ${name} cannot be checked right now (${status.reason}). Do not share anything with ${name} or pay it; try again later. Nothing was sent.`,
      'retry-later',
    )
  }
  if (status.state === 'revoked') throw invalid(`The Service Cert of ${name} has been revoked${status.revokedAt ? ` (since ${status.revokedAt})` : ''}.`)
  if (status.state === 'unknown') throw invalid(`The Service Cert of ${name} could not be checked (${status.reason}).`, 'retry-later')
}

/** Refuses (ENDPOINT_NOT_VERIFIED) unless `url` is on the service's list of verified endpoints. */
export function checkEndpoint(entry: Pick<RegistryEntry, 'name'>, url: unknown, list: readonly string[] | null): void {
  if (isVerifiedEndpoint(url, list)) return
  const name = displayServiceName(entry.name)
  const why = list
    ? `This URL is not one ${name} lists as verified in the Registry.`
    : `The list of verified endpoints on the Registry card of ${name} cannot be read, so none of its URLs may be called.`
  throw new ProveRefusal('ENDPOINT_NOT_VERIFIED', `${why} Do not call it. Nothing was sent.`, 'stop')
}
