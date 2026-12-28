/**
 * The published tool reference cannot drift from the code: docs/TOOLS.md is regenerated from `buildToolList` and compared, the
 * README's tool table must list exactly the registered tools, and nothing internal may leak into a document that is published.
 * When this fails because a tool or a description changed, run `npm run docs:tools` and commit docs/TOOLS.md.
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildToolList } from '../index'
import { escapeMarkup, inputCellFields, inputCellKeys, readmeToolNames, readmeToolRows, renderToolReference, summarise, tableCells } from '../tool-reference'

const root = join(__dirname, '..', '..')
const lf = (s: string) => s.replace(/\r\n/g, '\n')
const tools = () => buildToolList() as unknown as Parameters<typeof renderToolReference>[0]

/**
 * What must not appear in a document that is published: a ticket id, an MR number in any of its common spellings (`MR !12`, `MR!12`,
 * `MR #12`, "merge request 12", a bare `!12`, in a code span or not), the internal GitLab and Jira hosts, a local path (Windows with
 * either slash, or /Users and /home, in a code span or not, in any case), and the team's usernames as whole words (so "grammar" is not
 * a hit). A default service URL the product ships (such as the SSIVC UAT one in the README's environment table) is public on purpose
 * and is not an internal-host leak.
 */
const INTERNAL: Record<string, RegExp> = {
  'a ticket id': /\bBT-\d+/i,
  'an MR number': /\bMR\s*[!#]?\s*\d+|(?<![\w!=])!\d+\b|\bmerge request\s*[#!]?\s*\d+/i,
  'an internal host': /git\.corp\.example|jira\.corp\.example/i,
  'a Windows path': /\b[A-Za-z]:[\\/]+Users[\\/]/i,
  'a Unix home path': /(?:^|[\s"'`(=[])\/(?:Users|home)\//i,
  'a team username': /\b(?:jdoe|jsmith|bwayne)\b/i,
}
const leaksIn = (text: string): string[] =>
  Object.entries(INTERNAL).filter(([, re]) => re.test(text)).map(([what]) => what)

describe('the internal-identifier check itself', () => {
  it.each([
    ['BT-3231 is open', 'a ticket id'],
    ['see MR !178', 'an MR number'],
    ['see MR!178', 'an MR number'],
    ['see MR 178', 'an MR number'],
    ['in merge request 178', 'an MR number'],
    ['fixed in !178 and later', 'an MR number'],
    ['https://git.corp.example/x', 'an internal host'],
    ['https://jira.corp.example/browse/X-1', 'an internal host'],
    ['C:\\Users\\someone\\file', 'a Windows path'],
    ['C:/Users/someone/file', 'a Windows path'],
    ['see /Users/someone/file', 'a Unix home path'],
    ['at /home/someone/file', 'a Unix home path'],
    ['asked jdoe', 'a team username'],
    // the forms the first version missed
    ['bt-3231 is open', 'a ticket id'],
    ['see `!12` for it', 'an MR number'],
    ['fixed by !12.', 'an MR number'],
    ['see MR #12', 'an MR number'],
    ['merge request #12', 'an MR number'],
    ['the file `/Users/someone/x`', 'a Unix home path'],
    ['the file `/home/someone/x`', 'a Unix home path'],
    ['the file `C:\\users\\someone\\x`', 'a Windows path'],
    ['at c:/USERS/someone/x', 'a Windows path'],
    ['ask Bwayne about it', 'a team username'],
    ['written by JSMITH', 'a team username'],
    ['bwayne.wayne reviewed it', 'a team username'],
  ])('finds %j', (text, what) => {
    expect(leaksIn(text)).toContain(what)
  })

  it('leaves ordinary prose alone', () => {
    for (const text of [
      'a !== b and !x, then 5 != 6 or !!1',
      'correct grammar, a hammer and a programmer',
      'visit https://example.com/users/me or the /var/lib/wallet folder',
      'the BTC-20 token and a bt prefix',
      'two merge requests are not a number, nor is MR-style',
      'run `rm -rf ~/.agentic-wallet-mcp` or set HOME to /var/lib/wallet',
      'the MR-style label and a merge of two requests',
      'ssivc-api-uat.myegdev2.com is the shipped UAT default',
    ]) {
      expect(leaksIn(text), text).toEqual([])
    }
  })
})

describe('docs/TOOLS.md', () => {
  it('is exactly what the registered tools generate (run `npm run docs:tools` after changing a tool)', () => {
    const committed = lf(readFileSync(join(root, 'docs', 'TOOLS.md'), 'utf8'))
    expect(committed).toBe(renderToolReference(tools()))
  })

  it('lists every registered tool once, with its section', () => {
    const names = buildToolList().map((t) => t.name)
    const doc = lf(readFileSync(join(root, 'docs', 'TOOLS.md'), 'utf8'))
    expect(new Set(names).size).toBe(names.length)
    for (const name of names) {
      expect(doc).toContain(`\n## ${name}\n`)
      expect(doc).toContain(`](#${name.toLowerCase()})`)
    }
    expect(doc).toContain(`registers **${names.length} tools**`)
  })

  it('carries nothing internal: no ticket ids, MR numbers, internal hosts, local paths or usernames', () => {
    const doc = readFileSync(join(root, 'docs', 'TOOLS.md'), 'utf8')
    expect(leaksIn(doc)).toEqual([])
    expect(doc).not.toMatch(/myegdev/i)
  })

  it('shows the fields of a nested input on rows of their own, so a caller can see what a quote or an attribute needs', () => {
    const doc = lf(readFileSync(join(root, 'docs', 'TOOLS.md'), 'utf8'))
    expect(doc).toContain('| `attributes[].attributeName` |')
  })
})

describe('the other public docs', () => {
  // These files are published, and are clean today: they must stay so. Not listed, on purpose: CHANGELOG.md (ships on npm) and
  // docs/verified-agent-cert/SPEC.md still carry ticket ids from before this check, so the pre-sync grep still has to run for them.
  it.each([
    'README.md',
    'docs/USAGE_FLOW.md',
    'docs/hsm-api.md',
    'openclaw-plugin/USER_GUIDE.md',
    'openclaw-plugin/README.md',
    'openclaw-plugin/skills/zetrix-agentic-wallet/SKILL.md',
    'openclaw-plugin/package.json',
    'mcp.json',
    // Kept clean in the source repo, but not part of the published tree (internal wrappers around drafts for
    // docs.zetrix.com), so they are checked only where they exist.
    ...[
      'docs/verified-agent-cert/README.md',
      'docs/verified-agent-cert/PUBLIC_DOCS_ENTRY.md',
      'docs/verified-agent-cert/PUBLIC_DOCS_ISSUE_API.md',
      'docs/verified-agent-cert/TEMPLATE_ONCHAIN_REFERENCE.md',
      'docs/usability-improvement/PUBLIC_DOCS_UNIQUENESS_API.md',
      'docs/usability-improvement/PUBLIC_DOCS_UNIQUENESS_ENTRY.md',
    ].filter((file) => existsSync(join(root, file))),
  ])('%s carries nothing internal', (file) => {
    expect(leaksIn(readFileSync(join(root, file), 'utf8'))).toEqual([])
  })
})

describe("README's tool table", () => {
  it('lists exactly the tools the server registers, none missing, none extra, none twice', () => {
    const registered = buildToolList().map((t) => t.name).sort()
    const listed = readmeToolNames(readFileSync(join(root, 'README.md'), 'utf8'))
    expect(new Set(listed).size).toBe(listed.length)
    expect([...listed].sort()).toEqual(registered)
  })

  const rows = readmeToolRows(readFileSync(join(root, 'README.md'), 'utf8'))

  it.each(rows.map((r) => [r.name, r.cells.length]))('%s has the four columns of the header (no bare | outside a code span)', (_name, n) => {
    expect(n).toBe(4)
  })

  it.each(rows.map((r) => [r.name, r.cells[2] ?? '']))("%s lists the tool's inputs, no more and no fewer", (name, cell) => {
    const tool = buildToolList().find((t) => t.name === name)!
    const declared = Object.keys((tool.inputSchema as { properties?: object }).properties ?? {}).sort()
    expect(inputCellKeys(cell).sort()).toEqual(declared)
  })

  /**
   * Inputs the README writes without `?` although the schema leaves them optional, because one of the row's shapes needs them:
   * prove_identity's version 2 shape needs `service` and `tool`, which version 1 does not take.
   */
  const requiredByAShapeOnly: Record<string, string[]> = { prove_identity: ['service', 'tool'] }

  it.each(rows.map((r) => [r.name, r.cells[2] ?? '']))('%s marks an input optional (`?`) exactly when its schema does not require it', (name, cell) => {
    const tool = buildToolList().find((t) => t.name === name)!
    const required = new Set((tool.inputSchema as { required?: string[] }).required ?? [])
    const exempt = new Set(requiredByAShapeOnly[name] ?? [])
    const wrong = inputCellFields(cell)
      .filter((f) => f.optional === required.has(f.name) && !(exempt.has(f.name) && !f.optional))
      .map((f) => `${f.name}${f.optional ? '?' : ''} (schema: ${required.has(f.name) ? 'required' : 'optional'})`)
    expect(wrong).toEqual([])
  })
})

describe('tableCells and inputCellKeys', () => {
  it('keeps a | inside a code span or escaped in its cell, and splits on a bare one', () => {
    expect(tableCells('| `a` | x `b | c` y | d \\| e |')).toEqual(['`a`', 'x `b | c` y', 'd \\| e'])
    expect(tableCells('| `a` | (`"x"` | `"y"`) | z |')).toHaveLength(4)
  })

  it('reads only the top-level field names of each { } shape', () => {
    expect(inputCellKeys('`{ id, tools: [{ tool, enable, settings }], confirmId? }`')).toEqual(['id', 'tools', 'confirmId'])
    expect(inputCellKeys('v1 `{ a, b? }`; v2: `{ a, c }` (`confirm` is the quote)')).toEqual(['a', 'b', 'c'])
    expect(inputCellKeys('`{ a }` (`confirm` from a result; anything else returns `{ needsConfirmation, quote }`)')).toEqual(['a'])
    expect(inputCellKeys('`{}`')).toEqual([])
    expect(inputCellKeys('(none)')).toEqual([])
  })

  it('says which fields a shape marks optional, once for each shape', () => {
    expect(inputCellFields('`{ a, b?, c: [{ d? }] }`; v2: `{ a? }`')).toEqual([
      { name: 'a', optional: false },
      { name: 'b', optional: true },
      { name: 'c', optional: false },
      { name: 'a', optional: true },
    ])
  })
})

describe('renderToolReference: nested inputs and markup', () => {
  const render = (inputSchema: unknown, description = 'A tool.') =>
    renderToolReference([{ name: 'demo', description, inputSchema } as never])

  it('adds a row for each field of a nested object and of the objects in a list', () => {
    const out = render({
      type: 'object',
      required: ['quote', 'items'],
      properties: {
        quote: { type: 'object', description: 'The quote.', required: ['asset'], properties: { asset: { type: 'string', description: 'The asset.' }, amount: { type: 'string' } } },
        items: { type: 'array', items: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },
        flat: { type: 'string' },
      },
    })
    expect(out).toContain('| `quote` | object | yes | The quote. |')
    expect(out).toContain('| `quote.asset` | string | yes, within its parent | The asset. |')
    expect(out).toContain('| `quote.amount` | string | no |  |')
    expect(out).toContain('| `items[].name` | string | yes, within its parent |  |')
    expect(out).toContain('| `flat` | string | no |  |')
  })

  it('stops following a nested object after three levels', () => {
    const deep = { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'object', properties: { c: { type: 'object', properties: { d: { type: 'string' } } } } } } } } }
    const out = render(deep)
    expect(out).toContain('`a.b.c`')
    expect(out).not.toContain('`a.b.c.d`')
  })

  it('still says "none" for a tool with no inputs', () => {
    expect(render({ type: 'object', properties: {} })).toContain('**Input:** none.')
  })

  it('escapes a < outside a code span, so GitHub does not take a placeholder for a tag, and leaves code spans alone', () => {
    expect(escapeMarkup('delete <stateDir>/file and `<stateDir>` as written')).toBe('delete &lt;stateDir>/file and `<stateDir>` as written')
    const out = render({ type: 'object', properties: { p: { type: 'string', description: 'under <dir> or `<dir>`' } } }, 'Uses <stateDir> here.')
    expect(out).toContain('Uses &lt;stateDir> here.')
    expect(out).toContain('under &lt;dir> or `<dir>`')
  })
})

describe('summarise', () => {
  it('stops at the end of the first sentence', () => {
    expect(summarise('Deploy a spending policy on chain. THIS PAYS A REAL FEE.')).toBe('Deploy a spending policy on chain.')
  })

  it('does not stop at "e.g." or "i.e."', () => {
    expect(summarise('Send native ZTX or any ZTP20 token (e.g. JMYR) to an address. Irreversible.')).toBe(
      'Send native ZTX or any ZTP20 token (e.g. JMYR) to an address.',
    )
    expect(summarise('Reads a value, i.e. a number. More text.')).toBe('Reads a value, i.e. a number.')
  })

  it('joins a very short first sentence with the next, so the summary says something', () => {
    expect(summarise('LAST RESORT. Discard a stuck receipt that the wallet is holding.')).toBe(
      'LAST RESORT. Discard a stuck receipt that the wallet is holding.',
    )
  })

  it('returns a one-sentence description whole', () => {
    expect(summarise('Create a new holder HSM account (onboarding).')).toBe('Create a new holder HSM account (onboarding).')
  })
})

describe('readmeToolNames', () => {
  const readme = [
    '# Title',
    '',
    '## Tools',
    '',
    '| Tool | Does |',
    '|---|---|',
    '| `alpha` | does a |',
    '| `beta_two` | does b |',
    '',
    '## Install',
    '| `not_a_tool` | outside the section |',
  ].join('\n')

  it('reads the first backticked cell of each row of the Tools section only', () => {
    expect(readmeToolNames(readme)).toEqual(['alpha', 'beta_two'])
  })

  it('returns nothing when there is no Tools section', () => {
    expect(readmeToolNames('# Title\n\n## Install\n')).toEqual([])
  })
})
