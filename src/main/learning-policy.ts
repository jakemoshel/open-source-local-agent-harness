import type { Run, RunEvent } from '@shared/types'

export const REVIEW_OPS = new Set(['skills_list', 'skills_search', 'skills_get', 'skills_save', 'skills_patch', 'skills_stats', 'skills_evaluate', 'skills_read_reference', 'skills_write_reference', 'memory_list', 'memory_read', 'memory_search', 'memory_edit', 'runs_list', 'session_search', 'faults_list', 'harness_report_defect', 'improvement_list', 'improvement_read', 'improvement_note', 'rsi_statistics'])
export const MEMORY_OPS = new Set(['context_list', 'context_search', 'context_read', 'context_trace', 'context_upsert', 'context_snapshot', 'context_commit', 'context_history', 'context_forget', 'transcripts_since', 'memory_list', 'memory_read', 'memory_search'])
export function memoryToolAllowed(tool: string, input: Record<string, unknown>): boolean {
  if (tool.endsWith('harness_ops')) return !input.op || MEMORY_OPS.has(String(input.op))
  return tool.endsWith('harness_call') && MEMORY_OPS.has(String(input.op))
}

export function reviewToolAllowed(tool: string, input: Record<string, unknown>): boolean {
  // Hermes skill-only reviews cannot mutate personal/operational memory by incidental consolidation.
  if (input.op === 'memory_edit') return false
  return curationToolAllowed(tool, input)
}

export function curationToolAllowed(tool: string, input: Record<string, unknown>): boolean {
  if (tool.endsWith('harness_ops')) return !input.op || REVIEW_OPS.has(String(input.op))
  return tool.endsWith('harness_call') && REVIEW_OPS.has(String(input.op))
}

const SKILL_WRITES = new Set(['skills_save', 'skills_patch', 'skills_write_reference'])

/** Providers expose tool batches, not always model iterations. Consecutive parallel calls are one round. */
export function skillReviewIterations(events: RunEvent[]): number {
  let count = 0, inRound = false
  for (const event of events) {
    if (event.type === 'tool_call') {
      if (!inRound) count++
      inRound = true
    } else if (event.type === 'tool_result' || event.type === 'text' || event.type === 'user') inRound = false
  }
  return count
}

/** Index of the last successful skill-write tool_result, or -1 if none. */
function skillResetIndex(events: RunEvent[]): number {
  const writes = new Set<string>()
  let resetAt = -1
  events.forEach((e, i) => {
    if (e.type === 'tool_call' && typeof e.data.id === 'string' && /(?:harness_call|harness_save_state)$/.test(String(e.data.name)) && SKILL_WRITES.has(String((e.data.input as Record<string, unknown> | undefined)?.op))) writes.add(e.data.id)
    if (e.type === 'tool_result' && writes.has(String(e.data.id)) && !e.data.isError) resetAt = i
  })
  return resetAt
}

export function eventsAfterSkillReset(events: RunEvent[]): RunEvent[] {
  const resetAt = skillResetIndex(events)
  return resetAt >= 0 ? events.slice(resetAt + 1) : events
}

/** Hermes resets its nudge when skill_manage writes; preserve work after that write, not the entire turn. */
export function skillReviewProgress(events: RunEvent[]): { iterations: number; reset: boolean } {
  const resetAt = skillResetIndex(events)
  return { iterations: skillReviewIterations(events.slice(resetAt + 1)), reset: resetAt >= 0 }
}

const CORRECTION = /\b(instead|wrong|incorrect|stop doing|don't do|do not do|next time|remember to|i told you|i meant)\b/i

export interface ReflectionSignal {
  toolErrors: number
  corrections: number
  retries: number
  score: number
}

function toolCallSignature(data: Record<string, unknown>): string | null {
  const name = typeof data.name === 'string' ? data.name.trim() : ''
  if (!name) return null
  const input = data.input
  if (input == null) return null
  if (typeof input === 'object' && !Array.isArray(input) && Object.keys(input as Record<string, unknown>).length === 0) return null
  try {
    const raw = JSON.stringify(input)
    if (!raw || raw === '{}' || raw === '[]' || raw === '""') return null
    return `${name}:${raw.length > 512 ? `${raw.slice(0, 512)}#${raw.length}` : raw}`
  } catch {
    return null
  }
}

/** Detect friction signals (tool errors, user corrections/steering, consecutive identical tool retries) in a run's events. */
export function reflectionSignal(events: RunEvent[], opts?: { followUp?: boolean }): ReflectionSignal {
  let toolErrors = 0
  let corrections = 0
  let retries = 0
  let userTurns = 0
  let lastToolSig: string | null = null
  const followUp = Boolean(opts?.followUp)

  for (const e of events) {
    if (e.type === 'tool_result' && e.data.isError) {
      toolErrors++
    } else if (e.type === 'error') {
      toolErrors++
    } else if (e.type === 'user') {
      const steering = Boolean(e.data.steering)
      const text = typeof e.data.text === 'string' ? e.data.text : ''
      if (steering) {
        corrections++
      } else if (!e.data.provenance && (followUp || userTurns > 0) && CORRECTION.test(text)) {
        corrections++
      }
      userTurns++
    } else if (e.type === 'tool_call') {
      const sig = toolCallSignature(e.data)
      if (sig && sig === lastToolSig) retries++
      lastToolSig = sig
    }
  }

  return { toolErrors, corrections, retries, score: toolErrors + corrections + retries }
}

export function detectedCorrections(users: { text?: unknown; steering?: unknown; provenance?: unknown }[], followUp: boolean) {
  return users.flatMap(u => {
    if ((!followUp && !u.steering) || u.provenance || typeof u.text !== 'string') return []
    const cue = CORRECTION.exec(u.text)?.[0].toLowerCase()
    if (!cue) return []
    if (['stop doing', "don't do", 'do not do'].includes(cue)) return ['boundary' as const]
    if (['next time', 'remember to', 'i told you'].includes(cue)) return ['preference' as const]
    return ['revision' as const]
  })
}

/** Bounded evidence with separate budgets: a successful tail must not erase earlier failures or corrections. */
export function learningDigest(run: Run, events: RunEvent[]): string {
  const relevant = events.filter(e => ['user', 'tool_call', 'tool_result'].includes(e.type))
  const format = (e: RunEvent): string => {
    const value = e.type === 'user' ? e.data.text : e.type === 'tool_call' ? { name: e.data.name, input: e.data.input } : { error: e.data.isError, output: e.data.output }
    return `${e.type}: ${JSON.stringify(value)?.slice(0, 700) ?? ''}`
  }
  const failures = relevant.filter(e => e.type === 'tool_result' && e.data.isError)
  const corrections = relevant.filter(e => e.type === 'user' && (e.data.steering || CORRECTION.test(String(e.data.text ?? ''))))
  // Keep both ends of repeated problems rather than spending the budget on only the latest attempts.
  const sample = (xs: RunEvent[]): RunEvent[] => xs.length <= 4 ? xs : [...xs.slice(0, 2), ...xs.slice(-2)]
  const errors = sample(failures).map(format).join('\n').slice(0, 2600)
  const feedback = sample(corrections).map(format).join('\n').slice(0, 1600)
  const recent = relevant.slice(-12).map(format).join('\n').slice(-1600)
  return `Run: ${run.id}\nTask: ${run.prompt.slice(0, 1200)}\nOutcome: ${run.status}\nTotals: ${relevant.filter(e => e.type === 'tool_call').length} tool calls; ${failures.length} tool failures; ${corrections.length} correction/follow-up candidates. Evidence is sampled, not the full trajectory.\nFailures (early and late):\n${errors || 'none recorded'}\nUser feedback (early and late):\n${feedback || 'none recorded'}\nRecent evidence:\n${recent}\nFinal: ${(run.result ?? run.error ?? '').slice(0, 1400)}`.slice(0, 9000)
}
