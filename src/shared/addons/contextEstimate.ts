/**
 * How much of the model's context an addon takes up front, in every session:
 * a rough token count (characters / 4, rounded up) over what the engine is
 * handed before anything is used — a connector's tool definitions (name,
 * description, input schema), a skill's name and description (its body loads
 * only when used), and, on an engine that lists them up front, a plugin's
 * commands and agents. Hooks are not estimated. Pure and shared: main
 * computes the parts, the agent chip menu and the Addons tab format them.
 */

import type { AddonContextEstimate, AddonContextParts } from './agentOff'

/** Characters per token, the usual rough rule for English text and JSON. */
export const CHARS_PER_TOKEN = 4

export function tokensOfChars(chars: number): number {
  return chars <= 0 ? 0 : Math.ceil(chars / CHARS_PER_TOKEN)
}

/** A tool as an engine is shown it: its name, description and input schema. */
export function toolChars(tool: { name: string; description?: string | null; inputSchema?: unknown }): number {
  return JSON.stringify({ name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema ?? {} }).length
}

/** A listed item (a skill, a command, an agent) as the engine is shown it: its name and its description. */
export function listedChars(item: { name: string; description?: string | null }): number {
  return item.name.length + (item.description ?? '').length
}

/** One connector's part of an estimate: its tools when connected, else only its name. */
export type ConnectorTools = { name: string; tools: ReadonlyArray<{ name: string; description?: string | null; inputSchema?: unknown }> | null }

export interface EstimateInput {
  key: string
  /** Each connector the addon brings (a plugin's enabled ones; a connector itself); `tools` null when it is not connected. */
  connectors: readonly ConnectorTools[]
  skills?: ReadonlyArray<{ name: string; description?: string | null }>
  /** Only what the engine lists up front; the caller leaves them out on an engine that does not. */
  commands?: ReadonlyArray<{ name: string; description?: string | null }>
  agents?: ReadonlyArray<{ name: string; description?: string | null }>
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0)

/**
 * The estimate of one addon. `tools` is null when it brings connectors and
 * none is connected (unknown, not zero); a connector that is not connected is
 * named in `notConnected` and left out of the count. `tokens` is null only
 * when nothing at all is known: no connected connector and nothing else.
 */
export function estimateAddon(input: EstimateInput): AddonContextEstimate {
  const connected = input.connectors.filter((connector) => connector.tools !== null)
  const notConnected = input.connectors.filter((connector) => connector.tools === null).map((connector) => connector.name)
  const tools = input.connectors.length > 0 && connected.length === 0
    ? null
    : tokensOfChars(sum(connected.flatMap((connector) => (connector.tools ?? []).map(toolChars))))
  const parts: AddonContextParts = {
    tools,
    skills: tokensOfChars(sum((input.skills ?? []).map(listedChars))),
    commands: tokensOfChars(sum((input.commands ?? []).map(listedChars))),
    agents: tokensOfChars(sum((input.agents ?? []).map(listedChars)))
  }
  const listed = parts.skills + parts.commands + parts.agents
  const tokens = tools === null && listed === 0 ? null : (tools ?? 0) + listed
  return { key: input.key, tokens, parts, notConnected }
}

/** Exact under a thousand ("940"), else one decimal: "2.4k". */
export function formatTokens(tokens: number): string {
  return tokens < 1000 ? String(tokens) : `${(tokens / 1000).toFixed(1)}k`
}

/** The muted line beside an addon: "≈ 2.4k tokens"; null when unknown. */
export function estimateLabel(estimate: Pick<AddonContextEstimate, 'tokens'> | null | undefined): string | null {
  if (!estimate || estimate.tokens === null) return null
  return `≈ ${formatTokens(estimate.tokens)} tokens`
}

const exact = (value: number): string => value.toLocaleString('en-US')

/** The names as a sentence list: "A", "A and B", "A, B and C". */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/**
 * The estimate's breakdown for a tooltip: "About 2,400 tokens in front of the
 * model in every session: tool definitions 1,900 · skill descriptions 300 ·
 * commands 200. Skill bodies load only when used." and, when partial, "Not
 * counting X — not connected." Null when unknown.
 */
export function estimateTooltip(estimate: AddonContextEstimate | null | undefined): string | null {
  if (!estimate || estimate.tokens === null) return null
  const { parts } = estimate
  const items = [
    parts.tools ? `tool definitions ${exact(parts.tools)}` : null,
    parts.skills ? `skill descriptions ${exact(parts.skills)}` : null,
    parts.commands ? `commands ${exact(parts.commands)}` : null,
    parts.agents ? `agent descriptions ${exact(parts.agents)}` : null
  ].filter((item): item is string => item !== null)
  const head = `About ${exact(estimate.tokens)} tokens in front of the model in every session${items.length > 0 ? `: ${items.join(' · ')}` : ''}.`
  const skills = parts.skills > 0 ? ' Skill bodies load only when used.' : ''
  const partial = estimate.notConnected.length > 0 ? ` Not counting ${joinNames(estimate.notConnected)} — not connected.` : ''
  return `${head}${skills}${partial}`
}

/** The label and its tooltip together, for a row or a menu item; null when unknown. */
export function estimateDisplay(estimate: AddonContextEstimate | null | undefined): { label: string; tooltip: string | null } | null {
  const label = estimateLabel(estimate)
  return label ? { label, tooltip: estimateTooltip(estimate) } : null
}
