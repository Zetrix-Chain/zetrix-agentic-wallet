/**
 * The hosts of the Registry services this wallet has read (search_registry, get_registry_entry, pay_and_fetch with `service`),
 * so `pay_and_fetch` can refuse a URL on one of them when the agent leaves out `service` and would skip the checks.
 *
 * It only knows what it has seen in this process: a service the wallet never read is not recognised, and its URLs are paid as
 * ordinary x402 URLs. Finding out for every call would need a Registry lookup by host, which the Registry does not offer.
 * The host is compared exactly (without case, with the port); a sub-domain is a different host.
 */
import type { RegistryEntry } from '../clients/registry-client.js'

const MAX_HOSTS = 1000

export interface RegistryHosts {
  /** Remember the hosts of a service's endpoint and of its verified endpoints. */
  note(entry: Pick<RegistryEntry, 'id' | 'name' | 'endpoint'>, verifiedEndpoints?: readonly string[] | null): void
  /** The service whose host `url` is on, if the wallet has read one. */
  serviceFor(url: unknown): { id: string; name: string } | undefined
}

function hostOf(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined
  try {
    const u = new URL(url.trim())
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.host.toLowerCase() : undefined
  } catch {
    return undefined
  }
}

export function createRegistryHosts(): RegistryHosts {
  const hosts = new Map<string, { id: string; name: string }>()
  return {
    note(entry, verifiedEndpoints) {
      for (const url of [entry.endpoint, ...(verifiedEndpoints ?? [])]) {
        const host = hostOf(url)
        if (host === undefined) continue
        hosts.delete(host)
        hosts.set(host, { id: entry.id, name: entry.name })
        // Oldest first out, so a long session cannot grow it without bound.
        if (hosts.size > MAX_HOSTS) hosts.delete(hosts.keys().next().value as string)
      }
    },
    serviceFor(url) {
      const host = hostOf(url)
      return host === undefined ? undefined : hosts.get(host)
    },
  }
}
