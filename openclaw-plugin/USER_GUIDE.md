# Zetrix Agentic Wallet — user guide

Gives your OpenClaw agent a Zetrix wallet. It can prove who you are, collect verifiable credentials,
and pay for pay-per-use resources — without you creating an account, choosing a password, or editing
any configuration.

**Two things to know before you start:**

- The wallet **creates its own account and password**. You never type either. That also means the
  credentials exist only on this machine — [back them up](#backing-up-your-wallet).
- Out of the box it **pays nothing**. Free credentials still work; anything with a fee is declined
  until you [set a spending limit](#setting-your-spending-limit).

---

## 1. Install

```bash
openclaw plugins install clawhub:zetrix-agentic-wallet
openclaw plugins enable zetrix-agentic-wallet
openclaw gateway restart
```

Check it worked:

```bash
openclaw plugins list          # zetrix-agentic-wallet, enabled
openclaw mcp doctor            # zetrix-agentic-wallet: ok
openclaw mcp probe zetrix-agentic-wallet   # 29 tools
```

Nothing else is needed. No `npx`, no account signup, no password, no MCP configuration.

The first time the wallet runs it creates a Zetrix account on **testnet** and stores it under
`~/.openclaw/zetrix-agentic-wallet/state/`.

## 2. Try it

Open the dashboard and ask in plain language — you do not need to name tools:

```bash
openclaw dashboard
```

> **What is my Zetrix wallet address?**

You should get an address starting `ZTX3…`, a holder DID, and the network (`zetrix:testnet`).

Other things that work straight away, all free:

> Do I hold any verifiable credentials?
> What is my ZTX balance?
> What attributes does credential template X require?

## 3. What it can do

| Ask for | Costs money? |
|---|---|
| Wallet address, DID, network, balance | no |
| Which credentials you hold | no |
| What a credential template requires | no |
| Reading on-chain contract data | no |
| Reading the spending policy you have set on chain | no |
| Checking a draft spending policy before you set it | no |
| Proving your identity to a service | no |
| Showing a person a link and QR code to verify the agent in the MyID wallet | no |
| **Fetching a resource that charges per use** | **yes** |
| **Obtaining a verifiable credential** | **yes** |
| **Starting a Verified Agent Cert check (owner identity verification)** | **yes** |
| **Setting, changing or removing a spending policy on chain** | **yes** (a fee, or only network gas if you pay it yourself; quoted before you pay; removing one is free) |

The paid actions are refused until you set a limit.

Before it shows a credential to anyone, the wallet asks the issuer's service whether the credential has been **revoked**. If it has,
the agent tells you. The wallet only warns and still shows it, so you decide what to do. If the issuer's service cannot be reached,
the wallet says it could not check; that is not the same as the credential being fine.

---

## Setting your spending limit

Leave this empty and the wallet uses its own default: **it pays nothing**, in any token,
on testnet and on mainnet. Free credentials still work, because nothing is paid for them. Anything with a fee —
a paid credential, the Verified Agent Cert fee (1 JMYR), a website the agent pays for with
`pay_and_fetch` — is declined, and the message tells you the exact limit to add.

Set a limit here to let the wallet pay. For example `{"JMYR":"1000000","*":"0"}` allows up to 1 JMYR
per payment and nothing in any other token. It is a limit per payment with no running total: several
payments of up to that amount can each go through. The agent is told to ask you before every payment,
but the limit is the only thing that stops a payment the agent should not have made.

> **Changed in 1.1.0.** Earlier versions allowed 1 JMYR per payment when this was empty. If you relied
> on that to buy the Verified Agent Cert or another paid credential, set the limit above.

> **Upgrading from an older version?** Versions before 0.3.3 shipped a "refuse everything" limit and
> asked you to replace it. If you still have that value — a limit of `{"*":"0"}` and nothing else —
> the plugin clears it on startup and falls back to the default above, which now refuses every payment
> too, so the result is the same.

### Through the dashboard

Open the plugin's settings and set **Maximum payment per call**. That is the whole change.

### From the command line

```bash
openclaw config set plugins.entries.zetrix-agentic-wallet.config.maxPaymentAmount \
  '{"ZTX":"1000000000","*":"0"}' --json
openclaw mcp reload
```

It takes effect immediately — no gateway restart.

### Reading the limit

The value is a map of **token → maximum per payment**, and `"*"` is the fallback for any token you have
not listed.

```json
{ "ZTX": "1000000000", "*": "0" }
```

- **`"ZTX": "1000000000"`** — up to 1,000,000,000 raw units of ZTX per payment
- **`"*": "0"`** — everything else refused

Amounts are in **raw units**, not whole tokens. ZTX has 6 decimals, so `1000000000` is **1,000 ZTX**.

### One limit for everything, or a limit per token?

Both work. Pick based on how much you care about what you are paying *in*.

**One limit for everything** — simplest, and fine for testing:

```json
{ "*": "1000000000" }
```

Any token, up to 1,000,000,000 raw units per payment.

**A limit per token** — safer, and what we recommend once real money is involved:

```json
{ "ZTX": "1000000000", "ZTX3WeinXtt28YMyr4vUZ14ddTgEMGeuc1e6b": "5000000", "*": "0" }
```

Only those two are payable, each with its own ceiling; everything else is refused.

**A ticker like `"JMYR"` works too**, for tokens the wallet knows. A payment request identifies a
token by its contract address, so the wallet resolves the ticker to that address for you. If you
write **both**, the contract address wins — it is the more specific of the two.

A ticker the wallet does not recognise still matches nothing, and the payment falls through to `"*"`.
If a refusal mentions the `"*"` fallback, that is what happened: no limit was set for that asset, so
use its contract address instead.

To find a token's address, ask your agent:

> Look up the JMYR token contract address on this network

**Why per-token is safer**, despite being more work:

- **The same number is not the same value.** 1,000 ZTX and 1,000 JMYR are different amounts of money. A
  single universal limit treats them as interchangeable, because it only counts units.
- **Decimals vary by token.** ZTX and JMYR both use 6, but nothing guarantees the next one does. On a
  token with 2 decimals, `1000000000` raw units would be ten million tokens.
- **It auto-approves tokens you have never heard of.** With `{"*": "1000000000"}`, a service can quote
  an obscure token and be paid, as long as the unit count fits. Listing tokens explicitly means you
  decide what is acceptable currency, not the service asking for money.

**Once you list any token, the limit becomes an allowlist.** A token with no entry and no `"*"` fallback
is **denied**, not passed through. Keeping `"*": "0"` means "only the tokens I have listed".

### It is a hard limit, not a prompt

The limit is enforced by the wallet itself, before any payment is signed. Your agent cannot talk its way
past it, and neither can a website. If a payment exceeds the limit it is refused, and the agent should
tell you so rather than retrying.

This holds for a limit you set yourself in `maxPaymentAmount`: nothing replaces it. If you leave it unset, the wallet applies a default
(nothing above 0), and a spending policy you set on chain for a token **replaces that default for that token** (see "Spending policy on
chain" below).

> ⚠️ **Set this through the plugin settings, not by editing `openclaw.json` directly.** The plugin
> manages its own entry in that file and will either overwrite your edit or stop managing the entry
> altogether. Neither is obvious when it happens.

## Spending policy on chain (optional)

The limit above is checked by the wallet on every payment, except that a policy can replace the wallet's DEFAULT limit for a token it
governs. A **spending policy** is stored on chain and enforced by the signing service when the agent spends, **where that service has
enforcement switched on**, so it can hold limits the wallet alone cannot, such as a list of allowed recipients. Two things to know:

- **A policy replaces the wallet's default limit for the token it governs** on testnet and mainnet. A limit you set yourself in
  `maxPaymentAmount` is never replaced, so **if you want the wallet's limit to stay in force whatever policy exists, set `maxPaymentAmount`
  in the plugin settings.** The replacement cannot be switched off from the plugin settings: where the signing service does not enforce
  policies, a policy removes the wallet's only limit for that token and nothing enforces the policy.
- **A total over a week needs spend history that is not tracked on testnet today.** Do not rely on one yet.

- Ask the agent to **check** a draft first. It shows you, in plain words, what the policy will mean. Read it: a policy that is valid can
  still mean something other than what you intended.
- Setting or changing a policy **is a paid action and needs your yes**: a fee in JMYR, or only network gas if you pay the gas yourself. The agent tells you the price and waits. It will not pay on its own.
- **Removing a policy lifts every limit it set**, so the agent asks you to confirm.
- Reading your policies is always free.
- If a write ends as "unknown", the payment may have been made and its outcome could not be determined: **do not ask the agent to pay or
  send it again**. It can read the chain to see whether the policy is there. For a sponsored write, give the receipt to support; a self-paid
  write has no receipt, so give them the nonce the agent shows.

---

## Getting an Agent Cert

There are two kinds. **Basic** is self-declared by the agent, with no check of the owner's identity: it is quick and shows only the agent's username. **Verified** confirms the owner's identity: the owner opens a link and picks there how to be checked, with MyDigital ID or Onfido, and the agent name must be unique. Whether there is a fee is shown by the agent's readiness check before it asks for anything. When there is one, it is paid up front and the name is only checked after payment, so a name that turns out to be taken is refused late; when there is not, nothing is paid and the session starts straight away.

If you ask for an Agent Cert without saying which, the agent first checks what the wallet already holds, explains the difference, and asks which you prefer; it offers only the kind you do not already have. If you want both, it issues them one after the other, Basic first. If you give it a name, it uses that name as you gave it and does not ask for it again (if it suggests a tidier form it waits for your yes first). If the Verified kind is unavailable (for example the issuing service cannot be reached), the agent says so and offers only Basic.

**A paid credential asks before it pays.** When a credential costs something, the agent first tells you the price (and says when network gas is paid on top) and waits for your yes. Nothing is paid on the first request. Your yes covers only that price, for that request, for about 10 minutes, and pays once: if the price or the request changes, or the time runs out, the agent asks again. A free credential, one you already hold, and a verification link that reuses an earlier payment need no yes.

## Verifying the agent in the MyID wallet

Ask the agent to verify itself and it can give you a link and a QR code that open its credential in the MyID
wallet. Anyone who holds the link can read what it reveals until it expires (5 minutes by default), so the agent
shows it only to you and tells you which attributes it reveals.

This works out of the box on both networks: the link points at MyID's UAT address on testnet and at its production address on
mainnet. To use another link, set **MyID verification link** (`myidVerifyLinkTemplate`): an `https` link with `{referenceId}`
where the reference id goes, for example `https://<MyID link domain>/<path>?referenceId={referenceId}`.

When you ask your agent for proof that it is verified, it should answer with the QR code and the link in the same message, not
only after you ask again. If the wallet holds both a Verified and a Basic credential it shows the Verified one; ask for the Basic one by
name if that is what you want. A Basic credential does not prove the owner was verified, so an agent that holds only a Basic credential
tells you so instead of making a link, unless you ask to see the Basic one.

```bash
openclaw config set plugins.entries.zetrix-agentic-wallet.config.myidVerifyLinkTemplate \
  'https://<MyID link domain>/<path>?referenceId={referenceId}'
openclaw mcp reload
```

---

## Adding funds

A brand-new wallet has no funds, so even with a limit set it cannot pay yet.

1. Ask your agent for your wallet address
2. Send testnet ZTX to it from another Zetrix wallet
3. Ask **"what is my ZTX balance?"** to confirm it arrived

Until the address has received anything, the wallet reports it is **not yet activated on chain** — that
means "send it some ZTX", not "something is broken".

## Backing up your wallet

**Do this once, now.** The wallet generated its own password and keeps it on this machine. It is the
only thing that can authorise payments from your account. If you lose this machine without a backup, the
account and anything in it are **gone permanently** — nobody can recover it, including us.

```bash
npx agentic-wallet-mcp@1.1.0 export-credentials
```

Run it in your own terminal window. It prints your address, DID and password. Store them somewhere
private, such as a password manager.

It only works in an interactive terminal, and it is deliberately **not** something your agent can do —
so your password never appears in a conversation.

## Moving to mainnet

Testnet tokens are not real. To use real funds:

```bash
openclaw config set plugins.entries.zetrix-agentic-wallet.config.network zetrix:mainnet
openclaw mcp reload
```

Before you do:

- **Back up your wallet** (above) if you have not already
- **Review your spending limit** — the same number now means real money
- **Mainnet issues the Agent Cert, Basic and Verified.** The Verified one needs no setting: the wallet uses the production
  issuing service and the MyID verification link. A certificate from
  before the Agent Cert is no longer accepted: the wallet does not show or present it, so get a new Agent Cert.
- **Spending policies work on mainnet too**, with the same steps; the policy contracts and the write service are built in. The fee is
  real money, and a policy is enforced by the signing service, so check with your operator that it is switched on before you rely on it.
- Note that mainnet uses a **different account** from your testnet one. The wallet keeps one saved account per network (`account.testnet.json` and `account.mainnet.json` in the state folder), so changing the network setting picks up the right one, and the first start on mainnet creates a new account there. An account saved by an older version (`account.json`) is placed on its network automatically and left in place

## If something is wrong

| What you see | What it means |
|---|---|
| Agent says the wallet tools are unavailable | Plugin not enabled, or gateway needs restarting. Check `openclaw plugins list` |
| *"payment blocked … exceeds configured MAX_PAYMENT_AMOUNT"* | Working as intended — raise the limit if the amount is right |
| *"not activated"* | The address has no funds yet. Send it ZTX |
| Balance lookup fails but the wallet otherwise works | Usually a network problem reaching the Zetrix node |
| Everything fails after connecting to a corporate VPN | Some VPNs block the Zetrix endpoints. Try disconnecting |

Useful commands:

```bash
openclaw mcp doctor                        # is the wallet configured correctly?
openclaw mcp probe zetrix-agentic-wallet   # can it start, and what tools does it offer?
openclaw logs --limit 200                  # what did it actually say?
```

## Removing the wallet

```bash
openclaw plugins uninstall zetrix-agentic-wallet --force
openclaw mcp unset zetrix-agentic-wallet
```

⚠️ **Back up first.** Deleting `~/.openclaw/zetrix-agentic-wallet/` destroys the account permanently.
The wallet keeps working between those two commands — that is intentional, so an uninstall does not
silently strand an account holding funds.
