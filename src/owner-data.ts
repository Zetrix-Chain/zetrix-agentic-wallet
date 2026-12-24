/**
 * Keeps the owner's personal data out of what the AI model reads.
 *
 * A Verified Agent Cert and an Identity VC carry claims about the owner as a person: name, ID number and its type, phone number,
 * date of birth, document details, country. None of them goes into a tool result. They stay in the wallet, and the only way one
 * leaves is prove_identity, after the owner has said yes to the service that asked (see orchestrator/disclosure-consent.ts).
 *
 * Applied once, where a result is turned into the content the model reads (tool-result.ts), so every tool is covered, including
 * one added later. The result the tool returned is not changed: the wallet still holds and presents the signed credential.
 *
 * A credential is judged by its claims. One that holds a known owner claim anywhere in its credentialSubject keeps only the claims
 * known to say nothing about the owner as a person (fail closed: an unknown claim in it is withheld too), and says how many it held
 * back in `ownerDataWithheld`. A credential with no owner claim in it (a Basic Agent Cert, a PolicyVC) is left as it is. A known
 * owner claim found outside any credential is dropped as well.
 */

/** Claims about the owner as a person. Any one of them marks a credential as holding owner data. */
const OWNER_CLAIMS: ReadonlySet<string> = new Set([
  'ownerName',
  'ownerId',
  'ownerIdType',
  'ownerPhoneNumber',
  'dob',
  'dateOfBirth',
  'documentNumber',
  'issuingCountry',
  'countryOfOrigin',
])

/**
 * The claims that stay visible in a credential holding owner data: who the agent is, that and how its owner was checked, and
 * identifiers. Everything else in such a credential is withheld.
 */
const SHOWN_CLAIMS: ReadonlySet<string> = new Set([
  'id',
  'agentName',
  'agentPurpose',
  'agentUsername',
  'agentDid',
  'ownerType',
  'ownerVerified',
  'ownerConsent',
  'ownerDid',
  'ownerReference',
  'evidenceProvider',
  'evidenceMethod',
  'evidenceAssuranceLevel',
  'evidenceDate',
  'evidenceVerificationDate',
])

type Json = Record<string, unknown>
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

function holdsOwnerClaim(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsOwnerClaim)
  if (!isRecord(value)) return false
  return Object.entries(value).some(([k, v]) => OWNER_CLAIMS.has(k) || holdsOwnerClaim(v))
}

/** The shown claims of a credentialSubject (nested claim roots kept as objects), and how many leaves were held back. */
function shownClaims(subject: Json): { kept: Json; withheld: number } {
  const kept: Json = {}
  let withheld = 0
  for (const [k, v] of Object.entries(subject)) {
    if (isRecord(v)) {
      const inner = shownClaims(v)
      kept[k] = inner.kept
      withheld += inner.withheld
    } else if (SHOWN_CLAIMS.has(k)) {
      kept[k] = v
    } else {
      withheld += 1
    }
  }
  return { kept, withheld }
}

/** A copy of `value` with the owner's personal data taken out. `value` itself is not changed. */
export function withoutOwnerData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutOwnerData)
  if (!isRecord(value)) return value
  if (isRecord(value.credentialSubject) && holdsOwnerClaim(value.credentialSubject)) {
    const { kept, withheld } = shownClaims(value.credentialSubject)
    const rest: Json = {}
    for (const [k, v] of Object.entries(value)) if (k !== 'credentialSubject') rest[k] = withoutOwnerData(v)
    return { ...rest, credentialSubject: kept, ownerDataWithheld: withheld }
  }
  const out: Json = {}
  for (const [k, v] of Object.entries(value)) {
    if (OWNER_CLAIMS.has(k)) continue
    out[k] = withoutOwnerData(v)
  }
  return out
}
