/**
 * An in-test stand-in for the verification gateway (AVG), served through a stubbed `fetch`. It answers the two calls the
 * wallet makes, in the shapes the real gateway returns (agent-verification-gateway, hosted mode routes), and records every
 * URL so a test can assert the wallet talked to nothing else. The bodies come from scripts/dummy-avg-responses.mjs, shared
 * with the runnable dummy gateway, so the two cannot drift apart.
 */
import { presentationDefinition, signedResultPayload, submitResult } from '../../../scripts/dummy-avg-responses.mjs'

export interface FakeAvgOptions {
  baseUrl: string
  presentationId: string
  nonce: string
  templateId: string
  /** The verbatim HMAC-signed payload string; defaults to a VERIFIED result for `presentationId`. */
  signedResult?: string
  /** The claim names the request asks for under `(azw)VerifiedAgentCert`; defaults to the dummy gateway's own. */
  claims?: string[]
}

export function fakeAvgSignedResult(presentationId: string): string {
  return signedResultPayload({ presentationId })
}

export function fakeAvgFetch(opts: FakeAvgOptions): { fetch: typeof fetch; calls: string[] } {
  const base = opts.baseUrl.replace(/\/+$/, '')
  const calls: string[] = []
  const signedResult = opts.signedResult ?? fakeAvgSignedResult(opts.presentationId)
  const json = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } })

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    calls.push(url)

    if (method === 'GET' && url === `${base}/v1/presentation/${encodeURIComponent(opts.presentationId)}`) {
      return json(presentationDefinition({ baseUrl: base, presentationId: opts.presentationId, nonce: opts.nonce, templateId: opts.templateId, claims: opts.claims }))
    }

    if (method === 'POST' && url === `${base}/v1/presentation/submit`) {
      const timestamp = '1764000000'
      return json(submitResult({ presentationId: opts.presentationId, payload: signedResult, timestamp }), {
        'X-Callback-Signature': 'fake-hmac',
        'X-Callback-Timestamp': timestamp,
      })
    }

    throw new Error(`fake AVG: unexpected ${method} ${url}`)
  }) as typeof fetch

  return { fetch: fakeFetch, calls }
}
