/**
 * A tool refuses an input it does not declare, before any network call, signature or payment.
 *
 * The tools used to drop unknown fields silently, which misled the agent on the paid ones: pay_and_fetch called with
 * `dryRun: true` (it has none) paid at once while the agent believed it was getting a free quote, and remove_policy
 * called with `gasPayer: "self"` (it has none; removal is sponsored) let the agent believe it had chosen to pay gas.
 *
 * Two layers: every declared schema says `additionalProperties: false`, so an MCP client that validates can catch it
 * first, and the server checks every call against the same schema, so a client that does not validate is still
 * refused. Only top-level inputs are checked: nested free-form maps (an issuance's `attributes`) stay open.
 */

/** The part of a tool definition this needs. */
export interface DeclaredTool {
  name: string
  inputSchema: { properties?: Record<string, unknown> }
}

type ToolFn = (args: unknown) => unknown

/**
 * What to say about an undeclared field an agent is likely to expect, where the plain "not accepted" would leave it
 * with the wrong idea of what the tool does.
 */
const HINTS: Record<string, Record<string, string>> = {
  pay_and_fetch: {
    dryRun:
      'pay_and_fetch has no dry run and no free quote: when the URL asks for payment, it pays at once (within the spending limit). ' +
      'If the user has not agreed to pay, do not call it.',
  },
  remove_policy: {
    gasPayer: 'Removing a policy is free and always sponsored, so there is no gas payer to choose.',
    dryRun: 'Without confirm: true, remove_policy already sends nothing and only reports what removing the policy would lift.',
  },
}

/** A refused call: nothing was sent, signed or paid. */
export class UndeclaredInputError extends Error {
  constructor(
    readonly tool: string,
    readonly fields: string[],
    message: string,
  ) {
    super(message)
    this.name = 'UndeclaredInputError'
  }
}

/** The top-level fields of `args` that `tool` does not declare, in the order given. */
export function undeclaredInputs(tool: DeclaredTool, args: unknown): string[] {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return []
  const declared = tool.inputSchema.properties ?? {}
  return Object.keys(args).filter((key) => !Object.prototype.hasOwnProperty.call(declared, key))
}

/** The refusal text for a call carrying undeclared fields, or undefined when every field is declared. */
export function undeclaredInputRefusal(tool: DeclaredTool, args: unknown): string | undefined {
  const unknown = undeclaredInputs(tool, args)
  if (unknown.length === 0) return undefined
  const declared = Object.keys(tool.inputSchema.properties ?? {})
  const names = unknown.map((f) => `"${f}"`).join(', ')
  const accepted = declared.length > 0 ? `Its inputs are: ${declared.join(', ')}.` : 'It takes no inputs.'
  const hints = unknown.map((f) => HINTS[tool.name]?.[f]).filter((h): h is string => h !== undefined)
  return [
    `${tool.name} does not accept ${unknown.length === 1 ? 'the input' : 'the inputs'} ${names}, so the call was refused: nothing was sent, signed or paid.`,
    accepted,
    ...hints,
    'Call it again with only the inputs it declares.',
  ].join(' ')
}

/** Every tool definition with `additionalProperties: false` on its input schema, so a validating client refuses too. */
export function closeInputSchemas<T extends { inputSchema: object }>(tools: T[]): (T & { inputSchema: { additionalProperties: false } })[] {
  return tools.map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema, additionalProperties: false as const } }))
}

/**
 * The tools as the server dispatches them: each refuses undeclared inputs before it runs. A tool missing from
 * `definitions` is passed through unchanged (the server reports it as unknown anyway).
 */
export function refuseUndeclaredInputs<T extends Record<string, ToolFn>>(tools: T, definitions: DeclaredTool[]): T {
  const byName = new Map(definitions.map((d) => [d.name, d]))
  const guarded: Record<string, ToolFn> = {}
  for (const [name, fn] of Object.entries(tools)) {
    const definition = byName.get(name)
    guarded[name] = definition
      ? async (args: unknown) => {
          const refusal = undeclaredInputRefusal(definition, args)
          if (refusal) throw new UndeclaredInputError(name, undeclaredInputs(definition, args), refusal)
          return fn(args)
        }
      : fn
  }
  return guarded as T
}
