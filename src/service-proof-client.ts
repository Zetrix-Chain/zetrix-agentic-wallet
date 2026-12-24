/**
 * The x401 v2 client, one for the life of the process.
 *
 * `createX401WalletFactory` builds a wallet per call, bound to the credential it presents. Version 2 cannot do that: the x401
 * client keeps the Tier 0 proof tokens in memory, so a new client per call would forget every token and make the agent prove
 * itself again on each free call. Here one client lasts, and the credentials of the call being answered reach it through
 * AsyncLocalStorage, so two calls answered at the same time cannot present each other's credentials.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { X401Wallet, type HolderSigner, type ServiceAnswerContext, type ServiceProofResponse } from 'x401-zetrix-client'
import {
  MbiVpAdapter,
  type HexBlobSigner,
  type MbiVpCaller,
  type MessageSigner,
  type PresentedCredential,
} from './clients/mbi-vp-adapter.js'
import type { PresentedNonceStore } from './clients/presented-nonce-store.js'
import { encodePublicKey } from './public-key.js'

export interface ServiceProofClient {
  /** Makes the VP of `credentials`, signs the proof, POSTs both to the service and returns the headers for the repeated call. */
  answer(proofRequest: string, ctx: ServiceAnswerContext, credentials: PresentedCredential[]): Promise<ServiceProofResponse>
  /** The headers of a Tier 0 proof still valid for this service, or undefined. */
  cachedHeaders(serviceDid: string): Record<string, string> | undefined
  /** Forgets the Tier 0 proof kept for this service, because the service refused it. */
  dropCached(serviceDid: string): void
  newActionId(): string
  /** Epoch ms: the clock the challenge's expiry is judged by. */
  now(): number
}

export interface ServiceProofClientDeps {
  holderDid: string
  mbi: MbiVpCaller
  signer: HolderSigner
  signHexBlob: HexBlobSigner
  signMessage: MessageSigner
  /** The challenges already answered, shared with version 1 (see presented-nonce-store.ts). */
  answered: PresentedNonceStore
  fetch?: typeof fetch
  now?: () => number
}

export function createServiceProofClient(d: ServiceProofClientDeps): ServiceProofClient {
  const now = d.now ?? Date.now
  const presenting = new AsyncLocalStorage<PresentedCredential[]>()
  const { holderDid } = d

  const wallet = new X401Wallet(
    { flow: 'service-verified' },
    {
      // The client reads only the encoded key form; Wallet BE may answer with the raw 32 bytes.
      signer: {
        sign: async (input) => {
          const { signBlob, publicKey } = await d.signer.sign(input)
          return { signBlob, publicKey: encodePublicKey(publicKey) ?? publicKey }
        },
      },
      presentation: {
        createPresentation: async ({ challenge, serviceDid }) => {
          const credentials = presenting.getStore()
          if (!credentials?.length) throw new Error('no credentials were chosen for this challenge')
          const [first] = credentials
          // One credential takes MBI's single form, several its credentials[] form: the adapter decides by the count. The VP is
          // always bound, whatever X401_BIND_PRESENTATION says: that setting is for version 1 verifiers that cannot read it.
          const adapter = new MbiVpAdapter(
            d.mbi,
            d.signHexBlob,
            d.signMessage,
            () => Promise.reject(new Error('issuer keys are not used in x401 v2')),
            { credentials, vc: first.vc, revealAttribute: first.revealAttribute, audience: serviceDid, bindSession: true },
            d.answered,
          )
          return adapter.createPresentation(challenge.nonce as string)
        },
      },
      ...(d.fetch ? { fetch: d.fetch } : {}),
      now,
    },
  )

  return {
    answer: (proofRequest, ctx, credentials) => presenting.run(credentials, () => wallet.respondToServiceChallenge(proofRequest, ctx)),
    cachedHeaders: (serviceDid) => wallet.cachedServiceProof({ serviceDid, holderDid })?.headers,
    dropCached: (serviceDid) => void wallet.proofTokenRejected({ serviceDid, holderDid }),
    newActionId: () => wallet.newActionId(),
    now,
  }
}
