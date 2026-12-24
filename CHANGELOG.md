# Changelog

All notable changes to `agentic-wallet-mcp` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> Entries for 0.5.0 and earlier were reconstructed from commit history when this file was
> introduced in 0.6.0, so they summarise each release rather than being exhaustive.

## [1.1.0] — 24 December 2026

### Security

- **`pay_and_fetch` no longer fetches this machine, the local network or cloud metadata.** It fetched any URL the agent passed and returned the answer, so an agent (or a prompt-injected one) could read `http://169.254.169.254/`, `localhost` or a private address through the wallet without paying anything. The URL must now be https, with no user name or password, and is refused with `DESTINATION_NOT_ALLOWED` (nothing fetched or paid) when it leads to a loopback, private (RFC 1918), link-local, shared (CGNAT), multicast or other non-public address, IPv4 or IPv6, including IPv4 inside IPv6 and decimal, octal or hex IPv4 forms. A host name is resolved first and refused when any of its addresses is non-public. Redirects are followed by the wallet, at most 5, and each target is checked the same way; a redirect to another origin drops `Authorization`, `Cookie` and `X-PAYMENT`. A refused redirect after a payment is reported with the payment. **If you called an http URL** or a local x402 server with `pay_and_fetch`, that is now refused. A host whose DNS answer changes between the check and the connection is not caught (fetch has no hook to pin the address), so block the metadata address and private ranges at the network as well.

### Changed

- **Testnet issues and presents the (AZW) Agent Cert 2.0.0 templates; mainnet is unchanged.** MBI no longer issued or presented the testnet Basic Agent Cert 1.0.0, so no Basic credential could be had on testnet. The Basic template is now `did:zid:4f6de1238e749adcabc3302aa671bf263e8f65bf66e4b67f248731d8244f89d2` with pass design `did:zid:c710e55bc93bbf444a2ac7ee9932994ab5d6a5e03599390b4c8f6cbce22b5fc9`; it holds only `agentName`. The Verified template is now `did:zid:e5632efa730f2ab9e9939c4f45d5a9fa7f401c9e5782510bc6435e1224b9b526` (was Verified Agent Cert 1.1.0, `did:zid:6275ce61…2da4`), used by `request_agent_cert_verification` and `credential_preflight`. Claims sit under `(azw)BasicAgentCert` / `(azw)VerifiedAgentCert`, the roots the issuer builds from the new template names. A testnet Verified Agent Cert held under the old template may stop counting as held: the wallet no longer finds it as held, picks it or presents it, and a new one has to be issued under the new template. `AGENT_CERT_VERIFIED_TEMPLATE_ID` still overrides the Verified id.
- **The wallet no longer says the owner is always checked with MyDigital ID.** The owner picks MyDigital ID or Onfido on the verification page, so the tools, messages and skill now say that. After issuance the agent names the method only from the certificate's `evidenceProvider`. A request for an "Onfido Agent Cert" now means the Verified one; it was taken as Basic
- **The wallet pays nothing until the owner sets a spending limit.** With `MAX_PAYMENT_AMOUNT` unset, the per-call cap is now `{"*":"0"}` on testnet and mainnet: every payment above 0 is refused, in every asset. It allowed 1 JMYR per call before. Free issuance still works: a free template issues with no payment, a 0-amount payment requirement passes, and a PolicyVC is never paid for. A refusal now says how to allow the payment, with the exact `MAX_PAYMENT_AMOUNT` entry to add, and `credential_preflight` names the setting in its blocker. **If you relied on the old default** to pay the Verified Agent Cert fee or another paid credential, set `MAX_PAYMENT_AMOUNT`, for example `{"JMYR":"1000000","*":"0"}` for up to 1 JMYR per call (in the OpenClaw plugin, "Maximum payment per call"). A limit you already set is unchanged, and a spending policy that governs an asset still stands the default aside for that asset.
- **The wallet reads registry 0.4.0 entries.** They no longer carry `requiredCredential` and `allowedClaims`, and the wallet left out every entry without them, so a search would have found nothing. Both are now optional and still returned for an older registry. `get_registry_entry` also returns `agentCard.tierSettings` (per tier: the accepted Agent Cert and the identity claims it may ask for), `minimumAge` and `verifiedEndpoints`.
- **AI Birthcert is now Agent Cert, on testnet and mainnet.** Tool text, results and docs say Basic Agent Cert and Verified Agent Cert. The tools are `request_agent_cert_verification` and `check_agent_cert_verification`, the Verified credential value is `verified_agent_cert` and the env var is `AGENT_CERT_VERIFIED_TEMPLATE_ID`; the old names (`request_ai_birthcert_verification`, `check_ai_birthcert_verification`, `verified_ai_birthcert`, `AI_BIRTHCERT_VERIFIED_TEMPLATE_ID`) still work but are not listed, and the new env var wins when both are set. Using an old tool name or the old env var writes a deprecation line to the log. The Agent Cert templates and their claim roots are as in 1.0.2.
- **A credential under the old AI Birthcert templates is no longer accepted, on testnet and mainnet.** This changes 1.0.2, which still accepted one on mainnet, and matches the gateway. On testnet the legacy Verified (`did:zid:9641ee92552e9bcec672f300b071ff86d340ac78c83c225e95971cab8108fb80`) and Basic (`did:zid:3c0fb79adff08e14e06dcd6e3243205010dd65f533434a3d96c55575d1d3d959`) AI Birthcert templates are retired the same way, including a raw template id asked for with `subscribe_and_issue` or `credential_preflight`. The credential is recognised by its claim root (`verifiedAiBirthcert` / `aiBirthcert`), so one saved under the current Verified Agent Cert's entry is retired too. The wallet does not count it as held: `prove_identity` refuses it with `AI_BIRTHCERT_RETIRED`, held or passed as `vc`, and points to a new Verified Agent Cert; `create_verification_qr` does not pick it and refuses it as `vc` with `AI_BIRTHCERT_RETIRED`; `credential_preflight` and `request_agent_cert_verification` treat the holder as having no Verified Agent Cert, so a new one is a first issuance, not a replacement, and `credential_preflight` says so in `retiredHeld`. The holder needs a new Agent Cert.
- **`prove_identity` reveals only the chosen credential for an "either A or B" request.** When the verifier's query offers alternatives (`credential_sets`) and one credential answers it, only that alternative's claims are revealed and asked about, never the claims of the others.
- **`prove_identity` presents only to the verification gateway in the wallet's own configuration.** It no longer looks up the requesting service's registry card to choose or check the gateway, as 1.0.1 did. `AVG_BASE_URL` (or `OID4VP_BASE_URL`) sets the gateway, with a default per network; a request for another one is refused with `UNTRUSTED_VERIFIER`.
- **`revoke_credential` removes the revoked Verified Agent Cert from the wallet's credential cache.** Once both the cert and its Identity VC are revoked, the wallet no longer treats the cert as held. A cert revoked elsewhere is still cached, so the wallet still asks the issuer before reminding about it or counting it as the last Verified cert.

### Added

- **`wallet_status` reminds the owner before a Verified Agent Cert or Identity VC expires.** An Identity VC is reminded about 30 days ahead; a Verified Agent Cert 30 days ahead and again on the day it expires. The result carries `expiryReminders`, each with a `message` for the agent to pass on: a Verified cert cannot be renewed, so the owner applies again, and on the wallet's last one the message says to replace it before it expires to keep the tool permissions. Each lead time gives one reminder per credential, kept in the state directory so a restart does not repeat it. `EXPIRY_REMINDERS=off` turns them off. A reminder names the credential, its id and expiry, never its claims.
- **After a Verified Agent Cert replace, the owner hears which service permissions carried over.** When `check_agent_cert_verification` collects the new cert of a replacement and PolicyVCs are held, the result carries `policyVcsCarriedOver`: each PolicyVC with its service and end date, and a `message` for the agent to pass on. A PolicyVC whose end date is not yet moved to the new cert's is marked as such; the wallet keeps retrying.
- **PolicyVCs now follow the Verified Agent Certs.** When no valid Verified Agent Cert is left after one is revoked, the wallet revokes each PolicyVC it holds. When another valid cert is left, or a newer cert with a later expiry arrives, it re-issues each PolicyVC with the end date of the latest valid cert (new one first, then the old one revoked). A daily status check applies the same rule to certs revoked elsewhere. A revoke that is part of a cert replacement, or of an Identity VC only, leaves the PolicyVCs alone. Revokes and re-issues that fail are retried after 1, 5 and 15 minutes and then logged; the daily check tries again.
- **The wallet can keep two owner checks at once, one for a National ID and one for a passport.** Each Verified Agent Cert is kept with the Identity VC issued with it, and `prove_identity` (x401 version 2) presents the two together. If one of them is revoked, it uses the other check when the service accepts it. Nothing fills this store yet
- **`prove_identity` answers x401 version 2.** A service from the Zetrix Registry now gets the answer itself. Pass `service` (the registry id), `tool`, `actionId` and, when the call has them, `amount` and `destination`. The wallet reads the service's card from the Registry at that moment and refuses a challenge that names another service or call, or asks for more than the card allows. It presents the Agent Cert and, when the challenge lists them, the Identity VC (only after the owner says yes) and the PolicyVC. It returns `headers` for the repeated call. An error carries a code and the next step: `stop`, `new-challenge` or `retry-later`. Version 1 is unchanged.
- **`prepare_service_call` gives the headers for a call to a service.** It is free. It returns an action id, and the proof of an earlier Tier 0 call while that is still good. Tier 0 proofs are kept in memory only, until they expire, the service refuses one (`tokenRejected`), or the wallet restarts.
- **`get_registry_entry` returns the service's tool permissions (`policy`) from its card.** When the card carries `zetrix.policy`, the reply holds its PolicyVC template, service version and every tool with its tier, endpoint path and owner settings (each C.5 type read into a plain setting). A card without one gives `policy: null`; one the wallet cannot read exactly gives `policy: null` with `policyProblem`, and the entry is still returned. Each policy read is kept in the state directory per service and version (the newest 10), so a later PolicyVC check can compare against exactly the card it was built from.
- **`wallet_status` returns `ownerDid`, the DID of the owner the agent acts for.** The wallet generates it on first start (`did:zid:` and 64 random hex characters, with no key behind it) and saves it in the state directory, one per network and account. `OWNER_DID` (config-file key `ownerDid`) sets your own instead, and a malformed one stops the start. A saved file that cannot be read is never replaced: `wallet_status` returns `ownerDidUnavailable` with the reason.
- **`get_agent_profile` and `set_agent_profile` keep an editable agent profile in the wallet.** The owner sets, views and changes the agent's role, purpose, autonomy, capabilities, AI model and running environment from chat. `set_agent_profile` changes only the fields it is given (an empty string or empty list clears one) and refuses the whole update, changing nothing, when a value is too long or of the wrong type. The profile is kept in the state directory, one per network and account; it is not a credential, no service is called, and the Agent Cert and agent name stay as issued. A saved profile that cannot be read is reported and never overwritten. The wallet registers 25 tools.
- **The ID number is never shared from a credential with no ID type.** When a Verified Agent Cert has `ownerId` but no `ownerIdType`, any `prove_identity` request that would reveal its ID number (including a reveal-all request), and any `create_verification_qr` that names it, fails with `OWNER_ID_TYPE_MISSING`, which says the owner needs one issued with the ID type.

### Fixed

- **`get_service_policy` and `set_service_policy` say so when a service lists no tool permissions.** They returned the bare registry entry (`found: true`, `policy: null`) with no message, which an agent could read as a successful change. Now `get_service_policy` returns the entry's `id`, `name` and `serviceDid` with a `message` that the service lists no tool permissions, and `set_service_policy` returns `changed: false` with a `reason` ("This service lists no tool permissions to set. Nothing was changed."). When the card's permissions could not be read, both keep `policyProblem` and say that instead. An entry that is not listed still returns `found: false`.

## [1.0.2] — 15 December 2026

### Changed

- **Mainnet now issues the Agent Cert templates, like testnet.** The Verified credential on mainnet is the Verified Agent Cert 1.0.0 (`did:zid:9496ff2191057a607ff9a05612f46db64938d77784b391d882693bfe337a0857`, claims under `verifiedAgentCert1.0.0`; `AI_BIRTHCERT_VERIFIED_TEMPLATE_ID` still overrides it) and the Basic one is the Basic Agent Cert 1.0.0 (`did:zid:f57f2270df54fab42e8ae95d21853bff5cd0ed755a668a3bf54e72d8a00bbe91`, claims under `basicAgentCert1.0.0`, pass design `did:zid:ff04c93a9906059ade4dfb95e724a1a47cdf43cf55bd3bfb121376958ab604c2`). The Basic one has the same attributes as testnet's; the Verified one names two differently (`dateOfBirth`, `evidenceVerificationDate`) and has no `ownerId` or `evidenceMethod`. Mainnet no longer derives `id` from `agentUsername` or checks `dob` and `countryOfOrigin`. Issuance, pricing, `get_template_schema`, `request_ai_birthcert_verification` and `credential_preflight` use them. A raw mainnet AI Birthcert template id is refused for new issuance (`subscribe_and_issue` and `credential_preflight`) with an error starting `AI_BIRTHCERT_RETIRED`, before anything is priced, paid or sent. Credentials already issued under the mainnet AI Birthcert templates stay accepted: they are found as held (including when renewing a Verified one), presented by `create_verification_qr` and `prove_identity`, and revealed under their own claim roots (`aiBirthcert.agentUsername`, `verifiedAiBirthcert.*`). Tool names and environment variables are unchanged. Testnet is unchanged.

### Fixed

- **Claims under a root with dots in its name can be disclosed one by one.** The mainnet Agent Cert roots carry the template version (`basicAgentCert1.0.0`, `verifiedAgentCert1.0.0`). `create_verification_qr` and `prove_identity` now read such a root as one key, recognise both credentials by it, and reveal their default claims. Named attributes are refused as ambiguous only when one path really names two attributes.

### Known limitation

- **`prove_identity` with a mainnet Agent Cert is not accepted yet.** The mainnet verification gateway does not recognise the new claim roots until it is updated. `create_verification_qr` does not go through that gateway.

## [1.0.1] — 3 December 2026

### Changed

- **`prove_identity` presents only to the verification gateway on the requesting service's Zetrix Registry card.** The gateway is taken from the proof request and accepted only when the service's registry card (`zetrix.avg.endpoint`) names that same gateway; otherwise nothing is presented and the call fails with `UNTRUSTED_VERIFIER`, or `REGISTRY_UNAVAILABLE` when the registry cannot be read. The registry is never taken from a proof request. Setting `AVG_BASE_URL` (or `OID4VP_BASE_URL`) pins the wallet to one gateway, and the registry check still applies. The consent question names the service as its registry card does. Replies from the gateway and the registry are read with a size limit that holds while they are read.
- **`prove_identity` never reveals every claim when the request names none.** A proof request whose query names no claims (no credentials, empty claims, or claims the credential does not hold) is now answered with the credential's default claims (agent name, evidence provider and owner-verified flag; mainnet keeps its own names), shared without asking, instead of an empty reveal list, which MBI reads as "reveal all". An empty `revealAttribute` counts as not passed. A credential with no default claims is refused with `NO_DEFAULT_CLAIMS`. A request that names claims is answered as before. The MBI presentation adapter itself now refuses an empty reveal list, so no caller can reach "reveal all" by leaving the list unset, and the Basic credential's default claim is also shared without asking.
- **An expired Verified AI Birthcert is no longer replaced without asking.** `request_ai_birthcert_verification` and `subscribe_and_issue` stop with nothing paid and name the expired credential; it is replaced only with `forceReissue: true` plus `confirmReplaceExistingVc` set to its exact id, as for a valid one. A replacement is quoted and requested as a replacement.
- **`ownerType`, `ownerVerified` and `evidenceAssuranceLevel` can no longer be passed to `request_ai_birthcert_verification`.** The credential service sets them when it issues; a call that passes any of them is refused before anything is quoted or paid. A raw Verified template id is treated like the Verified name, compared without regard to case or surrounding spaces.
- **Every tool refuses an input it does not declare,** before any network call, signature or payment. Unknown fields used to be dropped silently, so `pay_and_fetch` called with `dryRun: true` (it has none) paid at once. Every tool schema now says `additionalProperties: false`. Nested free-form maps, such as an issuance's `attributes`, stay open.

### Added

- **`prove_identity` asks about every owner claim in plain words, and never reveals the ID number without its type.** The consent question names each Verified Agent Cert claim in words (for example "your phone number", "your date of birth", "your country of origin") instead of its field name. When the reveal list holds `ownerId`, `ownerIdType` is revealed with it and the owner is asked about the two as one item; a credential with no `ownerIdType` is refused with `OWNER_ID_TYPE_MISSING` and nothing is presented. A bare `ownerId` passed in `revealAttribute` is read as the credential's own `ownerId` and paired the same way. `create_verification_qr` applies the same rule to the attributes it is asked to reveal: naming `ownerId` also reveals `ownerIdType`, and a credential without it returns `created: false` with a reason starting `OWNER_ID_TYPE_MISSING`. The set shared without asking is unchanged.
- **On mainnet, a request for the owner's ID number is refused for now.** The mainnet Verified AI Birthcert has `ownerId` but no `ownerIdType`, so any `prove_identity` request that would reveal the ID number (including a reveal-all request), and any `create_verification_qr` that names it, fails with `OWNER_ID_TYPE_MISSING` until mainnet issues a credential with the ID type. The refusal says so in those words on mainnet.

### Fixed

- **`pay_and_fetch` reports what it paid in whole tokens.** `amountPaidHuman` is filled after every payment ("0.0001 JMYR"); when the token's decimals cannot be read the raw amount is labelled as base units instead of shown bare.
- **A missing or non-string name input is refused with a clear message instead of a crash.** A tool that reads a template or credential name now says which input is wrong and what it accepts, before anything is fetched, priced or paid.
- **`npm test` runs the test typecheck first** (`pretest`), so a type error in a test fails the run.

## [1.0.0] — 30 November 2026

### Changed

- **Testnet now issues and presents the Agent Cert templates; mainnet is unchanged.** On testnet the Verified credential is the Verified Agent Cert 1.1.0 (`did:zid:6275ce616055a44632c86aeea9176232fb24f9a6c6d4fe0cf7c3f5de97ad2da4`, claims under `verifiedAgentCert`) and the Basic one is the Basic Agent Cert 1.0.0 (`did:zid:3156551c0f6c2eefe1980d8c4bc350650b928640ae767450cfaf45e774bc63aa`, claims under `basicAgentCert`, pass design `did:zid:7e13e2179f1d337f4d09aa3d680a45bba077f7304fa28c163a0026098309dbdd`). The Basic Agent Cert holds only `agentName` (required) and `agentPurpose`, so on testnet the wallet no longer derives `id` from `agentUsername` or checks `dob` and `countryOfOrigin`. A name with "Agent Cert" in it is read like an AI Birthcert name ("Basic Agent Cert" resolves to the Basic template; "Verified Agent Cert" is the Verified one). `prove_identity` accepts a Verified credential under either root, and `create_verification_qr`'s standard reveal set follows the network: on testnet `verifiedAgentCert.agentName`, `.evidenceProvider` and `.ownerVerified` for the Verified one and `basicAgentCert.agentName` for the Basic one. Mainnet keeps the AI Birthcert templates, roots, derivation, checks and reveal sets. A Basic or Verified AI Birthcert issued on testnet before this change is no longer recognised as either kind there: issue the Agent Cert.
- **`prove_identity` presents only the Verified AI Birthcert, and only to the verification gateway in the wallet's own configuration.** With `vc` omitted it picks the cached Verified AI Birthcert by itself, even when a Basic one is also held, instead of failing when several credentials are cached. It refuses, presenting nothing, with an error that starts with a code: `CREDENTIAL_NOT_HELD`, `CREDENTIAL_EXPIRED`, `CREDENTIAL_REVOKED`, `UNTRUSTED_VERIFIER` or `INVALID_PROOF_REQUEST`.
- **A revoked credential is now refused, not just warned about.** The revocation check runs before the proof is made, so the first call can take a few seconds longer when the issuer's service is slow. An `unknown` answer still presents, with the existing warning.

### Added

- **`AVG_BASE_URL` (config-file key `avgBaseUrl`) sets the verification gateway.** When set it becomes the verifier and replaces `OID4VP_BASE_URL`; it must be https, or plain http for localhost. With neither set, the wallet presents to the network's gateway: `https://avg.myegdev2.com` on testnet, `https://avg.zetrix.com` on mainnet. An explicit `OID4VP_BASE_URL` still wins over that default, and is now held to the same https rule (a bad value is ignored with a warning).
- **`search_registry` and `get_registry_entry` find services in the Zetrix Registry.** `search_registry` takes a keyword (2 to 100 characters), an optional `type` and a `limit` (1 to 50, default 10) and returns only active (Listed) entries; `get_registry_entry` reads one entry by its id with its agent card, and reports a suspended or unlisted entry as `found: false` with no details. Both are free and read-only. A registry that does not answer within 5 seconds is reported as `registryUnavailable: true` with no results. The wallet registers 23 tools.
- **`REGISTRY_BASE_URL` sets the Zetrix Registry.** It defaults per network (testnet `https://agent-registry.myegdev2.com`, mainnet `https://agent-registry.zetrix.com`); it must be https, or plain http for localhost.
- **`prove_identity` asks the owner before sharing personal claims.** The agent name, the evidence provider and the owner-verified flag are shared without asking. When the request would disclose anything else, the wallet builds nothing and returns `status: "OWNER_CONSENT_REQUIRED"` with a `question` naming the service as the gateway serves it and a `consentId`; the agent asks the owner and calls again with `ownerConsent: { consentId, approved }`. A yes counts only for that request, service and set of claims, and the proof reveals exactly the claims that were asked about. A path naming a whole group of claims is asked about claim by claim. With no way to read the request first, `prove_identity` presents nothing. A no cancels the request at the gateway and fails with `DISCLOSURE_DECLINED`; a request past its life fails with `PROOF_REQUEST_EXPIRED`.

### Removed

- **BREAKING: the AI Delegation and AI Policy Credential tools are gone: `apply_delegation_vc`, `apply_policy_vc`, `apply_sub_agent_policy_vc` and `download_policy_vc`.** They shipped in 0.19.0, on testnet only. Access between agents no longer uses credentials, sub-agents or delegation: it is governed by the on-chain spending policy, which Wallet BE enforces, so the credential flow will not go further. An agent that calls one of these tools now gets an unknown-tool error. The wallet registers 21 tools.
- **The `suggestion` to get a delegation credential no longer rides on `wallet_status` or `check_ai_birthcert_verification`.** Both results are otherwise unchanged.
- **The `AI_DELEGATION_TEMPLATE_ID` and `AI_POLICY_TEMPLATE_ID` settings are no longer read.** Leaving them set does nothing.
- `wallet_status` still returns the wallet's own public key (`publicKey`). Its description no longer says a sub-agent hands it to a main agent: it is shown when the user asks for it and not volunteered otherwise.

## [0.19.0] — 30 October 2026

### Added

- **`apply_delegation_vc` and `apply_policy_vc`: a main agent asks MBI for its AI Delegation Credential and its AI Policy Credential.** The delegation credential is the permission to give a sub-agent a policy credential; the policy credential carries the agent's policy levels (policyA, policyB, policyC) and transfer limit. Both are free (no payment, no presentation), signed per request like the other `/ext` calls, and saved in the wallet as soon as MBI answers: the credential is in the response and is never fetched again, because MBI will not hand over a credential twice. MBI chooses every value in them; the wallet sends only `agentUsername`, `purpose`, `additionalDetails` and `expirationDate`, and the agentUsername must be the Verified AI Birthcert's `agentName`. Both tools refuse without a valid Verified AI Birthcert with the owner verified (the Basic AI Birthcert does not count), before anything is sent, and a credential held under another name is reported as one that has to be revoked and issued again by whoever runs MBI. Both are available where the templates are deployed (testnet; `AI_DELEGATION_TEMPLATE_ID` and `AI_POLICY_TEMPLATE_ID` set them elsewhere) and need an MBI that has the agent credential service.
- **The wallet offers the delegation credential to an agent that has a Verified AI Birthcert and none.** A `suggestion` (the tool to use and a question for the user) now rides on two results: `check_ai_birthcert_verification` right after the Verified AI Birthcert was issued, and `wallet_status`. It is read from what the wallet already holds, so it is free and cannot fail a result; nothing is requested until the user says yes and the agent calls `apply_delegation_vc`. Only a Verified AI Birthcert with the owner verified counts, and nothing is offered where the delegation template is not deployed.
- **`wallet_status` returns the wallet's own public key (`publicKey`), so a sub-agent can give it to its main agent.** Before, no tool showed it: a sub-agent could not answer "what is your public key?", which `apply_sub_agent_policy_vc` needs. It is returned in Zetrix's encoded form (`b001` + the key + a checksum, 76 hex characters), the form MBI reads; a raw 32-byte key from Wallet BE is encoded first, and anything that is not a Zetrix public key is left out. A public key is not a secret: the tool text says to show it when the user asks for it, to give it to a main agent that is applying for the sub-agent's policy credential, and not to volunteer it otherwise.
- **`apply_sub_agent_policy_vc` and `download_policy_vc`: a main agent gives a sub-agent a policy credential, and the sub-agent fetches it.** The main agent's tool makes the three calls MBI's x401-protected service needs (one without a proof, then one for each of the Verified AI Birthcert and the AI Delegation Credential, each answered with the wallet's own `prove_identity`) with the same body every time, and returns the `vcId`, never the credential: it is issued to the sub-agent's key. Each proof discloses only the claims MBI needs for that step (the birthcert's `agentName` and `ownerVerified`; the delegation's `agentUsername`, `allowDelegateTransfer` and `maxDelegationDepth`), and the wallet does not answer a challenge that asks for more, for no particular claims (which would reveal the whole credential), or in a form it cannot read: the Verified AI Birthcert holds the owner's name, ID number and date of birth. Nothing is repeated, a lost answer to the last call is reported as "may have been issued, do not apply again", and `safeToStartAgain` says when a new attempt is safe. It refuses before sending anything when the wallet has no delegation credential or no policy credential of its own (MBI would refuse only at the end, after both proofs are spent). If a copy was lost from the wallet's cache while MBI still holds the credential, the user can confirm that and the tool takes `ownPolicyCredentialConfirmedAtMbi: true`, which lets MBI decide as before. The sub-agent's tool downloads by `vcId` for the wallet's own address only (there is no address input), saves the credential, and refuses before asking MBI when the wallet already holds a valid policy credential, since a credential can be downloaded once and the cache would replace the held one.

## [0.18.2] — 28 October 2026

### Fixed

- **Asked for proof of identity, the agent now says only what the QR reveals.** On Telegram an agent answering a proof request put the owner's name, the wallet address and the holder DID in the chat, which is more than the QR reveals; on WhatsApp the same request gave only the QR, the link and the three things it reveals. The wallet does not behave differently by channel: the agent had the credential's details in front of it (from `wallet_status`) and nothing told it to leave them out. Worse, the skill's "Safe first action" told it to call `wallet_status` and "confirm" the holder DID and address, which reads as telling the user. The tool description, the result's message and the plugin skill now say to give the QR code, the link, the expiry and what the result says it reveals, not to call `wallet_status` for more, and to give the owner's name or ID number, the wallet address or the DID only if the result reveals them or the user asks; a request for proof of identity, as well as of verification, goes straight to the QR. **Scope:** this covers the proof-of-verification and proof-of-identity requests the QR answers. Other requests that show credential details ("show my credential", or the table of claims after an issuance) are unchanged. It is guidance to the agent, not a technical block: `wallet_status` still returns the full credential.

## [0.18.1] — 27 October 2026

### Changed

- **The mainnet MyID verify link has no `/api`.** The built-in mainnet default for `MYID_VERIFY_LINK_TEMPLATE` is now `https://myid-verifier.zetrix.com/agentic-verify?referenceId={referenceId}` (it was `.../api/agentic-verify?...`): on production the link is on the host's root, which is the path the MyID app's app-link file claims. Testnet is unchanged. A link made by 0.18.0 on mainnet still carries `/api`; set `MYID_VERIFY_LINK_TEMPLATE` to the link above to get the new one before the next release.

### Fixed

- **The Basic AI Birthcert can be issued on mainnet again.** Issuing it on mainnet was refused with `Pass design id not found for template` because the wallet sent a pass design id that the credential service does not have for that template. It now sends the registered one. Testnet is unchanged.
- **The Basic AI Birthcert's card image now comes back after issuance, on every network.** The wallet fetched it after issuing, but the fetch failed before it reached the service and the failure was hidden, so the credential was issued without its card. The credential itself was never affected.

## [0.18.0] — 23 October 2026

### Added

- **`create_verification_qr` takes `credential` (`"verified"` or `"basic"`), so the agent can show the Basic AI Birthcert when a Verified one is held.** Before, with both held the Verified credential was always presented, and a request for the Basic QR gave a Verified QR while the agent called it Basic (QA saw the MyID app open "Verified AI Birthcert" for it). Omitting `credential` keeps the old choice (Verified if held, else Basic). Asking for a kind the wallet does not hold, or one that has expired, returns `created: false` and presents nothing in its place; a value other than the two, or `credential` together with `vc`, is refused. The result carries `credentialKind` beside `credentialUsed`.

### Changed

- **A request for proof that the agent is verified now gets the QR code and the link in the same answer.** QA saw the first answer go out with only the pass image (no QR, no link, and once "scanning the QR code above" under the pass card), the link only after a second request, and nothing at all on the web channel until the user asked for the MyID link. The tool text, the result message, the plugin skill and the user guide now say: call `create_verification_qr` straight away, send the QR code as its own picture and the link in that reply, and never present the pass design as the QR code. A wallet that holds only a Basic AI Birthcert says the credential is Basic and does not prove the owner was verified, offers to get a Verified one, and makes a link only if the user asks to see the Basic one. The agent still decides whether to call the tool; this is guidance, not enforcement.

### Fixed

- **The published bundle no longer carries a folder path from the machine that built it.** The 0.17.0 package (and the 0.8.1 OpenClaw plugin) had build-time module comments that named the builder's user folders, because it was built with node_modules reached through a link to another folder. It held no keys, passwords or tokens. 0.18.0 is built with its own node_modules, and the build now fails if a bundle contains such a path (`scripts/check-bundle.mjs`, run by both builds). **Use 0.18.0 instead of 0.17.0.**
- **The plugin skill's own description now says what the skill can do.** It listed only identity, credentials, payments and reads, while the skill also covers sending tokens, spending-policy changes and the verification QR, which a security scan of the plugin flagged as undeclared.

## [0.17.0] — 22 October 2026

### Added

- **`prove_identity` makes the presentation for the verifier's session, and answers each challenge once.** The wallet now passes the challenge's nonce, and the origin of the verifier it is configured to present to (the address the x401 client itself resolves from `OID4VP_BASE_URL` or the network, not whatever the challenge names), to MBI when it derives the presentation, so both are written into what the holder signs and a verifier can check that the presentation was made for its own session. It keeps a note of each challenge it has answered, one small file per challenge (a hash of the nonce) in `presented-nonces/` in the state directory, kept for 24 hours, and refuses to answer the same one again, also when two wallet processes share the state directory: ask the resource for a new challenge. A challenge is given back only when the attempt failed before the holder's key was asked to sign anything. It relies on the verifier reading the holder's public key from the holder binding the x401 client already sends in the submit request. `X401_BIND_PRESENTATION=false` turns all of this off.

- **The wallet warns when a credential has been revoked.** Before it presents a credential, `prove_identity` and `create_verification_qr` ask MBI (`POST /v1/vc/ext/revoke/status`, signed like the other `/ext` calls) whether the issuer has revoked it, and `wallet_status` does the same for each held credential (at most ten). The answer is `credentialStatus`: `active`, `revoked` (with when, and a message for the agent to relay) or `unknown` (the check could not be made, with the reason; the credential is used anyway). **It only warns**: a revoked credential is still presented, and a failed or slow check (it gives up after 8 seconds) never blocks anything. An `active` answer is reused for 5 minutes, a `revoked` one for 24 hours, an `unknown` one never; concurrent checks of one credential share one call. The credentials themselves are returned untouched, with the status alongside. MBI's response field is read as `revoked` or `isRevoked`, whichever it ships. Checked against the real testnet MBI: the held credentials answer `active`, and a credential id MBI does not know (HTTP 500 "VC not found") is `unknown`, never revoked or active; in a listing such as `wallet_status` an unknown answer does not claim the credential was used.

### Changed

- **The Verified AI Birthcert works when the issuing service does not charge.** Its readiness check and its request used to assume the first call to the service is always answered with a price (HTTP 402), so a service that creates the session without payment made the check fail ("expected 402") and the credential impossible to request, and a check with a placeholder name created a real session each time. The wallet now asks the service's quote (`/sessions/quote`), which creates nothing and needs no agent name, so the check sends no name and nothing is created. When the quote says `paymentRequired: false`, the check reports no payment needed (no balance, limit or gas blockers) and the request starts the session directly with the user's real name: no price to confirm, nothing paid, `paidThisCall` false. Only an explicit `false` counts as free. A missing field, an unreadable quote, a service with no quote route, or a service that starts charging between the quote and the request all keep the old behaviour, which asks the user before anything is paid. A saved session that needed no payment has no receipt, so it is never replayed, never reported as an earlier payment to reuse, and has nothing to discard or clear. A service that is not charging but whose quote cannot be used (a timeout, no quote route, no `paymentRequired`) also answers the first request with a session: the wallet keeps it and hands the link back as free instead of throwing it away, and the dry run with no quote route reports it free (it asks with a throwaway name, never the user's, and a free service makes a session nobody receives). If the service starts charging between the quote and the request, the price it answered with is used for the question, so it is asked once. A free session that is still open no longer blocks a different agent name (nothing was paid, so nothing is at risk); one that is paid still does. The result names the agent name it was started for, and the link is returned even if the wallet cannot save the session. The dry run text no longer says it stops after a 402 or that the amount is always a price.
- **The Verified AI Birthcert is on by default on mainnet.** Three values had no mainnet default, so the Verified flow was off there, and the OpenClaw plugin could set only the verify link, not the SSIVC URL or the template id. They are now built in, and each variable still overrides them: `SSIVC_BASE_URL` is `https://verifyid-api.zetrix.com/api` (the issuing service's production host; its apply and quote routes answer), `MYID_VERIFY_LINK_TEMPLATE` is `https://myid-verifier.zetrix.com/api/agentic-verify?referenceId={referenceId}` (MyID's production link, so `create_verification_qr` works), and `AI_BIRTHCERT_VERIFIED_TEMPLATE_ID` is `did:zid:2d8f9476809fe20de103c43438f738a122ef53665e0b615b7414bdf1f1b19b52` (read from the mainnet template registry: "Verified AI Birthcert", version 1.0.0, the same issuer as the testnet template). Testnet is unchanged. The plugin needs no new setting. A blank `SSIVC_BASE_URL` now means the default, so it no longer switches the flow off; the spending limit still decides what the wallet will pay. **Not confirmed:** whether the mainnet service charges for a session (that needs a signed quote from a funded mainnet wallet); the wallet asks the service's quote and handles both.
- **The tool reference is generated from the code.** `docs/TOOLS.md` lists every registered tool with its full description and inputs, rendered from `buildToolList` by `npm run docs:tools`. A test regenerates it and fails when the file is stale, when the README's tool table lists a different set of tools than the server registers, or when it, the README or another published document the test lists carries a ticket id, MR number, internal GitLab or Jira host, local path or team username. The README links to it and has a new "What it does not do yet" section; `docs/USAGE_FLOW.md` gains the spending-policy flow (Phase 5) and the plugin's USER_GUIDE covers spending policies, including on mainnet.
- **The mainnet Policy Registry and Policy Template contract are now built-in defaults.** `POLICY_REGISTRY_ADDRESS` defaults to `ZTX3brJxpLuzHSbcNNLi2XrgWsQQQ2EHFZVWQ` and `POLICY_TEMPLATE_ADDRESS` to `ZTX3P7CKSvPAX33GNJCbDeLz1dGoyjKw4ZAy3` on `zetrix:mainnet` (both were unset there), read back from chain: the Registry's Factory and Template wiring is set and the Template contract holds `native-v1` and `ztp20-v1` for the mainnet publisher. With a Registry configured, the policy read tools (`get_my_policy`, `get_policy_template_schema`) work on mainnet, and the wallet reads the owner's policy before a payment (as on testnet): an owner's policy can also lift the default per-call cap there (see "Behaviour change on mainnet" below). **The mainnet policy write URL is now a default too:** `POLICY_WRITE_URL` defaults to `https://public-api.zetrix.com/api` on mainnet, so the paid write tools (`write_policy`, `update_policy`, `remove_policy`) are offered there; a sponsored write pays a real fee after a quote and only with `confirm: true`, and a self-paid write pays only network gas. The host's ingress allowlists the policy routes, but every script client tried (Node and curl, with and without a browser User-Agent) gets a Cloudflare managed challenge on the mainnet API hosts, so the routes could not be exercised from a script until that is lifted: a price check costs nothing and is the first thing to try.
- **Behaviour change on mainnet: an owner's policy can now lift the default per-call payment cap there.** `POLICY_CAP_BYPASS` lets a spending policy that governs an asset (it names the asset, sets `perTransactionMax` and is unbounded in time) stand the default 1 JMYR cap aside, as it already did on testnet; it is on for testnet and mainnet and off elsewhere. The wallet does not compare a payment with the policy's limit: Wallet BE does. **Where the Wallet BE in use does not enforce policies, set `POLICY_CAP_BYPASS=false`: a policy then no longer limits payments at all, and an agent that can write a policy could lift its own cap.** A value other than `true` or `false` (for example `off`) is treated as `false`, with a warning, and a mainnet wallet prints a notice at start-up when the bypass is on. An explicit `MAX_PAYMENT_AMOUNT` is never lifted.
- **The wallet reaches the Zetrix node over https, which mainnet needs.** The SDK uses plain http unless told otherwise, and the mainnet node refuses a contract query sent over http ("request must be in json format"), so reading the chain on mainnet failed (`get_my_policy`, template and token reads); testnet's node accepted http. Every host is now reached over https on both networks, except a loopback one (`localhost`, `127.0.0.1`, `[::1]`), which keeps http. The SDK builds its URL from the host alone and ignores `ZETRIX_NODE_PORT`, so a local node is given as `ZETRIX_NODE_HOST=localhost:19333`; **a private node that is not on this machine and speaks plain http now needs `ZETRIX_NODE_SECURE=false`** (the wallet warns), and `ZETRIX_NODE_SECURE` (`true`/`false`) overrides the default either way; any other value is ignored with a warning. The payment library the wallet uses for x402 builds its own plain-http SDK, which broke fee estimation, nonce and balance lookups on mainnet (`transfer_token`, self-paid policy writes, x402 payments, a ZTP20 balance read as "0"); it is now switched to https through its own SDK seam at startup, and the wallet says so if that seam is gone.
- **The mainnet policy template publisher is now the built-in default.** `POLICY_TEMPLATE_PUBLISHER` defaults to `ZTX3dco8hFcbYn3k1nxKJXVjeB3soikzNBStm` on `zetrix:mainnet` (it was unset there), the publisher of `native-v1` and `ztp20-v1` on the mainnet Template contract, whose attribute names and types match testnet's. The mainnet registry, template contract and policy write URL defaults are the next entry.

### Fixed

- **Changing the network no longer breaks the wallet.** The wallet kept one saved account with no network on it, so after `ZETRIX_NETWORK` was changed it reloaded the other network's account, Wallet BE refused it, and the wallet stopped before it registered any tool. The saved account is now kept per network (`account.testnet.json` and `account.mainnet.json` in the state folder): the first start on a network creates that network's account, and switching back finds the earlier one. An `account.json` saved by an older version has no network, so the wallet asks the testnet and mainnet Wallet BEs which one knows it, copies it to that network's file, and leaves `account.json` as it was. If neither can be confirmed, including when a Wallet BE cannot be reached, it creates nothing and says so, because the saved account may still be the real wallet. When the saved account is not on the network, the error now names the network and the Wallet BE it asked. The wallet never writes over an account file it has not read: a file that is there but cannot be read stops the start instead of being treated as missing, a placement never goes into a file that already holds a different account, a new file is created exclusively, and an overwrite that changes the account keeps the old content beside it as `<file>.replaced-<time>`. Two wallet processes starting together on an empty state folder no longer both create an account: the second waits for the first one's. A Wallet BE that does not answer an ownership check within 15 seconds counts as unknown, and with a private `WALLET_BE_URL` the other network is not asked at all, so the account's password is never sent to a host that was not configured.
- **A wallet that cannot start says why.** A failed start used to exit, so the host showed "Connection closed" and the agent had no tools and no reason. The wallet now stays up with its normal tool list, and every call answers `wallet_failed_to_start` with the reason and tells the agent not to retry. In that state nothing can reach Wallet BE, the chain or any saved account.
- **The Verified AI Birthcert's fee is no longer stated as fact.** The kind-choice note, the plugin's `SKILL.md` and `USER_GUIDE.md`, and the `request_ai_birthcert_verification` description said the fee is paid up front, so an agent told a user they would pay while the issuing service was running without payment. They now say that whether a fee applies comes from the readiness check: when it does, it is paid up front and the name is only checked after payment, and when the check says no payment is needed, nothing is paid. The readiness check for the Verified kind still expects the issuing service to answer with a price, so it does not yet cope with a service that charges nothing. That is a separate change.

## [0.16.1] — 16 October 2026

### Changed

- **Upgrade to 0.16.1 if you write policies on testnet.** The testnet policy service is being updated to require the owner's HSM password in the payment step of a paid write. Every wallet up to and including 0.16.0 does not send it there, so once that service is updated it refuses their `write_policy` and `update_policy` calls with a generic refusal, before anything is reserved or charged; they work again after upgrading to 0.16.1. Production does not require it yet.
- **Mainnet needs settings.** The wallet has no built-in policy service, registry or template for mainnet: set `POLICY_WRITE_URL`, `POLICY_REGISTRY_ADDRESS`, `POLICY_TEMPLATE_ADDRESS` (and `POLICY_TEMPLATE_PUBLISHER` or name a publisher in each call) to use the policy tools there. These settings are now in the README.
- **`POLICY_WRITE_URL` must be https** (plain http only for localhost), because the owner's HSM password is sent to it. Any other value is ignored with a warning at startup, and the policy write tools are not offered.
- **The refusal text for the owner's password no longer tells a plugin user to look for a variable.** It says not to ask the user for a password, to check `HSM_PASSWORD` only if one was set, and otherwise to contact support. The tool descriptions for `write_policy` and `update_policy` now allow the agent to say that no fee was taken when the result's own message says so (they still never claim it otherwise).
- **`write_policy` and `update_policy` send the owner's HSM password with the payment.** ms-zetrix can refuse a paid policy write whose payment step carries no owner proof (`paidWrite.requireOwnerProof`, off in production until this release is in use), which stops a payment the owner signed for another x402 resource at the same price being replayed onto a write with attributes the replayer chose. The wallet already sent the password when collecting a finished write; it now also sends it in the payment step, and only there: the free price check refuses a password by design, so it never carries one. A password that is sent is always checked, so this is safe against a server that does not require it yet. It is read from the session at call time and is never stored, logged or returned. **Wallets older than this release cannot send it, so ms-zetrix can only start requiring it once this release is in use.** A refusal of the owner proof itself (the service's codes 461532 "required" and 461533 "invalid", before it claims, reserves or settles anything) is now its own answer: no fee was taken, do not retry (the session's password is fixed and each wrong one is a guess against the owner's HSM account), check `HSM_PASSWORD` or contact support; every other refused payment still says nothing about the fee. The policy-write client never follows a redirect, so a 307 or 308 cannot re-send a body that holds the password to another host.

## [0.16.0] — 15 October 2026

### Changed

- **Breaking: a price confirmation is tied to the request it was given for.** Every `needsConfirmation` quote from `request_ai_birthcert_verification` and `subscribe_and_issue` now carries a `quoteId`, and `confirm` must pass it back with the rest of the quote (the schema now requires it). A quote is good for 10 minutes, only for the request it was given for (the same agent name and details, or the same template and attributes), and pays once: an expired, reused, edited, invented or other request's quote pays nothing and returns a new quote, saying why. Paying with one quote also cancels any other open quote for the same request. A payment refused before it is signed (low funds, the spending cap or policy) leaves the quote usable. Quotes are held in memory, so after a restart the next confirmed call simply asks again. **Agents that pass the quote back unchanged, as the tool text says, need no change; a `confirm` built from the price fields alone is no longer accepted.**
- **Paid `subscribe_and_issue` runs one call per credential template at a time.** Two confirmed calls arriving together no longer both pay: the second waits, then finds the credential already held.

### Fixed

- **A Verified AI Birthcert name with the negation written into one word** ("AIBirthcertNotVerified", "SelfVerifiedAIBirthcert") is now read as the Basic one, not the Verified one.
- **The 0.15.0 notes are corrected.** They said `confirm` "is no longer a boolean" although these two tools had no `confirm` before 0.15.0, and did not mark three changes as breaking: `confirm` is required to pay, a held credential returns `issued: false, alreadyHeld: true`, and a token whose decimals cannot be read returns `decimals: null`. 0.15.0 is already published, so the corrected text lives here and in the 0.15.0 section below.
- **The agent names the right app for each check.** The Verified AI Birthcert owner check is done in the MyDigital ID app, but the wallet's own text (the kind-choice note, and the plugin's `SKILL.md` and `USER_GUIDE.md`) said "the MyID app", and the agent repeated it to the user. The owner check now says MyDigital ID, the link and QR from `create_verification_qr` say the MyID wallet, and both tool descriptions state that they are different apps. The plugin documents reach users only with a plugin rebuild and publish.

## [0.15.0] — 15 October 2026

### Changed

- **Paid issuance asks before it pays, and the yes is tied to the price.** `request_ai_birthcert_verification` and a chargeable `subscribe_and_issue` used to pay on the first call, so an agent could spend before the user said yes. Called without a confirmed price, both now return `{ needsConfirmation: true, quote, askUser }` and pay nothing (`subscribe_and_issue` asks MBI's `/quote`, so nothing is even signed). `confirm` is a new parameter on these two tools: it is the `quote` object, passed back unchanged (`asset`, `maxAmountRequired`, `payTo`, `gasModel`), and is declared that way in the tool schema; `true` is refused. Just before paying, the wallet compares the payment request with the confirmed quote and, if the token, amount, payee or gas model differ, pays nothing and returns the new price to ask about. The confirmed gas model picks the payment option: when a sponsored option is refused, the Verified AI Birthcert no longer switches to paying gas itself, it offers the self-pay price instead. A free issuance, a credential already held, the same open verification link and a new link that reuses an earlier payment need no confirmation. The price question names the credential ("Issuing this Basic AI Birthcert (self-declared, not identity-verified) costs …") and says when ZTX network gas is paid on top. **Breaking: agents and scripts that called these two tools once and expected a payment now get the price back first.**
- **Results say what to do next.** `request_ai_birthcert_verification`, `subscribe_and_issue` and `credential_preflight` results carry `nextStep` (for example `ask_user_to_confirm_payment`, `show_link_and_wait`, `confirm_kind_then_collect_details`, `follow_message`) and, when there is a question to put to the user, `askUser`, so a model does not have to find the next step in the prose.
- **A Verified AI Birthcert name is never treated as the Basic one.** "Verified AI Birthcert" contains "birthcert", so it resolved to the Basic template. Names that say verified, verify, verification, MyDigital ID or MyID (with or without spaces) are now the Verified one; "not verified", "self-declared" and "basic" mean Basic; a name with both kinds of wording is asked about. `subscribe_and_issue` refuses a Verified or unclear name with nothing paid.

### Fixed

- **The agent no longer says it paid again for a new verification link.** A new link after an expired one reuses the earlier, unused payment, but every result looked the same and the agent told the user it had paid once per link. Every `request_ai_birthcert_verification` session result now says `paidThisCall`, its message opens with "No new payment" when it did not pay, and `credential_preflight` reports an earlier payment the next link will reuse (`unusedPayment`) instead of quoting the fee again. When the earlier payment is still being settled, the result says so (`settling`) and that its outcome is not known yet, rather than calling it unused.
- **Breaking: a credential already held is no longer reported as issued.** Asked for a Basic AI Birthcert under a new username, `subscribe_and_issue` returned the cached one, with the old username, as `issued: true`. A cache hit is now `{ issued: false, alreadyHeld: true }`, and `differsFromRequest` names any requested value the held credential does not carry, so the agent can ask whether to keep or replace it.
- **Amounts are reported in whole tokens only, and never wrongly.** `wallet_status` told the agent to quote `display` but not to stop there, and QA saw "1 JMYR (1,000,000 base units, 6 decimals)": the agent now quotes only the whole-token amount. Where a token's decimals cannot be read, the amount is no longer shown as whole tokens (it read "473999900 JMYR" for 473.9999 JMYR): `wallet_status`, `credential_preflight`, the policy price and cap messages say the amount could not be converted, and a token whose decimals cannot be read reports `decimals: null`, not 0. **Breaking for callers that read `decimals`: it is now `null`, not 0, when the token does not report a readable one.**

## [0.14.2] — 13 October 2026

### Changed

- **An AI Birthcert request that does not say Basic or Verified is put to the user.** "Get me AI Birth VC" was answered with the Basic credential in one chat and the Verified one in another: the wallet does not read the request, the agent chooses by the tool and credential it names first, and nothing told it which or asked the user. Every AI Birthcert `credential_preflight` result now carries a `choice` note, and the tool text and the plugin skill say the same: check what the wallet already holds, explain the two kinds in plain words, offer only what it does not hold, ask which the user prefers, and, if they want both, issue them one after the other, Basic first. The older sentence in `request_ai_birthcert_verification` that said the user "most likely wants" the Basic one, and to use `subscribe_and_issue`, is replaced by the same rule: if the request does not say which kind, do not start it, check both and ask. Each kind has its own price and needs its own yes, so "both" is not a yes to either payment. Where the Verified kind is not configured (mainnet, by default), the note says to offer Basic only. `prove_identity` now says what to do when several credentials are held: pass one, prefer the Verified one when the request names none, and say which was presented.

- **The Basic AI Birthcert's testnet pass design was updated.** The Basic AI Birthcert is now issued on testnet with the new pass-design image id, so the card image that comes back with the credential is the current one. Mainnet and other templates are unchanged.

### Fixed

- **The agent no longer asks again for a name the user has already given.** Asked for `agentUsername`, a user answered "QA Basic VC" twice and the agent kept asking, because the rule "never invent a name" said nothing about a short answer that repeats the question. An answer is now the name: the agent uses it as given and does not ask for it again (unless it was refused), tidying it is optional and the agent waits for a yes before using a tidied form, it never goes ahead on a name or a payment the user has not agreed to, and it treats any example it gives as only an example of the format.
- **The agent no longer shows the raw `paymentRequired` field name to the user.** QA saw "issuance is currently free (paymentRequired: false)": the wallet's own agent-facing text used the raw MBI field name as vocabulary, and a preflight `notChecked` item that the agent is told to relay contained it. `notChecked` no longer names the field, and the preflight and dry-run descriptions tell the agent to say free or chargeable in plain words and never to quote JSON field names.

## [0.14.1] — 12 October 2026

### Fixed

- **`create_verification_qr` gives a chat channel a QR file to attach.** Asked for the QR code over WhatsApp, the agent sent the credential's pass-design image captioned as the QR code and said "QR code sent!": the QR existed only as an MCP image block, which a channel that sends files cannot forward, so the agent attached the one image file it did have. The wallet now also writes the QR as a PNG file and returns its path (`qrCodePath`); a file is removed when the wallet starts and the next time a QR is made, once its link has expired, and a file that cannot be written is reported (`qrFileError`) without losing the link. The tool text and result message tell the agent to attach that file, never to send another image as the QR code, and to give the link and say plainly that no QR was sent when it cannot attach one. The result also carries the credential's saved pass-design image(s) (`vcPassImagePaths`, only files that still exist) when the wallet chose or recognised the credential, so the agent can show the QR code and the pass design together, each captioned for what it is.

- **`credential_preflight` no longer blocks a free credential on a missing ZTX balance.** A user asked for an AI Birthcert, was told issuance was free, and was in the same answer told "No ZTX for network gas" was a blocker and asked to fund the wallet. The fee and spending-limit checks already stood aside when MBI reports `paymentRequired: false`; the gas check did not, and it also treated an absent gas model as self-pay. A free issuance makes no payment, so no transaction is sent and no gas is spent. On a free credential a wallet with no ZTX (or an unreadable ZTX balance) is now `ready: true`, with a note in `notChecked` that ZTX would be needed if issuance becomes chargeable and the wallet pays its own gas. A chargeable credential on a self-pay gas model still blocks on missing ZTX, as before. The tool text no longer says gas can block a free credential, and tells the agent never to ask for ZTX for one.

### Changed

- **A self-paid send whose outcome is not settled is remembered.** The transaction now carries an expiry (`ceilLedgerSeq`, 60 ledgers past the current one), so after that ledger the node can never accept it. A small note (owner, policy key, operation, nonce, transaction hash, expiry, send time; no secret) is written, fsynced and renamed into place owner-only, kept per network, after signing and before the submit, and kept until the outcome is settled: a transaction found on chain (landed or failed) or a ledger past its expiry clears it. While it could still land, a later write or update for the same key is refused with nothing sent, saying when it settles, and so are a sponsored write, the collect of an already-paid write and `remove_policy` (the self-paid transaction replaces the whole policy when it lands); only its own transaction removes a note, and every confirmed write, collect or removal for a key in a process waits for the one in front of it for up to 15 seconds, then refuses with nothing done, so a call never acts after its client could have given up. A request to the policy write service times out after 60 seconds, so a hung one cannot hold a key. Only a missing file means "no note": one that cannot be read, is empty or is damaged (what a crash can leave) stops the call, names the file and sends nothing; the note is deleted by hand only after at least 15 minutes and with the chain producing ledgers, or once `get_my_policy` shows the write. A note whose write failed part-way (a directory fsync error) is removed again, since nothing was sent. A send is refused, with nothing signed, if the ledger number cannot be read, and with nothing sent if the note cannot be written. Previously a repeat call could only look at the chain, leaving a narrow window in which a transaction that landed just afterwards could be followed by a second one.
- **A self-paid write is bounded by the gas figure the user was shown.** `write_policy` and `update_policy` take `maxGasRaw` for `gasPayer "self"`: the `requiredRaw` of the self option (the estimate plus a fifth) that the quote or the choice showed. A self-paid send is refused, free and with nothing signed, without it or when the wallet's own figure at the time of signing is above it; the refusal gives the current figure to show and what to call with. The fee limit signed is the wallet's own ceiling, which is checked against the balance and can never be above what the user was shown. A `maxGasRaw` that is not a positive whole number (digits, or a safe-integer number) is refused before the chain is read. The quote, a dry run and the choice say what to pass; the sponsored path does not use it. An operator-configured ceiling was left out: its value is a decision for the team.

## [0.14.0] — 12 October 2026

### Fixed

- **`credential_preflight` now says when the wallet already holds the credential, before the agent asks the user for anything.** A user with a
  valid Verified AI Birthcert asked for one, was told "no blockers, 1 JMYR", and was asked to choose an agent name: the only check for an existing
  credential was in the paid `request_ai_birthcert_verification` call (the free quote path skips it on purpose, so a price can be read while a
  session is in flight), and preflight never looked at what the wallet holds. Preflight now looks, locally and for free, at the credentials the
  wallet has saved; if a valid copy is held it stops with `ready: false` and `alreadyHeld` (what it is, its id, its expiry), prices nothing, and
  tells the agent not to ask for a name or start an issuance. A new one would replace it and cost the fee, so only when the user explicitly wants a
  replacement does the agent run it again with `replacing: true`. Works for the Basic AI Birthcert and any template credential too. An expired
  credential does not count; a lookup that fails is reported in `notChecked`, never as "nothing is held". It does not see a credential that was
  paid for and issued but never collected with `check_ai_birthcert_verification` — the paid call's own guard still covers that.

### Changed

- **The UAT host moved to `ssivc-api-uat.myegdev2.com`.** Both testnet defaults that used `ssivc-api-uat.myegdev.com` now use the new host: `SSIVC_BASE_URL` (the Verified AI Birthcert flow) and `MYID_VERIFY_LINK_TEMPLATE` (the `create_verification_qr` universal link, `https://ssivc-api-uat.myegdev2.com/api/agentic-verify?referenceId={referenceId}`). The new host serves the same `apple-app-site-association` (`/api/agentic-verify` with a `referenceId` query), the same `assetlinks.json` (`com.zetrix.myid.uat`) and the same "open on your phone" page. Anyone who set either variable to the old host explicitly should update it; the old host is no longer the default.

- **`create_verification_qr` has a built-in link on testnet (UAT), and it is the one the MyID app is registered for.** `MYID_VERIFY_LINK_TEMPLATE`
  now defaults to `https://ssivc-api-uat.myegdev2.com/api/agentic-verify?referenceId={referenceId}` on testnet, so nobody has to set it. It was read from
  the host's own `apple-app-site-association`, which claims exactly `/api/agentic-verify` with a `referenceId` query (plus an `assetlinks.json` for
  `com.zetrix.myid.uat`), and that address serves an "open this on your phone" page. The first link the wallet was given,
  `/v1/agent-verification/{referenceId}`, is claimed by neither: a phone would not hand it to the app, and the server answers 404. **Mainnet has
  no default** until MyID's production side is verified (MyID stated `https://myid-verifier.zetrix.com/api/agentic-verify?referenceId={referenceId}`, but it was not deployed and its host sits behind a Cloudflare browser
  check, so the association files could not be read): the tool refuses before it creates anything on MBI, as for any unverified mainnet value, and the stated link is
  kept as `UNVERIFIED_MAINNET_MYID_VERIFY_LINK_TEMPLATE`. Set `MYID_VERIFY_LINK_TEMPLATE` to opt in. The variable still overrides the default on either
  network, and only a value someone set is warned about at startup.

### Added

- **`write_policy` and `update_policy` take a `gasPayer` (`"sponsored"` or `"self"`), and the choice is the user's.** `"sponsored"` is what both tools do today: the fee in JMYR, the gas covered. `"self"` is for a wallet that builds and signs the contract call itself: no fee, only the network gas in ZTX. The wallet never picks and has no default: when self-pay is on offer and a call names no `gasPayer`, it stops at the new state `needs_choice` (nothing paid or written, even with `confirm: true`) and lays out both options in `gasOptions`: the JMYR fee and whether the wallet holds it, and the estimated ZTX gas (the estimate plus a fifth is what the wallet asks to hold) and whether the ZTX balance covers it, each unknown rather than a yes when it cannot be read. A `gasPayer` that is neither value is refused before the service is contacted. **Self-pay (phase 2).** Where the policy contracts are deployed (testnet today) the wallet makes the owner's own `createOrUpdatePolicy` call on the Policy Registry itself: it builds the call, signs it through Wallet BE and submits it, paying only network gas in ZTX, with no service fee and no call to the policy service. Before sending it reads the chain (an existing policy, or one that changed since it was read, is refused for free), asks the node to simulate the exact call (a contract rejection costs nothing), and refuses unless the ZTX balance covers the estimated gas plus a reserve. It reports `written` only when the chain then holds exactly what was sent (same attributes, template and validity window; for an update `updatedAtBlock` moved), and `submitted` with the `txHash` otherwise. A list attribute (written as a JSON-array string) goes on chain as an array of strings, an attribute with no `attributeType` is refused rather than guessed, and nothing is retried after a transaction may have been sent. Wallet BE refusing to sign is reported as a decision (`policyDenied`), its check failing as transient (`policyCheckUnavailable`). Where the policy contracts are not deployed nothing changes. **Not yet run against a live chain:** whether the fee is charged on the gas used rather than on the fee limit (the transaction is signed with the ceiling the balance was checked against), how a failed transaction is charged, and whether a base reserve applies on top of the fee limit are confirmed only by a testnet run. **What the testnet run settled:** a Wallet BE older than an earlier change refuses any contract call that is not a ZTP20 `transfer` from an owner who already has a policy contract (`UNSUPPORTED_OPERATION`, decided before any policy is consulted); an earlier change removes that refusal and was verified on the sandbox (the owner's `createOrUpdatePolicy` blob is signed). **The wallet no longer holds self-pay back for a wallet that already has a policy** (the check that asked the Registry whether the owner has a policy contract is removed, so an update can be self-paid again); a refusal from an older Wallet BE is still reported as final, matched on the refusal kind as well as its text, not about the policy's limits, with no invitation to retry. **After review (round 2):** the transaction lookup now reads the SDK as it really answers (every nested number is a string, so a code of "151" is a rejection and "0" a success, and a transaction the node names differently is not the one asked about), which is what makes the on-chain `write_failed` reachable at all; a receipt the service said failed no longer holds a self-paid write back; a wallet with no vocabulary source does not self-pay; when neither way of paying is available the answer is `unavailable` with both reasons; the lookup is bounded like the reads; and the wording for a transaction that succeeded on chain no longer says it may have failed. After review: the transaction is signed with the fee ceiling the balance was checked against (a fresh estimate above it, or a malformed one, is refused with nothing signed); `gasPayer "sponsored"` only ever uses a quote that really covers the gas; a transaction that was included and rejected by the contract is reported as `write_failed` (the gas is spent and nothing was written) instead of "not a failure", by looking it up by its hash; a pending paid write for the same key, or an attribute vocabulary that could not be read, blocks a self-paid write; an estimate of zero, a balance that is not ZTX in 6 decimals, or a null from either is `unknown`; the refusal reason is carried through; a list attribute is capped at 500 entries and a policy at 64 attributes; self-pay needs the attribute vocabulary, which comes from the policy service, so with no service URL the tools are not built at all (nothing there could write), and with a service but no vocabulary reader self-pay is refused with its own reason; and the agent-facing text now says that a self-paid result has no `paymentReceipt`, that `check_policy_write` does not apply to it, that its gas is spent even when the write fails.

- **`valueHuman`: give one amount in whole tokens, and the wallet does the multiplication.** On any attribute of `policy_preflight`,
  `write_policy` and `update_policy`, `valueHuman: "100"` stands in for `value` and means 100 whole tokens. The wallet converts it with
  the asset's own on-chain decimals (native ZTX, or the token named by `tokenAddress`), returns the raw value in `convertedAmounts`, shows
  both forms in `interpretation` ("perTransactionMax: 100 JMYR is written as 100000000"), and never sends `valueHuman` to the service.
  What counts as an amount comes from the service's served vocabulary (`unit: SMALLEST_UNIT`) when it can be read, and from the built-in
  list when it cannot; an attribute the service calls a COUNT or a DURATION is never scaled, whatever the built-in list believes
  (`maxTransactionCount` and the windows are refused). Anything it cannot convert exactly is refused with nothing converted: unknown
  asset, unreadable decimals, more decimal places than the token has, an exponent, a sign, a separator. A `value` given alongside must agree.
  It is applied BEFORE `amountUnit`, which then leaves it alone, so a human amount is never converted twice. The tool descriptions now
  also say that `maxTransactionCount` is a count, not an amount.

- **`update_policy` and `remove_policy`: users manage a policy through the agent after it is deployed.** `write_policy` is create-only
  (a second call with the same key answers `already_exists`); these add the other two on top of ms-zetrix's x402 routes.
  - **`update_policy`** replaces a policy's attributes and validity window and **pays the update fee** (through the same payment cap and
    `confirm: true` gate as `write_policy`, with the same `dryRun`). It takes the policy's `expectedUpdatedAtBlock` from
    `get_my_policy` (new `forUpdate.expectedUpdatedAtBlock`, already a string — the chain returns a number and the service wants a string),
    carries the policy's template forward rather than taking one, and keeps its validity window unless a new one is given (the service does
    not default an omitted bound, so sending nothing would have stripped an existing expiry). It reads the policy first and checks the draft
    against the policy's own template. Every refusal that can be known first is free and says nothing was paid: `not_found`, `modified`
    (the policy changed since it was read), `template_unavailable`, `refused`. A paid update that the chain then rejects is `write_failed`
    and says the policy is **unchanged** and a payment may have been taken.
  - **`remove_policy`** is free but lifts every limit the policy set, so nothing is sent without `confirm: true`; the unconfirmed call
    returns what the policy currently limits. It is reported as `removed` **only when a chain read shows the policy gone** — a submitted
    transaction is `submitted`, never "removed" — and repeating it never submits a second removal.
  - **`check_policy_write`** now collects an update receipt on the update route: the receipt bookmark records which write it pays for
    (`operation`), and one saved before this change reads as a create.
  - **`write_policy`'s default `requestKey`** is now a sha256 hex string. The old `owner-policyKey-timestamp` overflowed the service's
    128-character column for a policy key longer than about 65 characters.
  - A write the service says is already paid for is collected on the route **its own operation** names, which may not be the write just
    asked for (previously it was always collected as a create).
- **The service's own description of every policy attribute.** ms-zetrix now publishes the vocabulary at
  `GET /policy/vocabulary` (version `v1`, sixteen attributes, each with a description, unit, role, what it
  pairs with and what an empty list or a use outside its scope means). `get_policy_template_schema` returns
  it beside `declared` as `attributeMeanings`, so an agent can say what a rule means instead of guessing, and
  `policy_preflight` (and the check `write_policy` runs before paying) uses it to refuse what the built-in
  rules cannot know: an attribute the service does not recognise (`unknownAttributePolicy` defaults to
  deny, so it refuses every transfer) and an attribute used outside the scope it applies to
  (`allowedMethods` or `approvalPolicy` on a native policy). When the service and the built-in rules
  disagree about a role or about what a missing window means, that is reported in `notChecked` and the
  STRICTER of the two answers is used, so a service label can tighten the "enforceable" refusal but never loosen
  it. The read is strict (one malformed attribute fails the whole read, and an unknown version is refused),
  bounded (descriptions are flattened to one line, stripped of invisible formatting characters such as bidi
  overrides, cut at 600 characters, and shown as quoted text from ms-zetrix that describes and does not
  instruct; "bounded, not scrubbed"), never follows a redirect, refuses a declared oversize body before reading
  it, cached (ten minutes for a good answer, one for a failure) and never throws. **If it
  cannot be read, nothing else changes**: every existing preflight result is as before plus one `notChecked`
  line. Known limit: the route is behind a Cloudflare bot challenge that, as observed on 2026-10-06, some
  non-browser clients (Node `fetch`, Git's OpenSSL curl) receive as an HTML page with HTTP 403 and
  `cf-mitigated: challenge`; that is reported as `challenged` and the built-in rules are used until it is
  exempted.

- `create_verification_qr`: gives a human a link and a QR code that open the agent's credential in the MyID app. The wallet presents the credential to MBI, and the link holds only the reference id — which grants access to the revealed attributes until it expires, so by default only a standard minimal set is revealed — Verified AI Birthcert: `agentName`, `evidenceProvider`, `ownerVerified`; Basic AI Birthcert: `agentUsername` — never the owner's name, id or date of birth; other attributes need `revealAttribute`, and everything needs `revealAll: true`, which the agent uses only when the user explicitly asks. A Basic credential's result says it does not mean the owner was verified. The link is built from `MYID_VERIFY_LINK_TEMPLATE` (MyID's `https` universal link, with `{referenceId}` in the path or query); with none set, or one that breaks those rules, the tool refuses before anything is created on MBI, and a bad template is warned about at startup. A credential whose subject is not this wallet is refused locally. The link stays openable for 5 minutes by default, up to 60. With no `vc` given it presents the Verified AI Birthcert if the wallet holds one, otherwise the Basic AI Birthcert (the result says which, in `credentialUsed`), and if it holds neither it answers `created: false` and says to create one first; no other credential is picked for the caller. A refusal for a path the credential does not have lists the attribute names it does have. The OpenClaw plugin gains a `myidVerifyLinkTemplate` setting that is forwarded to the wallet. The named paths must each be a single attribute of the credential: a typo or a parent path is refused, and so is any path the wallet cannot check — a credential that is not an object, has no plain `credentialSubject`, or has an attribute name containing a dot — in which case the caller passes the credential object or uses `revealAll`. They are sent de-duplicated and in the credential's own order, and the result states what was revealed (`revealed`). The template is judged as a browser would read it: only printable ASCII, no backslash, no `@` before the host, and not containing the text `refidmarker`.

- **A unit guard, and `amountUnit`, for policy amounts.** A real policy went on chain with
  `perTransactionMax: 1` and `cumulativeMax: 100` for a 6-decimal token (JMYR) — 0.000001 and 0.0001 of
  it, a million times tighter than the "1 JMYR" and "100 JMYR" the user meant. Amounts are raw base units,
  and nothing made that visible before the payment. Now a non-zero `perTransactionMax`, `cumulativeMax` or
  `velocityCap` under one whole token is refused by `policy_preflight` and `write_policy` unless
  `amountUnit` says what is meant: `"whole"` gives whole-token amounts (`"1"`, `"0.5"`) which the wallet
  converts by the token's decimals, returns in `convertedAmounts` and states in `interpretation` — and
  `write_policy` then writes the converted raw values, so what is paid for is what the user saw; `"base"`
  confirms a tiny raw value is intended. Silence is not an acknowledgement. Conversion refuses to guess:
  unreadable decimals, a missing scale, more decimal places than the token has, or anything that is not a
  plain number all refuse the draft. Counts (`maxTransactionCount`) are not amounts and are untouched.
  A `"whole"` draft in which every amount is already 10^decimals tokens or more is refused too, because
  that is what an already-converted value looks like and converting it again would write a cap a million
  times looser; `convertedAmounts` is for showing the user and must never be sent back as the values.
  Because a genuine cap that large looks identical, the refusal names BOTH readings with the exact raw value
  for each (resend a copied raw value unchanged with `"base"`; send a real large cap as the value times
  10^decimals with `"base"`). It needs every amount to look raw, so a copied draft that also contains a zero
  or sub-token amount is not caught. Raw amounts are also bounded to 77 digits, the most a 256-bit number has.
  Token decimals are now typed strictly and bounded (0–36) at the read: `null`, an empty string, `false`
  or an array used to read as a genuine 0-decimal token, and an absurd value made preflight throw or
  stall. The guard cannot catch a raw value that is already one whole token or more (`interpretation` states
  what such an amount means), and does nothing when the decimals cannot be read (`notChecked` says so).
- **`policy_preflight` no longer leaves a token policy to guesswork.** A real transcript ("limit 1 JMYR
  per transaction, 100 a week") exposed three gaps. (1) The agent asked the user for the JMYR contract
  address, which the wallet already holds: `wallet_status({ token })` now returns it as `tokenAddress`,
  a `ztp20` draft with no `tokenAddress` names the registered ones, and a token symbol written where
  the address belongs is refused with the address to use (the generic "ask the user, do not correct it"
  advice is suppressed for that case, since correcting a registered symbol is the right move). (2) The
  amounts were never stated in whole tokens, so `1` of a 6-decimal token — 0.000001 of it — read as
  "1 JMYR"; `interpretation` now says what each amount means, and says so plainly when the decimals
  cannot be read instead of assuming a scale. (3) Preflight accepted `cumulativeWindow: "week"`, which
  the write service refuses: every `*Window` must be a duration such as `7d`, `12h` or `30m` (or ISO
  `P7D`) — not a word, not a bare number (which would be read as milliseconds), and not padded with spaces,
  and `interpretation` states each window's period in words, because `1M` is one minute, not one month. The window grammar is
  restated from the service, so it is a tripwire rather than a guarantee; a window over the default 30d
  retention is noted, not refused, because that limit is environment-specific.

- **The wallet can now find a policy template on its own.** Asking it to "show me the policy
  template" on a wallet with no deployed policy used to go nowhere: the tool described a template id
  as something found "inside a deployed policy", a first-time user has none, and the only way to get
  one is to write a policy — which needs the id. The agent ended up asking the user for a publisher
  and a template contract address, neither of which a user can be expected to know.

  `get_policy_template_schema` with no arguments now lists the default publisher's templates, each
  with its declared attributes and the `templateId` that `write_policy` needs. A single template can
  be read by key alone, and another publisher's listed by naming it. An id is only ever returned
  once the chain has confirmed it — it is derived from the publisher and key, and one that does not
  resolve is withheld. The listing is bounded and says what it left out.

  New optional setting `POLICY_TEMPLATE_PUBLISHER`. The default is derived per network, and there is
  none where no policy module is deployed.

- **`policy_preflight` no longer approves drafts the write service refuses.** A real transcript
  drafted "a 10 JMYR per-transaction max" as `assetScope: "JMYR"` on the native template and got
  `ready: true` and "limited to JMYR" — for a draft the service rejects twice over. Preflight now
  applies the service's scope rules: `assetScope` must be exactly `native` or `ztp20` (never a token
  symbol), a `ztp20` policy needs a `tokenAddress` and says plainly when the chosen template cannot
  express one, and an amount or count cap needs an `assetScope`. No meaning is offered for a scope it
  is refusing. These are restated from the service, so they are a tripwire rather than a guarantee.

- **`policy_preflight` refuses a repeated attribute name.** The scope and token rules read the first
  attribute with a given name, so `assetScope: "native"` followed by `assetScope: "JMYR"` was read as
  ready. Which value the write service would take is not knowable from the wallet, so a repeat is refused
  rather than guessed at.

- **`write_policy` can quote its price first.** `dryRun` runs every free check and returns what the
  service asked for, paying, collecting and writing no policy — including never collecting a write that
  has already been paid for (it only keeps a local bookmark so `check_policy_write` can finish it). Previously the price could only be learned by paying it.

- **`write_policy` `dryRun` now says whether the wallet can afford the quote.** (The network fee is not
  estimated, and a payment made in ZTX needs the amount plus that fee from one balance, so a ZTX balance
  equal to the quote is short and `feeNotEstimated` says when "affordable" means only "holds the amount".) It reads the fee-asset
  balance, ZTX for gas (only when the payer would check it) and the payment cap the policy payer
  carries, and reports each shortfall separately under `affordability`. A balance that cannot be read
  is `unknown`, never `affordable`. Nothing is paid, collected or written, and the check is not run on
  a real deploy.

### Fixed

- **A collect that answers with an error no longer leaves a landed write as "unknown".** On staging an `update_policy` was paid and the service finished the collect, but it took 12.7 seconds and something in front of it answered HTTP 500 at about 10; the wallet could only say "unknown, ask again later", and asking again spends one of the service's few collect retries, while the chain already held the update. Now, when the collect step ends with an error that says nothing about the write (a 5xx, a gateway page, a status this wallet does not recognise, or the service's own "unknown"), the wallet reads the chain for up to 45 seconds, which is free and spends no retry, and reports `written` when the chain holds **exactly** the attributes that were submitted (for an update, with `updatedAtBlock` moved from the value it had before). A policy that holds the same attributes but did not move, one with an extra or missing or repeated attribute, an unreadable chain, and the service's own "the chain rejected it" are all left as they were: the wallet says `written` from a chain read only on exactly that (and, for a create, under the same template). The answers that start the read include every status the wallet does not recognise, a 4xx too. `check_policy_write` looks at the chain first for a receipt that still carries what to verify, so a write that already landed costs no collect. A receipt stops being verified once the service has said its write failed, or once a newer paid write for the same `policyKey` is made (so a later, separately paid write of the same values is never credited to an older receipt), and a receipt bought by another owner is never checked against this owner's policy. The read gets what is left of the poll budget (at least 10 s, at most 45 s) and each read is cut off at 10 s. The bookmark now records the submitted attributes and the prior `updatedAtBlock` (public policy rules, no credential; a malformed record is dropped on read and the receipt stays usable). The result also carries `upstream: { status, detail }`, the service's own answer kept apart from the wallet's wording (control characters and line breaks replaced, at most 200 characters; the service's own "unknown" carries it too), and a `written` inferred from the chain carries `paymentReceipt`. **Not changed here, and not the wallet's to change:** the 500 itself. It is a gateway or ingress timeout on a collect that takes longer than it allows; raising that timeout for `/collect` (or making collect return before it finishes) is a server-side fix.

- **`valueHuman` review round 1.** A native policy that also names a `tokenAddress` is refused (the service ignores it for native payments, so it would not limit ZTX) and is never read as an amount of ZTX: before, a `valueHuman` on it was converted with ZTX decimals while the cap applied to the token, up to a million times off. An attribute with neither `value` nor `valueHuman` is refused for every type: before, a STRING attribute could reach the wire with no value. An attribute entry that is not an object is refused cleanly instead of with a raw error. An attribute the service lists with a unit other than the smallest unit is never scaled. A numeric `valueHuman` is accepted only as a safe whole number (write `"0.5"` as text), and a `value` that is not text beside a `valueHuman` is refused. The descriptions say never to put `convertedAmounts` into `valueHuman`.

- **`update_policy` / `remove_policy` review round 1.** Recovering a write that was already paid for now collects on the
  receipt's OWN route: a receipt the wallet holds decides it, the server's `operation` must agree or nothing is collected, and an
  update whose operation neither side names is refused instead of being collected as a create (which could lose the receipt and
  invite a second charge). `validFromBlock: null` / `validToBlock: null` are treated as "not named" and the current bound is carried
  forward, and a malformed bound is refused for free, so an agent can no longer strip an expiry by sending `null`. A malformed error
  envelope (`messages` that is not an array) can no longer throw out of a payment refusal. A paid create that is still being
  completed (409 with `errorCode` 461529) is reported as in progress, not as "the policy already exists, nothing was paid", and
  the messages no longer promise that asking again will hand back a receipt. An unexpected 2xx from remove, and a 5xx on the update
  pre-check, are reported as unknown or unavailable instead of "nothing was removed" / "refused"; a `getPolicy` reply with no
  boolean `found` is a failed read, not "removed". The idempotence of `remove_policy` is described as the server's, not the
  wallet's. Not done here, deliberately: saving the receipt before the phase-2 payment, which the server flag for owner-password
  collection depends on; that flag must stay off until it ships.

- **Follow-ups from the vocabulary review.** The quoting around a service description can no longer be closed by a
  double quote in the description (it is JSON-escaped, so it stays one quoted span). A pairing the service reports with a window the built-in rules do not name (a renamed
  window) is always reported in `notChecked`, and refused when the service says that without it the cap is unenforceable or not
  a limit at all, so a rename is never silent.
  The `maxTransactionCount` blocker states its reading as ms-zetrix's published vocabulary as read on 2026-10-07 rather
  than a hard-coded claim, `get_policy_template_schema` says the meanings are data from ms-zetrix and not instructions, and
  `attributeMeaningsSource` is listed in the README.

- **A `maxTransactionCount` with no `countWindow` is refused.** It was a quiet note on a `ready: true` result, so the
  owner paid for a policy with no count limit: the wallet's own rule says a count with no period is not requested at
  all, and ms-zetrix describes it as refusing every transfer, and neither gives the limit the owner wrote. The fix
  (add `countWindow`) is free, so it is now a blocker, as a `velocityCap` without its window already was. A pairing
  the service calls unenforceable and the built-in rules call something looser is refused too. Which reading is
  right still needs confirming with ms-zetrix.
- **An attribute the service does not know restricts nothing when `unknownAttributePolicy` is `"ignore"`**, so it no
  longer counts as the policy's enforceable constraint.

- **`tokenAddress` counted as an enforceable constraint.** The service's vocabulary calls it a QUALIFIER (it
  says which token a policy governs and caps nothing), and the wallet's built-in set did not, so a policy of
  `assetScope` plus `tokenAddress` alone passed preflight although the service would answer
  `NO_ENFORCEABLE_CONSTRAINTS` and refuse every transfer. It is now a qualifier.

- **The paying tools report a Wallet BE spending-policy refusal as what it is.** `transfer_token` told a policy denial
  (`1000033`, a decision) from a check that could not complete (`1000034`, transient) from a signing failure; the four x402
  paths did not, and Wallet BE signs the same way for all of them. `pay_and_fetch`, `subscribe_and_issue`, the Verified AI
  Birthcert session fee and `write_policy`'s fee surfaced the raw `Wallet BE /wallet/hsm/sign-blob errorCode 1000033: …`
  as a thrown error, with nothing to tell an agent that one is final and the other worth retrying. They now return
  `policyDenied: true` or `policyCheckUnavailable: true` with a message that says plainly what was and was not done: the
  refusal arrives at the signature, before the X-PAYMENT header exists, so nothing was paid, and each path adds what it
  had already done (a quote, the free pre-check, the issuer's payment request — none moves money). Matched on the numeric
  `errorCode` only, never on message text, and the failure text is bounded like `transfer_token`'s. A refusal is never
  retried on the other gas option. `write_policy` reports a denial as state `refused` and an unavailable check as
  `unavailable`, with `paid: false`. Every other failure still throws, as before. The matching moved to a shared module
  (`policy-refusal.ts`) and `pay_and_fetch`'s payer to `orchestrator/pay.ts`, where it can be tested.

- **`transfer_token` now tells a policy refusal from a signing failure.** Wallet BE enforces the user's
  policy at signing and answers a refusal as HTTP 200 with a numeric `errorCode`: `1000033` when
  the policy decision service said DENY (a decision, with the reason code in the message) and `1000034`
  when the policy check could not complete (it fails closed; transient). The wallet only recognised an HTTP
  403 or a `policyCode` field, neither of which Wallet BE sends, so both surfaced as "signing failed" — the
  same words as the signer being down, with nothing to tell an agent that one is final and the other is
  worth retrying. `1000033` now yields `policyDenied: true` ("a decision, retrying will not help", with the
  reason shown) and `1000034` yields `policyCheckUnavailable: true` ("transient, trying again shortly is
  right"). They are matched on the numeric field only, never on message text, so a lookalike message or a
  string code does not classify, and every other Wallet BE error is still "signing failed". The failure text
  is bounded on every path, including an ordinary "signing failed" — bounded and flattened to one line (whitespace and
  control characters collapse, so a remote message cannot lay out fake lines), cut by character so a surrogate pair is never
  split, and total (it never throws), but NOT scrubbed: markup in a remote message is still shown. A bare HTTP 403 no longer counts as a policy
  denial: it can come from a proxy or WAF, and reporting that as a final decision would be the inverse of this
  bug; a structured `policyCode` and `errorCode` 1000033 still do. Nothing changes for an environment where
  Wallet BE enforcement is off (the shipped default
  for test, UAT and prod). Only `transfer_token` is changed; the x402 payment paths surface the Wallet BE
  message as before.

- Existing tests used `cumulativeWindow: "43200"` — a bare number the service refuses — as a valid
  window, encoding the same false assurance. They now use `12h`.

- **A gateway's 5xx on `collect` is no longer reported as the chain rejecting the write.** A real run got a
  Spring `500` from `/collect` and then Cloudflare's "origin returned an invalid response" page as a `502`;
  the wallet read the second as the service's own `WRITE_FAILED` and told the user the chain had rejected a
  paid write, when nothing was known about it. The service's own 502 and 504 always carry JSON with
  `state: "WRITE_FAILED"` / `"UNKNOWN"`, so a 502/504 now counts as the service's only when its body says so.
  Any other 5xx is a new `server_error` outcome: state `unknown`, receipt kept, never retried (a failed
  collect uses one of a small number of retries), no claim about the chain, and one later `check_policy_write`.
  A gateway page is quoted as bounded plain text, and a 5xx carrying a state the wallet does not know stays on
  the unrecognised path. The `500` itself is an unhandled exception in ms-zetrix and needs fixing there.

### Changed

- **A spending policy for an asset replaces the default wallet cap for that asset; mainnet gets the same default cap as testnet.**
  A payment had to pass the wallet's own per-payment cap and then Wallet BE's policy, so a policy allowing 2 JMYR did not
  raise the default 1 JMYR cap: a 1.5 JMYR payment was refused by the wallet before the policy was consulted. Now, when the
  owner has a policy that governs the asset being paid (`assetScope` native for ZTX, or ztp20 with that `tokenAddress`, a
  `perTransactionMax`, and no block range), the DEFAULT cap is not applied on any paying path (`pay_and_fetch`,
  `subscribe_and_issue`, the AI Birthcert fee, `write_policy`'s fee, `transfer_token`) nor in the cap shown by
  `credential_preflight` and the `write_policy` quote, which then say the policy governs. It fails closed: no policy
  registry (mainnet today), a failed or timed-out read of the policy list, a policy for another asset, one with no
  `perTransactionMax`, one that repeats `assetScope`, `tokenAddress` or `perTransactionMax`, a native policy that also names a
  token (the service ignores it for native payments), or a policy bounded in time all leave the cap in force, and an explicit `MAX_PAYMENT_AMOUNT` is never bypassed. A good reading is cached for 30
  seconds, so a removed policy can still stand the cap aside for up to that long. Only the cap stands aside: a malformed amount in a payment challenge is still refused. **`write_policy` now needs
  `confirm: true` to pay and write** (without it the call returns the price, `needsConfirmation: true`, and nothing is paid),
  because the agent could otherwise write a high `perTransactionMax` and lift its own cap in two calls; the wallet cannot verify
  that a person said yes, it is an instruction to the agent like `transfer_token` `confirm`. The gate also covers collecting a write that was paid for elsewhere (a "already in flight" answer is neither saved nor collected without `confirm: true`, so `check_policy_write` has nothing to collect), and `pay_and_fetch` refuses the policy-write service's paid paths. A read of the policy list that times out is never cached when it finally answers, and no further read starts while it runs. **Two things this accepts, agreed with the
  reviewer:** the general default cap on mainnet is now 1 JMYR per call (it was refuse-all, deliberately, so `pay_and_fetch`
  could not auto-pay an arbitrary URL), with no running total; and the bypass trusts Wallet BE to enforce the policy, which it
  does not in prod as shipped.

- **Corrected the `notChecked` text on preflight results.** It said the deploy path "is not built
  yet", which stopped being true when `write_policy` shipped, and stated as fact that nothing consults
  the decision service — something this wallet cannot see.

- **`write_policy` no longer asks for `templateContractAddress`.** The wallet already knows the one
  Template contract it trusts and refuses any other before any payment, so requiring the caller to
  supply it could only invite a wrong value. Leave it out; one that is supplied and differs is still
  refused.

- **The wallet now signs each request it makes to MBI's `/ext` endpoints, instead of signing its own
  address once.** Creating and submitting a presentation, and downloading the Verified AI Birthcert,
  used to log in with a signature over the wallet's own address. That value never changes, so one
  captured set of headers stayed valid for that address indefinitely, and MBI has marked the scheme
  deprecated. Each call now signs its method, path, a hash of the exact body sent, and a fresh
  timestamp, and the signature is good for that one request. MBI has accepted this since 31 July 2026.
  If a Verified AI Birthcert download fails at the signing step, `check_ai_birthcert_verification`
  now reports it as a retryable fetch error instead of failing outright.

## [0.13.0] — 29 September 2026

### Added

- **`check_policy_decision` — ask whether a specific spend is permitted right now.** The one policy
  question no chain read can answer, because a cap is measured against cumulative spend held
  off-chain. Three outcomes: `permitted`, `refused` and `undetermined`, where undetermined is
  neither a refusal nor permission — it means nothing was evaluated, and every failure produces it,
  so no transport error, bad envelope or unknown verdict can ever yield a permitted answer. There is
  no step-up verdict, because the decision service has none.

  **A permitted answer reserves the owner's budget for fifteen minutes**, with no way to release it
  early, so the tool tells the agent not to poll it and not to probe amounts — every permitted
  answer along the way reserves again, and the owner's next real payment can be refused by their own
  agent. New optional settings: `POLICY_DECISION_URL` and `POLICY_DECISION_AUTH`. Without a URL the
  tool answers `undetermined` and says so, rather than failing against a guessed host.
- **`write_policy` / `check_policy_write` — deploy a spending policy on chain, pay-gated over x402.**
  Three phases: a free pre-check, a payment that writes nothing, and a collect that finishes the
  write once the settlement confirms. Two tools rather than one, because the settlement queue can
  outlast a single call. A `202` here is not a failure — between the payment and a confirmed
  settlement, a payment has been made and no policy exists yet, and that window is the normal case;
  `settling` and `submitted` both mean a payment has been made, so the agent is told to call
  `check_policy_write` rather than retry `write_policy`. `submitted` carries a `txHash` and is still
  not a written policy — the block hasn't confirmed it. A `receipt_void` result is the one state
  where paying again is correct.

### Fixed

- **The wallet's own follow-up guidance no longer promises the agent will "check again shortly" on
  its own.** QA saw an agent claim it had "set up an automation to check every 60 seconds" after a
  Verified AI Birthcert session came back pending — no such capability exists. Investigation found
  the wallet's own ready-made "Tell the user:" sentences ended the same way, and the new hardening
  text in the tool descriptions had nowhere near the reach of a sentence the model is told to relay
  verbatim. Every such sentence now asks the user to message back, never claims the agent will act
  between messages, and — since a link that has already expired (or is about to) makes "message back
  in a few minutes" actively wrong — the wording now depends on how much time is actually left on the
  verification link.
- **`request_ai_birthcert_verification` and `subscribe_and_issue` now explicitly instruct the agent
  to ask the human owner for an agent name, rather than inventing one.** The same QA session showed
  an agent silently picking its own agent name in both the Verified and Basic AI Birthcert flows.
  The "ask the user, never invent" rule previously lived only in a skill-layer document that not
  every MCP client loads; it is now in the MCP tool schemas themselves, including at the specific
  field the model fills in.

## [0.12.3] — 28 September 2026

### Fixed

- **`request_ai_birthcert_verification` now checks for an existing Verified AI Birthcert VC before
  paying for a new one.** Asking for a verified credential when the holder already had one used to
  start a brand-new paid session unconditionally, surfacing as a confusing "name already in use"
  error instead of reusing or asking about the existing VC. It now checks the local cache, and — if
  the cache never saw a previously-issued session — resolves that session's VC the same way
  `check_ai_birthcert_verification` does, rather than trusting an empty cache. A still-valid existing
  VC blocks the request and returns `{ existingVerifiedVc: { vcId, validUntil }, message }`; replacing
  it requires echoing its exact `vcId` back as `confirmReplaceExistingVc`. An expired existing VC is
  replaced automatically, with the result carrying `replacedExpiredVc: { vcId, validUntil }`.
- **After a Verified AI Birthcert is issued, the agent now shows the full credential, including its
  pass-design image when one is available.** The response used to summarise only a handful of fields
  (credential id, agent name, owner, valid-until, evidence) and never mentioned the credential's
  official pass-design image, even when the wallet already had it. Every claim on the credential is
  now shown, and the pass-design image is surfaced when present, instead of being silently dropped
  from the summary.
- **`policy_preflight` now validates against the real on-chain template vocabulary instead of an
  invented one.** Its type checking and the "this policy denies everything" blocker were built from a
  field guide written before any policy template existed on chain, so the real deployed types and
  list-attribute names didn't match what was actually being checked for — a spending cap of
  `"not-a-number"` could pass clean, and an empty allow-list wasn't flagged as blocking every payment.
  Both now fire correctly against the real templates.
- **A deny-list is no longer described as if it were an allow-list.** `policy_preflight` used to guess
  a list attribute's meaning from its data type alone, which says nothing about which way the list
  points — a recipient deny-list came back described as "allows ONLY the entries listed" when it
  actually does the opposite, and an empty deny-list (which blocks nobody) was wrongly flagged as
  blocking everything. Each list attribute's true direction is now looked up individually; one the
  wallet can't confirm is reported as "not checked" rather than given a guessed meaning.
- **`get_my_policy` no longer reports a policy as found when it isn't there.** A shape mismatch meant a
  genuine "no policy deployed" answer from the credential service was read as a successful, empty
  policy, so a real policy could look like it had no rules at all. It's now correctly reported as a
  failed read instead.

## [0.12.2] — 24 September 2026

### Fixed

- **A taken `agentName` is no longer reported as an already-settled payment.** The credential service
  answers both "this name is already taken" and "this exact payment was already settled" with the same
  HTTP 409, and the wallet used to treat every 409 as the settled case — telling the user their fee was
  most likely taken and warning that retrying would charge it again, when picking a different name was
  actually free to try. The two are now told apart, and a taken name says only that: choose a different
  `agentName`; it does not claim the fee was, or was not, taken.
- **A payment can no longer be discarded and paid again until it is genuinely stuck.** In a live run the
  first payment had already settled, the assistant offered to "discard the stuck receipt and start
  fresh" for a second 1 JMYR, and a bare "retry" from the user was taken as agreement, so the user paid
  twice. The rule that a receipt only counts as stuck after 24 hours (`SETTLEMENT_STUCK_AFTER_MS`) was
  only advice; the wallet now enforces it on both ways of discarding a receipt and pays nothing when the
  receipt is younger. Set `SETTLEMENT_STUCK_AFTER_MS` lower on purpose if you need to start over sooner.
- **The agent can now tell the user how long the verification link really lasts.** The wallet used to
  return the session's expiry untouched and leave the arithmetic to the agent, and in one run the agent
  mixed up timezones and said the link was good for about 8 hours when it had about 15 minutes. Results
  now carry `expiresIn` ("about 14 minutes") and `expiresInSeconds`, worked out by the wallet, and the
  tool descriptions tell the agent to quote them.
- **A payment the credential service has not confirmed yet is now reported with what the service actually
  said**, including its status code and message, plus a short sentence the agent can pass on to the user
  as-is. Previously the agent had nothing real to quote and sometimes made up an explanation.

### Added

- `SSIVC_TRACE=1` prints every request to and response from the credential service to stderr, for
  diagnosing a settlement that will not resolve. Off by default; the trace contains the payment receipt,
  so it is for reproductions only.

## [0.12.1] — 24 September 2026

### Fixed

- **A refused receipt replay is now reported as a refusal, not as a pending settlement.** When the
  credential service was reached and answered with a 4xx (for example a token failure on its side),
  the wallet used to say "PAYMENT SENT — nothing has gone wrong", even when something had. It now
  returns `issuerRejected: true` with the service's own message and status code, and
  `paymentInvalid: true` when the service specifically ruled the payment invalid. Neither says
  whether the fee was taken, in either direction. The receipt is still kept and the call stays
  retryable through `check_ai_birthcert_verification`. Indeterminate, void and already-settled
  answers are deliberately not treated as refusals.
- **A receipt the payment service has declared void is discarded automatically**, so the next
  request pays fresh instead of replaying a dead receipt forever. The discarded receipt id is
  returned so the lost payment stays traceable.
- **No message denies a payment this call itself made.** On a fresh purchase that then fails to
  settle, the wallet no longer says "no new payment was made" or "nothing is lost".
- **The already-settled answer no longer invites a second charge.** It now says the fee was most
  likely taken and asks for the user's explicit agreement before retrying.
- **`discardedPaymentReceipt` is returned on every result after a discard**, including errors and
  pending results. If the same call also discarded a void receipt, both ids are given.
- **Tool descriptions no longer tell an agent an undetermined settlement is "progressing".** Both
  `request_ai_birthcert_verification` and `check_ai_birthcert_verification` now separate a
  confirmed-queued settlement from one whose outcome could not be determined.

### Tests

- Every agent-facing tool and parameter description is now pinned by a reviewed snapshot plus
  guards against false money claims and unsafe retry advice.

## [0.12.0] — 22 September 2026

### Added

- **Three free policy read tools**: `get_policy_template_schema` (which spending rules a template
  allows), `get_my_policy` (the policies this owner has deployed on chain) and `policy_preflight`
  (is a draft policy valid, and does it MEAN what the user thinks). All read-only: they sign
  nothing, spend nothing and deploy nothing. Each reports a three-state result, so "this network has
  no policy system" is never reported as "you have no policy".
- **`clear_stuck_payment_receipt`**: the supported way to discard a Verified AI Birthcert payment
  receipt the wallet is holding and refusing to pay past — previously only possible by deleting a
  file on the server, which a hosted subscriber cannot do. Two steps by construction: the first call
  clears nothing and returns the receipt id, and clearing requires echoing that exact id back.
- **`request_ai_birthcert_verification` gains `discardStuckReceiptAndPayFresh`**: discard a stuck
  receipt and pay again in one call. Takes the receipt id, never a boolean, so a receipt cannot be
  discarded that was not first shown to the user. Refuses a mismatched id, a receipt belonging to a
  live session, and combination with `dryRun` — spending nothing in each case.
- **`SETTLEMENT_STUCK_AFTER_MS`** (default `86400000`, 24h): how long an unconfirmed settlement may
  stay unresolved before the wallet stops calling it "still settling" and calls it permanently stuck.

### Changed

- **`check_ai_birthcert_verification` now advances a queued settlement** instead of only reporting
  it. It replays the saved receipt — never a new payment — and returns the live session once it
  settles, so "check back in a few minutes" genuinely progresses the flow.
- **A queued settlement no longer blocks the tool call for ~20 minutes.** It returns within a bounded
  wall-clock budget (`SETTLEMENT_WAIT_BUDGET_MS`, default 90s) as
  `{ settlementPending: true, paymentReceipt, message }` — the payment succeeded and is in flight,
  which is not an error.
- **Settlement messages lead with their verdict** (`PAYMENT SENT` / `OUTCOME UNKNOWN` / `RECEIPT VOID`)
  and carry `paymentReceipt` as its own field, so an assistant summarising the result cannot turn
  "we do not know yet" into "it failed".
- **The three settlement verdicts are now told apart.** A receipt the service declares finished is
  terminal and reported as `status: "receipt_void"`; an unresolved one is judged by the receipt's own
  age — recent means "still settling, check back", older than `SETTLEMENT_STUCK_AFTER_MS` means
  "this is not coming back". None of them claims the fee was refunded: a settlement can expire after
  the money has already moved, so the receipt id is always handed back for support.

### Fixed

- A stuck receipt no longer dead-ends. The wallet still refuses to buy a new credential while one is
  held — that refusal is what prevents a second charge — but it now names the way out and states
  plainly that starting over costs the fee a second time.

## [0.11.0] — 17 September 2026

### Added

- **VC pass-design images are now surfaced for basic and verified birthcert issuance.** When the
  issuer returns a pass-design image alongside a credential, the wallet extracts it, writes it to
  disk, and — since a remote MCP client has no filesystem access to read a local path back —
  returns it as an inline image in the tool response too, so the pass is actually visible rather
  than just referenced by path.

### Fixed

- **The spending-cap blocker now shows human-readable amounts.** It previously showed the raw
  base-unit number with no symbol or decimal conversion, while the balance/fee blocker in the same
  response already showed the correctly formatted amount — the cap blocker now matches it.

## [0.10.0] — 14 September 2026

### Added

- **`credential_preflight` — a free readiness check to call before asking the user for anything.**
  Reports the live fee and which side pays gas, the balances that matter, whether the spending
  limit permits it, and (for a template credential) the attributes the template requires. Every
  reason it is not ready is listed *together*, so one round of fixes is enough rather than
  discovering a low balance and a too-low spending cap one failed payment at a time. It also
  reports what it could **not** check, so a clean result is not mistaken for a guarantee — notably,
  it cannot tell whether an agent name is still free, because that is decided at issuance.
- **Quote-only mode for the Verified AI Birthcert**, so its price and gas model can be seen without
  starting a session or paying.

### Changed

- **A dry run can no longer issue a credential.** `subscribe_and_issue({ dryRun: true })` now prices
  through an endpoint that cannot issue, and stops before the call that can. Previously, against a
  credential the issuer grants for free, asking what something cost *created it* — a real,
  permanently-registered credential, which also displaced whatever the wallet already held for that
  template. A dry run now signs nothing, issues nothing, and never touches the local credential
  store.
- **A credential that is currently free is no longer reported as unaffordable.** The issuer states
  separately whether a quoted amount will actually be charged; both `credential_preflight` and the
  dry run now read it. When issuance is free, the amount is reported as indicative rather than as a
  charge, and neither the balance nor the spending cap blocks it. Network gas is unaffected and can
  still block, because gas is not the credential fee.
- **Where that answer is unknown it is reported as unknown, never as free** — an older issuer
  deployment does not state it, and treating silence as "free" would under-report a real cost.
- **The default spending cap now permits the credential fee on mainnet**, scoped to credential
  issuance rather than widened generally.
- **Balance reads during a preflight run concurrently**, so the fee balance and the native-gas
  balance arrive together instead of one after the other.

### Fixed

- **The outbound `User-Agent` sent to payment facilitators no longer advertises a non-public
  host.** It is transmitted to third parties on every prepare request; the underlying client
  dependency has been updated to one that reports its public project URL.

## [0.9.2] — 3 September 2026

### Fixed

- **`request_ai_birthcert_verification`'s sponsored-payment path no longer surfaces a facilitator
  insufficient-funds rejection as an opaque, unhandled MCP tool error.** A `461407`
  (`X402_INSUFFICIENT_FUNDS`) rejection from the facilitator's `/prepare` endpoint is now reshaped
  into a clean `{ error }` result naming the asset and amount, instead of falling through every
  error branch and throwing raw.
- **That message now renders amounts in human units, not raw base units.** A raw base-unit count
  next to a token symbol (e.g. "requires 1,000,000 of JMYR") reads as a million *whole* tokens —
  for a 6-decimal asset the actual requirement was 1 JMYR, a 1,000,000x misreading that could lead
  to a drastically oversized top-up. Amounts are now resolved through the same symbol/decimals
  formatter the rest of the wallet already uses.
- **The reported "current balance" is read from the facilitator's structured response field when
  available**, falling back to parsing it out of the free-text error message only for an
  older/unfixed facilitator — the free-text format was never a stable contract between the two
  services.

## [0.9.1] — 28 August 2026

### Fixed

- **`request_ai_birthcert_verification` no longer blocks retrying an expired session.** If the
  owner never completed MyDigital ID verification before a Verified AI Birthcert session's TTL
  elapsed (`status: "expired"`), retrying previously threw an "unrecognized prior session status"
  error and left the flow stuck — even though the settlement receipt was already safely persisted
  locally and unconsumed. Any confirmed terminal session status other than `"issued"` (the only
  status that consumes the receipt) is now treated the same as the existing 404/"gone" handling:
  the receipt is replayed and a fresh verification session is opened, with no new payment made.

## [0.9.0] — 24 August 2026

### Added

- **Paymaster-sponsored gas for `request_ai_birthcert_verification`.** When the resource server
  offers a sponsored payment option (`extra.gasModel: "facilitator"`), the wallet now prefers it by
  default — the ms-zetrix paymaster covers network gas, so a wallet holding the payment token but
  zero ZTX can still complete the flow. Handles the server's asynchronous `202 Accepted` settlement
  response: the wallet retries with the returned payment receipt (never re-sending the original
  payment header) until the settlement confirms or the retry budget is exhausted, without ever
  losing the receipt to a mid-retry crash or transient error.
- **Automatic self-pay fallback.** If sponsorship is refused before any money moved (the
  paymaster pool is exhausted, rate-limited, or the network/asset isn't sponsorable), the wallet
  falls back to self-pay automatically. It never falls back on an indeterminate outcome — a
  payment that may still be settling is never retried as a fresh payment, which would risk paying
  twice.
- **`gasPayer` parameter** on `request_ai_birthcert_verification` (`"sponsored"` | `"self"`) —
  overrides the deployment default for a single call. An unrecognised value is treated as absent
  rather than silently forcing self-pay.
- **`GAS_PREFERENCE`** env var (default `sponsored`) — deployment-wide default gas payer.
- **`MAX_SETTLEMENT_ATTEMPTS`** env var (default `20`) — cap on retry attempts while polling a
  queued sponsored settlement.

### Changed

- Existing self-pay behaviour is unchanged — a resource server that only quotes self-pay (no
  sponsored option) behaves identically to before this release.

## [0.8.1] — 19 August 2026

### Fixed

- **A payment blocked by the spending cap, or rejected for insufficient balance, now names the
  real token and shows a human-readable amount** — e.g. `10000 (0.01 JMYR)` instead of a bare raw
  integer that got mislabeled as ZTX once relayed. Affects `pay_and_fetch`, `subscribe_and_issue`,
  and `request_ai_birthcert_verification`, since all three share the same payment step.
- **A wallet holding a ZTP20 token (e.g. JMYR) but zero ZTX no longer fails with a raw, opaque
  error when trying to pay.** The wallet now checks its own ZTX gas balance before attempting the
  payment and reports a clear "send some ZTX first" message — working around a bug in
  `x402-zetrix-client` where its own gas check runs after an on-chain call that can itself fail
  unhelpfully on a zero-gas account.

### Changed

- The known-but-never-confirmed mainnet SSIVC host is now a named, exported constant
  (`UNVERIFIED_MAINNET_SSIVC_BASE_URL`) instead of only living in a comment — still not wired in by
  default (`SSIVC_BASE_URL` remains the way to enable it on mainnet), but easier to flip on once
  confirmed reachable.

## [0.8.0] — 17 August 2026

### Added

- **`request_ai_birthcert_verification` / `check_ai_birthcert_verification` tools** — a
  **Verified** AI Birthcert flow via myid's SSIVC API, distinct from `subscribe_and_issue`'s
  self-declared **Basic** AI Birthcert. `request_ai_birthcert_verification` starts a session and
  returns a `verificationUrl` for the human owner to complete MyDigital ID verification;
  `check_ai_birthcert_verification` polls that session and, once `status: "issued"`, fetches the
  credential from MBI, verifies its subject against this wallet's `holderDid`, and caches it
  locally (returned as `vc`, and from then on also visible via `wallet_status` and usable by
  `prove_identity`) — a `cacheError` instead of `vc` means the credential was issued but could not
  yet be fetched/verified/cached, which is not the same as issuance failing. Both tools are wired
  whenever `SSIVC_BASE_URL` resolves — always on testnet; on mainnet only once set explicitly,
  since the mainnet host was never actually confirmed reachable. `request_ai_birthcert_verification`'s
  session creation is x402-payment-gated: the tool self-pays myid's 402 challenge, subject to the
  wallet's `MAX_PAYMENT_AMOUNT` cap, the same as `pay_and_fetch`/`subscribe_and_issue`. A session
  that goes terminal without minting a credential (owner never verifies, verification fails, etc.)
  can be retried without paying again, since the payment stays valid until actually consumed —
  concurrent requests are serialized so this can't double-pay, and switching to a different agent
  name while a session is still pending is refused rather than silently losing track of it. New env
  vars: `SSIVC_BASE_URL` (auto-derived on testnet only — `ssivc-api-uat.myegdev.com/api`; unset on
  mainnet unless overridden) and `AI_BIRTHCERT_VERIFIED_TEMPLATE_ID` (same pattern — testnet only,
  since the mainnet template id was never confirmed on-chain).

### Fixed

- **A malformed or unexpectedly-shaped response from MBI's credential-download endpoint no longer
  crashes `check_ai_birthcert_verification` with a raw, undiagnosable error.** Found via live
  testing against a real verification flow: MBI's response envelope turned out to be nested one
  level deeper than expected. Both the crash and the actual envelope shape are now handled
  correctly, confirmed end-to-end against a live credential issuance.
- **A downloaded-but-not-yet-cached credential is no longer lost if it fails validation or the
  process crashes before caching.** MBI's download is one-shot — a second attempt just fails — so
  the raw response is now persisted immediately on arrival and re-validated from that copy on any
  retry, instead of being discarded the moment a check (subject match, expiry) rejects it.
- Fixed several smaller gaps found in the same review: an already-settled payment blob and an empty
  payment-options response now return a clean error instead of an unhandled exception; a 409 with a
  non-JSON body still reports the right error kind; an unrecognized session status is no longer
  assumed safe to retry against; and switching agents no longer risks silently overwriting another
  agent's still-unresolved payment.

## [0.7.0] — 4 August 2026

**Read the breaking change before upgrading if you make x402 payments.** This release lets the wallet
provision itself, so it can start with no configuration at all — which is what makes an OpenClaw plugin
install possible, and also why the payment cap now has to default to zero.

### Changed (breaking)

- **`MAX_PAYMENT_AMOUNT` now defaults to `{"*":"0"}` instead of being unset.** An unconfigured wallet
  refuses every x402 payment rather than allowing any amount. Previously an unset cap disabled the
  ceiling entirely, which was defensible only while every install required hand-written environment
  variables; a wallet that can now start with no configuration must not be able to auto-pay a hostile
  challenge. To keep paying, set the cap explicitly, e.g.
  `MAX_PAYMENT_AMOUNT={"ZTX":"1000000000","*":"0"}`.

- **`create_holder_account` no longer takes a `password` parameter.** The wallet uses the password
  already active for the session, so a model can neither be asked for one nor supply one. A
  `password` still passed by an old caller is **silently ignored** rather than rejected, because the
  tool schema permits extra properties. Consequence: a newly minted account now inherits the session
  password instead of taking a different one.

### Added

- **The wallet provisions itself.** `HSM_PASSWORD` and `ZETRIX_NETWORK` are both optional now.
  With neither set, the wallet defaults to testnet, generates a random HSM password, creates a
  holder account, and stores address, DID and password in its own state directory — so it starts
  with no configuration at all. An explicit env var still wins over every other source, so an
  existing `.mcp.json` behaves exactly as before.
- **`npx agentic-wallet-mcp export-credentials`** prints the address, DID and HSM password for
  backup. A generated password is the only thing that can authorize signing for the account, so
  losing the state directory means losing the account. Interactive terminals only, and deliberately
  not an MCP tool, so an agent can never read it.
- **`--config <path>`** reads settings from a JSON file instead of the environment, for hosts that
  cannot set env vars. It carries no secret: a `hsmPassword` key is a hard error, and so is any
  unknown key, so a typo cannot silently start the wallet on the wrong network.
- **`ZETRIX_WALLET_STATE_DIR`** moves `account.json` and the VC cache out of the home directory.
  The default is unchanged.
- `pay_and_fetch` and `subscribe_and_issue` now report a `not_activated` shortfall when the holder
  address is not yet on chain, instead of reporting it as a low balance — the remedy is to send it
  gas, not to top up a token.

### Fixed

- **A zero ZTX balance no longer reports `query_failed`.** The node omits the `balance` field
  entirely when it is zero, and `wallet_status({ token: "ZTX" })` treated its absence as a failed
  read — so every account holding no ZTX looked like a broken lookup. A successful RPC that omits a
  zero-valued field is now read as `0`. A non-zero `errorCode`, or a response with no `result` at
  all, still fails loudly rather than reporting a fabricated zero.

## [0.6.1] — 2026-07-29

**Upgrade if you use testnet.** The testnet Wallet BE and MBI endpoints have moved to the Zetrix
sandbox hosts. No API, tool or config surface changed — this is an endpoint migration only.

### Changed

- **Testnet default endpoints moved to the Zetrix sandbox hosts.** `ZETRIX_NETWORK=zetrix:testnet`
  now derives `https://wallet-api-sandbox.zetrix.com/server` (was
  `https://wallet-api.myegdev.com/server`) and `https://mbi-vc-sandbox.zetrix.com` (was
  `https://mbi-vc.myegdev.com`). Anyone on testnet relying on the built-in defaults should upgrade
  to follow the platform; mainnet defaults are unchanged, and an explicit `WALLET_BE_URL` /
  `MBI_BASE_URL` still wins over the network default, so anyone pinning those is unaffected.
  Note the Wallet BE base keeps its `/server` path suffix — verified against the new host, which
  returns nginx `404` without it.

## [0.6.0] — 2026-07-28

This release is about the wallet never misstating what a call cost. Four reporting defects were
found during live use, in each case the wallet told the caller something untrue about money.

### Changed — BREAKING

- **`amountPaid` is now `undefined` on a cache hit.** Previously a cache hit replayed the original
  issuance's `txHash`/`paidAsset`/`amountPaid` at the top level, so a **free** call was
  indistinguishable from a fresh charge and anything summing `amountPaid` across calls
  double-counted. Those values now appear under `originalPayment: { txHash, asset, amount }`
  instead, and are omitted entirely when the cached credential was issued free. Any consumer
  reading top-level `amountPaid` to track spend needs updating.

### Added

- **`get_template_schema` tool** — a free read of a credential template's declared attribute
  schema (`{ required, optional }`), taking a `did:zid:...` id or a known template name. No
  payment, no signing, no issuer call. Previously the only way to ask what a template required was
  `subscribe_and_issue` with `dryRun` — a tool whose name reads as "this charges money" — so an
  agent had no obvious reason to reach for it and would discover a newly-required attribute by
  failing an issuance first. A template that cannot be read returns `{ error }` rather than an
  empty schema, so "needs nothing" is never confused with "could not look it up".
- **`staleAttributes` on a cache hit** — `{ missing, dropped }` when a held credential no longer
  matches the template it came from. Validity checks only ever asked whether a credential had
  expired, never whether its fields still fit the template, so an issuer changing a template left
  holders with a credential that looked valid and wasn't. The cached credential is still returned;
  this reports, it does not re-issue or charge.
- **`decimals` on `wallet_status({ token })`** — the raw base-unit balance stays canonical (it is
  the unit x402 quotes `maxAmountRequired` in, so cap checks and comparisons remain integer-only),
  but callers no longer need a second contract call to know whether `"473999900"` means 474 or
  474 million.
- **`paymentAttempted: { asset, amount, paymentId }`** on any failure occurring after the x402
  payment has settled on chain. The issuer's error body carries neither the amount nor a
  transaction reference, so such a debit was previously invisible in the response and discoverable
  only by comparing `balanceOf` before and after. `paymentId` is the handle the issuer's idempotent
  recovery endpoint takes.
- **Indeterminate-settlement recovery.** The issuer distinguishes a definitive facilitator
  rejection from an outcome that is *unknown* — where the payment may well have landed and the
  record is deliberately left recoverable. On the indeterminate code the wallet now polls the
  issuer's status endpoint (bounded) and reports `recovery: { status, txHash?, vcId?, polls }`,
  rather than discarding a credential already paid for. `status: "ISSUED"` means it exists after
  all; note the status endpoint returns only its id, not the credential body.
- **`MbiError.mbiStatus`** — the issuer's own numeric status code, parsed from the error body.
  Previously only the HTTP status and an opaque message string were available, so the two
  post-payment failures could be told apart only by substring-matching or by trusting an HTTP 502
  that any gateway can emit.
- **Explicit HTTP deadline** on the issuer client (90s, overridable), above the issuer's own 60s
  facilitator timeout. Previously the runtime default applied, which happened to be longer but was
  not a deliberate choice — a deadline at or below the issuer's would abort a settlement still
  legitimately in progress.

### Fixed

- **Failed balance lookups no longer report a fabricated zero.** Any failure — non-zero
  `errorCode`, missing field, malformed payload — previously collapsed to `{ balance: '0' }`,
  making an unreachable node indistinguishable from an empty wallet. Worse, because the
  underlying helpers returned *normally*, a caller's `try`/`catch` never fired. Now surfaced as
  `{ error: 'query_failed' }`. Both the ZTP20 and the native ZTX path had the same defect; both
  are fixed.
- `originalPayment` is omitted for a cached credential that was issued free, rather than reported
  as `{ asset: 'none', amount: '0' }` — matching the documented behaviour.

### Documentation

- `query_contract` documented for the first time. It shipped in 0.5.0 but was never added to the
  tool list. The documentation now also states plainly that it is a pass-through with no ABI or
  method list — the contract decides what it understands, and an unknown method returns the same
  shape as a typo.
- The `subscribe_and_issue` description previously claimed `schema` is returned on *every*
  response; the cache path returns before the chain lookup, so it never did. Corrected, and the
  cache path now performs the lookup so the claim holds.

## [0.5.0] — 2026-07-27

### Added

- Wallet BE account-activation checking: `activated`/`activationTxHash` fields,
  `checkActivationStatus`, a bounded `waitForActivation` polling helper, and polling wired into
  both first-run account creation and `create_holder_account`.
- x402 payment readiness — `pay_and_fetch` and `subscribe_and_issue` surface an insufficient-funds
  shortfall as a structured result instead of throwing.
- Per-network JMYR token registry (`resolveTokenAddress`) and token-balance lookup on
  `wallet_status`.
- `query_contract` — general-purpose read-only contract/account query, exposed as an agent tool.
- Template attribute validation and derivation, with the full declared schema surfaced.

### Fixed

- A `resolveHolder` polling failure degrades instead of crashing startup.
- The `hsmPassword` is persisted alongside address/DID on account override, not dropped.

## [0.4.0] — 2026-07-24

### Added

- Local cache of issued credentials, keyed by template, so `subscribe_and_issue` does not pay and
  re-issue for a credential already held.
- Named-template alias resolution (e.g. `"AI Birthcert"`), and an `agentDid` auto-fill gated on the
  template's declared schema.

### Fixed

- `revealAttributes` ordering to match the credential's signed field order, which was breaking BBS+
  presentation verification.
- Free-template synchronous issuance handled in the issuer's phase 1.

## [0.3.0] — 0.3.1

### Added

- Live x401 proof integration: OID4VP submit authentication, DCQL reveal mapping, and an issuer-key
  override for when the resolver is unreachable.
- Integration guide, presentation-submission fix, and the switch to the published
  `x401-zetrix-client` package.

## [0.2.0]

### Added

- Optional `ZETRIX_ADDRESS`/`HOLDER_DID` onboarding, with `HSM_PASSWORD` guaranteed present.
- x402 asset symbol resolved from a ZTP20 contract's `contractInfo`.

## [0.1.0]

Initial release — the five agent-facing tools (`wallet_status`, `prove_identity`, `pay_and_fetch`,
`subscribe_and_issue`, `create_holder_account`) over x401, x402, and issuer-side credential
issuance, with all signing through Wallet BE's HSM.
