/** The MCP server over the wallet's tools: lists them and runs a call by name. Separate from index.ts so a test can call it. */
import { readFile } from 'node:fs/promises'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { canonicalToolName, resolveTool } from './tool-aliases.js'
import { describeToolError } from './tool-error.js'
import { buildToolContent } from './tool-result.js'

export interface ToolServerOptions {
  /** The tools by current name, already behind the undeclared-input guard. */
  tools: Record<string, (args: unknown) => Promise<unknown> | unknown>
  toolList: () => unknown[]
  version: string
  /** Where a deprecated tool name is reported. The log, so the agent's answer stays the same. */
  warn?: (message: string) => void
}

export function createToolServer(opts: ToolServerOptions): Server {
  const warn = opts.warn ?? ((message: string) => void process.stderr.write(`agentic-wallet-mcp: ${message}\n`))
  const warned = new Set<string>()
  const server = new Server({ name: 'agentic-wallet-mcp', version: opts.version }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: opts.toolList() as never }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params
    // an old tool name runs its renamed tool, behind the same undeclared-input guard.
    const fn = resolveTool(opts.tools, name)
    if (!fn) throw new Error(`Unknown tool: ${name}`)
    const current = canonicalToolName(name)
    if (current !== name && !warned.has(name)) {
      warned.add(name)
      warn(`The tool name ${name} is deprecated and will be removed in a later release; use ${current}.`)
    }
    try {
      const result = await fn((args as unknown) ?? {})
      return { content: await buildToolContent(result, (p) => readFile(p)) }
    } catch (err) {
      // The whole cause chain, with codes, so the agent sees the actionable root cause (see tool-error.ts).
      throw new Error(describeToolError(err))
    }
  })
  return server
}
