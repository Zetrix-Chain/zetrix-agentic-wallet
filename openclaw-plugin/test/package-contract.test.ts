/**
 * The CI gate. These tests exist to stop a published plugin from disagreeing with itself — a skill
 * naming a tool the server does not expose, a manifest pointing at a file that isn't shipped, or
 * install instructions leaking into a skill that loads after installation is already complete.
 *
 * The wallet's tool list is read from the wallet's own source, so adding or renaming a tool there
 * fails these tests until the skill and manifest are updated with it.
 */

import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const pluginRoot = join(import.meta.dirname, '..')
const walletRoot = join(pluginRoot, '..')

const manifest = JSON.parse(readFileSync(join(pluginRoot, 'openclaw.plugin.json'), 'utf8'))
const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'))
// Normalised: the repo checks out CRLF on Windows, and none of these assertions are about newlines.
const skill = readFileSync(join(pluginRoot, 'skills', 'zetrix-agentic-wallet', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n')

/** The eleven tool names the wallet actually exposes, read from its tool descriptors. */
const walletToolNames = (() => {
  const src = readFileSync(join(walletRoot, 'src', 'index.ts'), 'utf8')
  return [...src.matchAll(/^\s{6}name: '([a-z_]+)',$/gm)].map((m) => m[1])
})()

/** The `nextStep` values results carry, read from their type: the skill names them, and they are not tools. */
const nextStepNames = (() => {
  const src = readFileSync(join(walletRoot, 'src', 'orchestrator', 'next-step.ts'), 'utf8')
  return [...src.matchAll(/^\s*\| '([a-z_]+)'/gm)].map((m) => m[1])
})()

describe('the wallet tool list is readable', () => {
  it('finds exactly the twenty-nine tools', () => {
    expect(walletToolNames.sort()).toEqual([
      'check_agent_cert_verification',
      'check_policy_decision',
      'check_policy_write',
      'clear_stuck_payment_receipt',
      'create_holder_account',
      'create_verification_qr',
      'credential_preflight',
      'get_agent_profile',
      'get_my_policy',
      'get_policy_template_schema',
      'get_registry_entry',
      'get_service_policy',
      'get_template_schema',
      'pay_and_fetch',
      'policy_preflight',
      'prepare_service_call',
      'prove_identity',
      'query_contract',
      'remove_policy',
      'request_agent_cert_verification',
      'revoke_credential',
      'search_registry',
      'set_agent_profile',
      'set_service_policy',
      'subscribe_and_issue',
      'transfer_token',
      'update_policy',
      'wallet_status',
      'write_policy',
    ])
  })

  it('USER_GUIDE.md\'s "openclaw mcp probe" tool count matches the real tool count', () => {
    // Caught drifting once already: the guide said "7 tools" from before the two Agent Cert tools
    // existed, and nothing enforced it — a subscriber following the install steps would see 9 and
    // wonder if something was wrong. The count itself is intentionally hardcoded in the guide (it's
    // prose a human reads, not a template), so this test is what keeps it honest.
    const guide = readFileSync(join(pluginRoot, 'USER_GUIDE.md'), 'utf8').replace(/\r\n/g, '\n')
    const match = guide.match(/openclaw mcp probe zetrix-agentic-wallet\s+# (\d+) tools/)
    expect(match).not.toBeNull()
    expect(Number(match?.[1])).toBe(walletToolNames.length)
  })
})

describe('manifest', () => {
  it('declares myidVerifyLinkTemplate as an https link that holds the placeholder outside the host', () => {
    const prop = manifest.configSchema.properties.myidVerifyLinkTemplate
    expect(prop?.type).toBe('string')
    const pattern = new RegExp(prop.pattern)
    expect(pattern.test('https://link.myid.test/v?referenceId={referenceId}')).toBe(true)
    expect(pattern.test('https://link.myid.test/v/{referenceId}')).toBe(true)
    for (const bad of [
      'http://link.myid.test/v?referenceId={referenceId}',
      'myid://v?referenceId={referenceId}',
      'https://{referenceId}.link.myid.test/v',
      'https://{referenceId}.link.myid.test/v?referenceId={referenceId}',
      'https://\\{referenceId}.evil.com/p',
      'https://link.myid.test\\v?referenceId={referenceId}',
      'https://link\t{referenceId}.evil.com/p',
      'HTTPS://link.myid.test/v?referenceId={referenceId}',
      // these two were accepted by the pattern before the backslash was excluded from it
      'https://link\\.myid.test/v?referenceId={referenceId}',
      'https://link.myid.test/v\\w?referenceId={referenceId}',
      'https://user@link.myid.test/v?referenceId={referenceId}',
      'https://link.myid.test/v',
    ]) {
      expect(pattern.test(bad), bad).toBe(false)
    }
  })

  it('declares the required id and configSchema', () => {
    expect(manifest.id).toBe('zetrix-agentic-wallet')
    expect(manifest.configSchema?.type).toBe('object')
  })

  it('uses the same id as the MCP server name, so tool names are predictable', () => {
    // Tool names reach the agent as mcp__<server>__<tool>. Keeping the plugin id and the server name
    // identical is what makes the prefix knowable.
    const { SERVER_NAME } = require('../src/mcp-registration.ts') as never
    expect(manifest.id).toBe('zetrix-agentic-wallet')
    expect(SERVER_NAME ?? 'zetrix-agentic-wallet').toBe(manifest.id)
  })

  it('declares the bundled skill directory, and it exists', () => {
    expect(manifest.skills).toEqual(['./skills/zetrix-agentic-wallet'])
    expect(existsSync(join(pluginRoot, 'skills', 'zetrix-agentic-wallet', 'SKILL.md'))).toBe(true)
  })

  it('sets activation.onStartup deliberately', () => {
    expect(typeof manifest.activation?.onStartup).toBe('boolean')
  })

  it('defaults to testnet', () => {
    expect(manifest.configSchema.properties.network.default).toBe('zetrix:testnet')
  })

  // OpenClaw materialises configSchema defaults into plugin config with no operator action
  // (SPIKE-0.4-FINDINGS.md §2.1, observed live). So any default declared here SHADOWS the wallet's
  // own — which is network-aware and the only place that can be. Declaring none is what lets the
  // wallet decide, and is why this is asserted rather than merely left out.
  it('declares NO payment-cap default, so the wallet decides it per network', () => {
    expect(manifest.configSchema.properties.maxPaymentAmount.default).toBeUndefined()
  })

  // The cap's actual behaviour is asserted behaviourally in the wallet's own config.test.ts, by
  // calling loadConfig — this project cannot import the wallet's ESM modules, and regexing
  // config.ts (as this test used to) would pass on a rewrite that kept the shape and changed the
  // behaviour, which is the one failure a safety guard must not have.
  //
  // What belongs HERE is the manifest's promise to the subscriber matching what the wallet does.
  // The hint previously said mainnet refuses every payment; the credential allowance now reaches
  // mainnet, so that sentence would be a lie a subscriber acts on when deciding whether to set a
  // limit of their own.
  it('does not promise the subscriber that mainnet refuses every payment', () => {
    const hint = manifest.configUiHints.maxPaymentAmount.help as string
    expect(hint).not.toMatch(/refuses every payment on mainnet/i)
    // It must still say a limit applies per payment rather than as a running total, since that is
    // the property people misread as a budget.
    expect(hint).toMatch(/per payment/i)
  })

  it('declares no secret in configSchema — the wallet generates its own password', () => {
    const keys = Object.keys(manifest.configSchema.properties)
    expect(keys.some((k) => /password|secret|key$/i.test(k))).toBe(false)
  })

  it('uses configUiHints, not uiHints', () => {
    // `uiHints` is not a field in OpenClaw 2026.7.1-2's PluginManifest — the ClawHub Plugin Inspector
    // flags it as an unsupported top-level field, which means it would be silently ignored and the
    // subscriber would see no help text on the config form. The real field is `configUiHints`.
    expect(manifest.configUiHints).toBeDefined()
    expect(manifest.uiHints).toBeUndefined()
  })

  it('declares only fields OpenClaw 2026.7.1-2 actually supports', () => {
    // Taken from the PluginManifest type the Plugin Inspector extracted from the target OpenClaw
    // release. Running `clawhub package validate` is the authoritative check; this is the cheap guard
    // that runs on every `npm test`.
    const supported = new Set([
      'activation',
      'configSchema',
      'configUiHints',
      'contracts',
      'description',
      'icon',
      'id',
      'name',
      'skills',
      'toolMetadata',
      'version',
    ])
    const unsupported = Object.keys(manifest).filter((k) => !supported.has(k))
    expect(unsupported).toEqual([])
  })

  it('does NOT declare mcpServers', () => {
    // `mcpServers` is not a field in OpenClaw 2026.7.1-2's PluginManifest at all — confirmed by the
    // ClawHub Plugin Inspector, which lists every supported field and does not include it. That is why
    // a declared server was never spawned and no diagnostic appeared: the field was simply dropped.
    // Declaring it
    // alongside self-registration would risk a duplicate entry if it is ever fixed upstream.
    // Removing this assertion is the deliberate signal that the manifest route has been re-tested.
    expect(manifest.mcpServers).toBeUndefined()
  })
})

describe('package metadata', () => {
  it('declares both the source and the built entry point', () => {
    // `extensions` is the source entry; `runtimeExtensions` is the built JS and is preferred when
    // loading an npm package. Shipping only `extensions` risks the wrong file being loaded.
    expect(pkg.openclaw.extensions).toEqual(['./src/index.ts'])
    expect(pkg.openclaw.runtimeExtensions).toEqual(['./dist/index.js'])
  })

  it('uses an unscoped name matching the manifest id', () => {
    // Two reasons this is pinned rather than left to taste.
    //
    // Unscoped: the org publishes unscoped names (agentic-wallet-mcp, x402-zetrix-client). An earlier
    // draft used `@zetrix/...`, a scope the org does not own, which would have failed to publish.
    //
    // Matching the manifest id: the installer warns when they differ and falls back to the manifest
    // id as the config key — and that key becomes the MCP server name, which becomes the agent-visible
    // tool prefix (`mcp__zetrix-agentic-wallet__wallet_status`). Keeping them identical means the tool
    // contract cannot drift from the package name.
    expect(pkg.name).toBe('zetrix-agentic-wallet')
    expect(pkg.name).toBe(manifest.id)
    expect(pkg.name.startsWith('@')).toBe(false)
  })

  it('declares OpenClaw compatibility metadata', () => {
    expect(pkg.openclaw.compat?.pluginApi).toBeTruthy()
    expect(pkg.openclaw.build?.openclawVersion).toBeTruthy()
  })

  it('ships the manifest, the skill and dist', () => {
    for (const f of ['dist', 'skills', 'openclaw.plugin.json']) expect(pkg.files).toContain(f)
  })

  it('README links are absolute, because it is rendered outside the repo', () => {
    // ClawHub renders this README on the package page, where a relative link like `](USER_GUIDE.md)`
    // resolves to nothing — the reader gets a dead link to the one document that explains the spending
    // limit and the backup step. Anchors are fine (same rendered page); anything else must be a URL.
    const readme = readFileSync(join(pluginRoot, 'README.md'), 'utf8').replace(/\r\n/g, '\n')
    const relative = [...readme.matchAll(/\]\(([^)]+)\)/g)]
      .map((m) => m[1])
      .filter((href) => !href.startsWith('http') && !href.startsWith('#'))
    expect(relative).toEqual([])
  })

  it('ships the user guide, and it covers the things a subscriber cannot discover alone', () => {
    // The guide is the only place a subscriber learns three non-obvious facts: payments are refused
    // until they set a limit, the wallet generated a password only they can back up, and the limit must
    // be set through plugin config rather than by editing mcp.servers. Dropping it from `files` would
    // publish a plugin that silently refuses to pay with no explanation anywhere.
    expect(pkg.files).toContain('USER_GUIDE.md')
    const guide = readFileSync(join(pluginRoot, 'USER_GUIDE.md'), 'utf8').replace(/\r\n/g, '\n')
    expect(guide).toMatch(/export-credentials/)
    expect(guide).toMatch(/maxPaymentAmount/)
    expect(guide).toMatch(/not by editing `openclaw\.json` directly/i)
  })

  it('points public metadata at the GitHub mirror, never the internal host', () => {
    expect(pkg.homepage).toMatch(/^https:\/\/github\.com\//)
    expect(pkg.repository.url).toMatch(/^https:\/\/github\.com\//)
    // The internal GitLab host specifically — the company name in `author` is legitimate and
    // matches the wallet package. This metadata is visible on the public npm page.
    expect(JSON.stringify(pkg)).not.toMatch(/git\.myeg|myeg\.com\.my/i)
  })
})

describe('the build script', () => {
  const buildScript = readFileSync(join(pluginRoot, 'scripts', 'build.mjs'), 'utf8')

  it('vendors the wallet as CJS, never ESM', () => {
    // Load-bearing, and verified the hard way. The SDK and its transitive dependencies use dynamic
    // `require`, which esbuild cannot express in ESM output — an ESM bundle dies at first use with
    // "Dynamic require of \"buffer\" is not supported". CJS keeps `require` native and both
    // account.getInfo and the protobufjs-heavy contract.call work. If this assertion ever fails,
    // the vendored wallet is broken at call time even though it loads.
    const walletBuild = buildScript.slice(buildScript.indexOf('// 2. Vendor the wallet'))
    expect(walletBuild).toMatch(/format:\s*'cjs'/)
    expect(walletBuild).not.toMatch(/format:\s*'esm'/)
  })

  it('records a content hash in VERSION, not just name@version', () => {
    // Found by testing an actual rebuild. The plugin only re-copies its runtime when VERSION's
    // contents differ, and `name@version` is identical between two builds of the same wallet version.
    // A plugin carrying a rebuilt wallet therefore installed cleanly and kept the OLD bundle:
    // the fix was in the tarball and never reached the runtime the MCP entry points at. Hashing the
    // bundle is what makes a rebuild visible.
    expect(buildScript).toMatch(/createHash\('sha256'\)/)
    expect(buildScript).toMatch(/sha256:\$\{digest\}/)
  })

  it('vendors a single file, because a many-file tarball cannot be installed', () => {
    // An npm-installed tree of ~8,250 files produced a tarball OpenClaw refused:
    // "failed to extract archive: Error: extract tar timed out after 120000ms".
    // Asserted on executable code rather than text, since the docblock legitimately discusses npm.
    const code = buildScript.replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    expect(code).not.toMatch(/child_process|execFileSync/)
    expect(code).toMatch(/server-bundle\.cjs/)
  })
})

describe('SKILL.md', () => {
  it('names only tools the wallet actually exposes', () => {
    const mentioned = [...skill.matchAll(/`([a-z_]{4,})`/g)].map((m) => m[1])
    const toolish = mentioned.filter((n) => n.includes('_') && !n.startsWith('mcp__'))
    const unknown = toolish.filter(
      // Result/error codes, commands and credential identifiers the skill legitimately names, which are not tools.
      (n) =>
        !walletToolNames.includes(n) &&
        !nextStepNames.includes(n) &&
        !['not_activated', 'resource_payment', 'export_credentials', 'query_failed', 'unknown_token', 'needs_choice', 'write_failed', 'verified_agent_cert'].includes(n),
    )
    expect(unknown).toEqual([])
  })

  it('mentions every paid tool, so none can be used without the spend rules', () => {
    for (const t of ['pay_and_fetch', 'subscribe_and_issue', 'request_agent_cert_verification']) expect(skill).toContain(t)
  })

  // R2-L11: the assertion above only catches a skill naming a tool that does NOT exist. The drift
  // that actually happened was the mirror image — clear_stuck_payment_receipt shipped and the skill
  // never mentioned it, so the agent had no idea the tool existed and the suite stayed green.
  it('names every tool the wallet exposes, so a new one cannot ship unmentioned', () => {
    const missing = walletToolNames.filter((t) => !skill.includes(t))
    expect(missing).toEqual([])
  })

  // The destructive tool is the one where a skill that merely names it is not enough.
  it('tells the agent how to use the destructive tool safely', () => {
    const section = skill.slice(skill.indexOf('clear_stuck_payment_receipt'))
    expect(section).toMatch(/confirmReceiptId/)
    expect(section).toMatch(/confirmDiscardLiveSession/)
    expect(section).toMatch(/not a retry|never a retry|is not a retry/i)
  })

  // Observed live: a balance lookup returned an error, and rather than surfacing it the agent
  // computed a figure from the conversation's own spend history and presented it with the same
  // confidence as a verified read. A wrong balance stated confidently is worse than no balance.
  it('forbids reconstructing a balance from conversation history when a lookup fails', () => {
    expect(skill).toMatch(/query_failed|unknown_token/)
    expect(skill).toMatch(/never (invent|infer|compute|reconstruct|estimate)[^.]*balance|balance[^.]*never (invent|infer|compute|reconstruct|estimate)/i)
  })

  // The captured session asked for optional metadata and a required agent name across two turns
  // before any mention of price — cost surfaced only when the issuance attempt failed. Disclosure
  // "before spending" was not enough; it has to be before COLLECTING.
  // The runtime contract already banned editing OpenClaw config — and the captured session did it
  // anyway, then restarted the gateway and dropped the MCP connection for ~10 minutes. A single rule
  // at the top of the file was not enough; the prohibition has to be restated at the one moment it
  // is tempting, which is a payment refused for exceeding the cap.
  it('repeats the no-config-edit rule where a cap refusal is handled, not only in the runtime contract', () => {
    const capSection = skill.slice(skill.indexOf('payment cap'))
    expect(capSection).toMatch(/do not (run|edit|restart)|never (run|edit|restart)/i)
    expect(capSection).toMatch(/restart/i)
  })

  it('requires preflight before collecting any application detail', () => {
    expect(skill).toContain('credential_preflight')
    expect(skill).toMatch(/before (you )?(collect|ask)/i)
  })

  it('tells the agent to relay what preflight could not check, so a clean result is not a guarantee', () => {
    expect(skill).toMatch(/notChecked/)
  })

  it('tells the agent to quote the human-readable amount, not the raw base units', () => {
    // Must reference the `display` FIELD, not the word "display" — which already appears in the
    // unrelated "never display a private key" rule.
    expect(skill).toMatch(/`display`/)
  })

  it('contains no install or host-configuration instructions', () => {
    // Installation is complete by the time the skill loads; telling the agent to install anything is
    // both useless and a host-execution risk. Prohibitions are exempt — the skill SHOULD say "do not
    // run openclaw mcp set", so lines that forbid are stripped before scanning. Anything left is an
    // instruction rather than a rule.
    const instructions = skill
      .split('\n')
      .filter((line) => !/\b(do not|don't|never|cannot)\b/i.test(line))
      .join('\n')
    expect(instructions).not.toMatch(/openclaw mcp set|npm install|openclaw plugins install/)
    // The one permitted `npx` is the credential-backup command the user runs themselves.
    expect(instructions).not.toMatch(/\bnpx\b(?!\s+agentic-wallet-mcp@\d+\.\d+\.\d+ export-credentials)/)
  })

  it('forbids handling secrets rather than merely omitting the topic', () => {
    expect(skill).toMatch(/never request, display, log or pass an HSM password/i)
  })

  it('tells the agent the cap is the boundary and not to retry around it', () => {
    expect(skill).toMatch(/do not retry/i)
    expect(skill).toMatch(/cap/i)
  })

  it('carries the frontmatter OpenClaw needs', () => {
    expect(skill.startsWith('---\n')).toBe(true)
    expect(skill).toMatch(/^name: zetrix-agentic-wallet$/m)
    expect(skill).toMatch(/^description: >/m)
  })
})

// ClawHub's scan of 0.8.0 (suspicious): what it objected to in the plugin's own text, kept from coming back.
describe('what the ClawHub scan objected to stays fixed', () => {
  const guide = readFileSync(join(pluginRoot, 'USER_GUIDE.md'), 'utf8').replace(/\r\n/g, '\n')
  const readme = readFileSync(join(pluginRoot, 'README.md'), 'utf8').replace(/\r\n/g, '\n')
  const walletVersion = JSON.parse(readFileSync(join(walletRoot, 'package.json'), 'utf8')).version as string

  it('the skill never tells the agent to withhold or hide what it knows from the user', () => {
    // The scanner read "never tell the user ..." as an instruction to withhold. The rule is about not asserting what is
    // not known, so it is written as what to say instead.
    expect(skill).not.toMatch(/never tell (the user|them)/i)
    expect(skill).not.toMatch(/do not tell the user/i)
    expect(skill).not.toMatch(/do not ask the user/i)
    expect(skill).not.toMatch(/no confirmation needed/i)
  })

  it('every backup command runs the wallet version this plugin bundles, never an unpinned npx', () => {
    for (const [name, text] of [['SKILL.md', skill], ['USER_GUIDE.md', guide], ['README.md', readme]] as const) {
      const uses = [...text.matchAll(/npx agentic-wallet-mcp(@\S+)?/g)]
      expect(uses.length, name).toBeGreaterThan(0)
      for (const u of uses) expect(u[1], `${name}: ${u[0]}`).toBe(`@${walletVersion}`)
    }
  })

  it('the guide does not say the wallet pays for credentials only', () => {
    expect(guide).not.toMatch(/credential\s+issuance only/i)
    expect(guide).toMatch(/pay_and_fetch/)
    expect(guide).toMatch(/testnet and on mainnet/)
    expect(guide).toMatch(/no running total/i)
  })

  it('the skill states the default limit, that it covers pay_and_fetch, and that a bare {"*":"0"} is ignored', () => {
    expect(skill).toMatch(/## The spending limit/)
    expect(skill).toMatch(/default limit is \*\*nothing above 0, in any token\*\*/)
    expect(skill).not.toMatch(/default limit is \*\*1 JMYR/)
    expect(skill).toMatch(/pay_and_fetch/)
    expect(skill).toMatch(/bare `\{"\*":"0"\}` is treated as a leftover/)
  })

  it('the skill tells the agent to answer a proof-of-verification request with the QR and the link, and to choose the kind', () => {
    expect(skill).toMatch(/## When asked for proof that the agent is verified/)
    expect(skill).toMatch(/call `create_verification_qr` straight away/)
    expect(skill).toMatch(/the QR code as its own picture/)
    expect(skill).toMatch(/credential: "basic"/)
    expect(skill).toMatch(/only a Basic Agent Cert[\s\S]*does not prove the owner was verified/)
  })

  it('the manifest and the package declare token transfers and spending-policy changes', () => {
    for (const d of [manifest.description as string, pkg.description as string]) {
      expect(d, d).toMatch(/transfer|sends tokens/i)
      expect(d, d).toMatch(/spending[- ]polic/i)
      expect(d, d).toMatch(/confirm/i)
    }
    expect(readme).toMatch(/send tokens to a destination the user names/)
    expect(readme).toMatch(/removing one lifts every limit/)
  })
})
