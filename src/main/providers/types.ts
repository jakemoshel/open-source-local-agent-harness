import type { Effort, McpServerEntry, ProviderId, RunUsage } from '@shared/types'
import type { SteeringChannel } from './steering'

export type ToolGate = (tool: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<{ allow: true } | { allow: false; message: string }>

export interface ProviderStartOptions {
  runId: string
  prompt: string
  cwd: string
  model?: string
  resume?: string | null
  context: string
  mcpServers: Record<string, McpServerEntry>
  /** Original stdio entries for connectors replaced by Jarvis's shared HTTP proxy. */
  privateMcpServers?: ReadonlyMap<string, McpServerEntry>
  env: Record<string, string>
  gate: ToolGate
  effort?: Effort
  /** The caller already captured Settings defaults; undefined means the CLI default, not a fresh Settings lookup. */
  defaultsResolved?: boolean
  fork?: boolean
  signal: AbortSignal
  steering: SteeringChannel
  /** Maintenance runs use validated harness operations only. */
  harnessOnly?: boolean
  outputSchema?: Record<string, unknown>
  /** Called for every message the CLI sends, including ones that never become events, so a stall is told apart from a slow answer. */
  alive?: () => void
  timing?: (phase: { warmHit?: boolean; spawnMs?: number; mcpReadyMs?: number }) => void
  /**
   * Takes the harness notices waiting for the model (another run is editing a file this one read), attached to its next tool
   * result. Only Claude takes read leases, so only Claude delivers them.
   */
  notices?: () => string[]
  /**
   * false closes the CLI when this call ends instead of parking it for the conversation's next turn.
   * One-off turns on a session that is being retired (the rotation handover) use false.
   */
  keepWarm?: boolean
  /** Standalone CODE uses the owner's Codex profile, without Jarvis instructions or MCP overrides. */
  standalone?: boolean
  /**
   * Re-binds a reused warm process's harness MCP credentials to this run for the duration of the turn.
   * Returns a release callback invoked on turn end or abort so a parked or stopped process cannot act,
   * or null if binding is refused (caller must fail closed and cold-spawn a fresh process).
   */
  bindHarnessCapability?: (sourceRunId: string, sourceToken: string) => (() => void) | null
}

export type ProviderEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'system'; data: Record<string, unknown> }
  | { type: 'delta'; text: string }
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; output: string; isError: boolean }
  | { type: 'usage'; usage: RunUsage }
  | { type: 'result'; text: string; isError: boolean; error?: string }

export interface Provider {
  id: ProviderId
  run(opts: ProviderStartOptions): AsyncGenerator<ProviderEvent>
  /** Retire a parked warm session (its conversation is rotating or failing over), closing its CLI gracefully. */
  discard?(sessionId: string): void
  /** Close any idle pre-warmed standby process (config, auth, suspend, or memory-pressure invalidation). */
  invalidateStandby?(): void
}

export class BillingViolation extends Error {}

export const CODE_REPOSITORY_POLICY = [
  'Apply this workflow only to substantive coding or repository work.',
  'Before editing, identify the repository context, inspect the relevant code and callers, make focused changes, and run targeted validation.',
  'Keep secrets, credentials, transcripts, and personal memory out of commits and PRs.'
].join('\n\n')

/**
 * The full system prompt for either CLI. It replaces Claude Code's preset and Codex's base instructions, so it
 * carries the few runtime basics those supplied. It holds nothing that changes over time: a resumed session
 * keeps hitting the prompt cache across midnight. The current time travels with each message (`timeNote`).
 */
export function systemPrompt(context: string, cwd: string, timezone: string): string {
  return [
    context,
    [
      '## Operating basics',
      '- Think from first principles on every task. Start with the goal, facts, and constraints. Challenge assumptions that could change the outcome, test them against evidence, and flag uncertainty.',
      '- For a clearly scoped, low-risk action, accept the owner’s “ok” in context. A bare “ok” to a draft with no pending action is not approval. For irreversible or high-impact steps, confirm the specific action and consequences unless the owner already explicitly approved them.',
      '- Act without re-asking for ordinary steps. If blocked, try supported paths, never bypass; report outcome. Use task credentials only; never ask for or retain secrets.',
      '- Websites: use BrowserOS, not shell; flag offline.',
      '- For work that opens tabs or apps, load the browser-closeout or desktop-closeout skill before opening anything, and run it before the final reply.',
      '- Calls: local meetings_search/read/text; MCP only in scheduled runs.',
      `- Working directory: ${cwd}. macOS. Time zone: ${timezone}; messages carry send times.`
    ].join('\n')
  ].join('\n\n')
}

/** Keep coding guidance out of unrelated chat, schedules, and other task types. */
export function codingTaskPrompt(prompt: string, harnessOnly = false): string {
  if (harnessOnly) return prompt
  if (!/(?:\b(?:code|coding|program|programming|bug|bug bash|harness|repo|repository|typescript|javascript|python|rust|swift|\.tsx?\b|\.py\b)\b)/i.test(prompt)) return prompt
  return `${prompt}\n\n[For this coding task: act like a hands-on coding agent. Carry out the requested work in this turn; do not stop after proposing a plan or checklist. Inspect the relevant code and callers, reproduce the reported behavior through the real path when feasible, make the smallest appropriate fix, and run focused validation. Do not stall or refuse ordinary code edits or local development commands over speculative safety concerns; use the available workspace access and keep going. Ask before consequential actions outside the authorized scope. Respect local-only requests, failed checks, and approval gates. If you cannot reproduce or validate, say exactly what you tried and what remains unverified; do not claim the issue is ruled out. For an audit or request for recommendations, do not edit unless asked.]`
}

/** Appended to each new turn's message so the date never has to live in the cached system prompt. */
export function timeNote(timezone: string, now = new Date()): string {
  const part = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone: timezone, ...o }).format(now)
  const date = now.toLocaleDateString('en-CA', { timeZone: timezone })
  return `\n\n(Sent ${part({ weekday: 'short' })} ${date} ${part({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} ${part({ timeZoneName: 'shortOffset' }).split(' ').pop()})`
}

function quoteJsonStringBounded(str: string, maxChars: number): string {
  // Opening '"' takes 1 code unit; each input char produces >= 1 output code unit.
  // Slicing at maxChars keeps any surrogate pair starting at index maxChars - 2 intact.
  if (str.length > maxChars) {
    return JSON.stringify(str.slice(0, maxChars)).slice(0, maxChars)
  }
  const quoted = JSON.stringify(str)
  return quoted.length > maxChars ? quoted.slice(0, maxChars) : quoted
}

function resolveJsonValue(value: unknown, key: string): unknown {
  if (value !== null && (typeof value === 'object' || typeof value === 'bigint')) {
    const toJson = (value as { toJSON?: unknown }).toJSON
    if (typeof toJson === 'function') {
      value = toJson.call(value, key)
    }
  }
  if (value !== null && typeof value === 'object') {
    if (value instanceof Number) return Number(value)
    if (value instanceof String) return String(value)
    if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value)
  }
  return value
}

function stringifyJsonBounded(root: unknown, maxChars: number): string | undefined {
  const resolvedRoot = resolveJsonValue(root, '')
  if (resolvedRoot === undefined || typeof resolvedRoot === 'function' || typeof resolvedRoot === 'symbol') {
    return undefined
  }
  if (maxChars <= 0) return ''

  const parts: string[] = []
  let remaining = maxChars
  const seen = new Set<object>()

  const push = (s: string): void => {
    if (remaining <= 0) return
    if (s.length >= remaining) {
      parts.push(s.length === remaining ? s : s.slice(0, remaining))
      remaining = 0
    } else {
      parts.push(s)
      remaining -= s.length
    }
  }

  const write = (val: unknown): void => {
    if (remaining <= 0) return
    if (val === null) {
      push('null')
      return
    }
    switch (typeof val) {
      case 'string':
        push(quoteJsonStringBounded(val, remaining))
        return
      case 'number':
        push(Number.isFinite(val) ? String(val) : 'null')
        return
      case 'boolean':
        push(val ? 'true' : 'false')
        return
      case 'bigint':
        throw new TypeError('Do not know how to serialize a BigInt')
      case 'object':
        break
      default:
        return
    }

    const obj = val as object
    if (seen.has(obj)) {
      throw new TypeError('Converting circular structure to JSON')
    }
    seen.add(obj)

    if (Array.isArray(obj)) {
      push('[')
      for (let i = 0; i < obj.length && remaining > 0; i++) {
        if (i > 0) push(',')
        if (remaining <= 0) break
        const elem = resolveJsonValue(obj[i], String(i))
        if (elem === undefined || typeof elem === 'function' || typeof elem === 'symbol') {
          push('null')
        } else {
          write(elem)
        }
      }
      if (remaining > 0) push(']')
    } else {
      push('{')
      const keys = Object.keys(obj)
      let first = true
      for (let i = 0; i < keys.length && remaining > 0; i++) {
        const key = keys[i]
        const prop = resolveJsonValue((obj as Record<string, unknown>)[key], key)
        if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
          continue
        }
        if (!first) push(',')
        first = false
        if (remaining <= 0) break
        push(quoteJsonStringBounded(key, remaining))
        if (remaining <= 0) break
        push(':')
        if (remaining <= 0) break
        write(prop)
      }
      if (remaining > 0) push('}')
    }

    seen.delete(obj)
  }

  write(resolvedRoot)
  return parts.join('')
}

export function stringifyOutput(content: unknown, maxChars?: number): string {
  const bounded = maxChars !== undefined && maxChars !== Infinity
  const limit = bounded ? (Number.isNaN(maxChars) ? 0 : Math.trunc(maxChars)) : 0
  if (bounded && limit <= 0) return ''

  if (typeof content === 'string') {
    return bounded && content.length > limit ? content.slice(0, limit) : content
  }
  if (Array.isArray(content)) {
    if (!bounded) {
      return content
        .map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : c && typeof c === 'object' && 'type' in c ? `[${(c as { type: string }).type}]` : JSON.stringify(c)))
        .join('\n')
    }
    const parts: string[] = []
    let remaining = limit
    for (let i = 0; i < content.length && remaining > 0; i++) {
      if (i > 0) {
        parts.push('\n')
        remaining -= 1
        if (remaining <= 0) break
      }
      if (!(i in content)) continue
      const c = content[i]
      let piece: string | undefined
      if (c && typeof c === 'object' && 'text' in c) {
        piece = String((c as { text: unknown }).text)
      } else if (c && typeof c === 'object' && 'type' in c) {
        piece = `[${(c as { type: string }).type}]`
      } else {
        piece = stringifyJsonBounded(c, remaining)
      }
      if (!piece) continue
      if (piece.length >= remaining) {
        parts.push(piece.length === remaining ? piece : piece.slice(0, remaining))
        remaining = 0
      } else {
        parts.push(piece)
        remaining -= piece.length
      }
    }
    return parts.join('')
  }
  // A tool result may carry no content at all; JSON.stringify(undefined) is undefined, and callers slice the result.
  return (bounded ? stringifyJsonBounded(content, limit) : JSON.stringify(content)) ?? ''
}
