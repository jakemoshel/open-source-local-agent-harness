import { actionContext, recordAction } from './action-log'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { agentEnv } from './env'
import { holdCompletion } from './maintenance'
import { listModels, pickModel } from './models'
import { codexProvider } from './providers/codex'
import { isMissingCodexThread } from './providers/failures'
import { SteeringChannel, SteeringClosedError } from './providers/steering'

const jobs = new Map<string, CodeJob>()
const sessions = new Map<string, string>()
const queued = new Map<string, CodeCliInput[]>()
const MAX_CAPTURE = 2_000_000
const REPLY_CHUNK = 7_500

interface CodeJob {
  abort: AbortController
  steering: SteeringChannel
  deliveries: Set<Promise<void>>
  cancelled: boolean
  sessionId?: string
}

export interface CodeCliInput {
  /** Passed verbatim to the owner's ordinary Codex profile, without a Jarvis prompt or MCP overrides. */
  prompt: string
  cwd?: string
  conversationKey: string
  reply: (text: string) => Promise<void>
  finalReply?: (text: string) => Promise<void>
  resumeSession?: string
  onSession?: (sessionId: string) => void
}

export function hasCodeCliSession(conversationKey: string): boolean {
  return sessions.has(conversationKey) || !!(jobs.get(conversationKey) && !jobs.get(conversationKey)!.cancelled)
}

export function isCodeCliRunning(conversationKey: string): boolean {
  return jobs.has(conversationKey)
}

function latestSolModel(): Promise<string> {
  return listModels('codex', true).then(({ models, live, detail }) => {
    if (!live) throw new Error(`Could not verify the latest GPT Sol model from Codex: ${detail ?? 'model list unavailable'}`)
    const sol = models.find(m => m.id === 'sol')
    const model = sol?.latest ?? (sol ? pickModel('sol', models) : undefined)
    if (!model || model === 'sol') throw new Error('Codex did not report a current GPT Sol model.')
    return model
  })
}

async function report(input: CodeCliInput, text: string): Promise<void> {
  let remaining = text
  while (remaining) {
    let cut = Math.min(remaining.length, REPLY_CHUNK)
    if (cut < remaining.length && /[\uD800-\uDBFF]/.test(remaining[cut - 1])) cut--
    try { await actionContext.run(`code:${input.conversationKey}`, () => input.reply(remaining.slice(0, cut))) }
    catch (error) { console.error('Could not deliver Codex CLI result:', (error as Error).message); return }
    remaining = remaining.slice(cut)
  }
}

/** CODE keeps its app-server alive between turns; the provider retires it after ten idle minutes. */
export function startCodeCli(input: CodeCliInput): void {
  const key = input.conversationKey
  if (!sessions.has(key) && input.resumeSession) sessions.set(key, input.resumeSession)
  const active = jobs.get(key)
  if (active) {
    const prompts = queued.get(key) ?? []
    prompts.push(input)
    queued.set(key, prompts)
    if (!active.cancelled && !active.steering.isClosed) {
      // Keep undelivered prompts in arrival order, even if close rejects several sends at once.
      const remove = () => {
        const index = prompts.indexOf(input)
        if (index !== -1) prompts.splice(index, 1)
      }
      const delivery = active.steering.send(input.prompt).then(remove, error => {
        if (active.cancelled || error instanceof SteeringClosedError) return
        remove()
        void report(input, `Codex could not confirm the follow-up: ${(error as Error).message}`)
      }).finally(() => active.deliveries.delete(delivery))
      active.deliveries.add(delivery)
    }
    return
  }
  const job: CodeJob = { abort: new AbortController(), steering: new SteeringChannel(), deliveries: new Set(), cancelled: false }
  jobs.set(key, job)
  const release = holdCompletion()
  void (async () => {
    let answer = '', model: string | undefined, failed: string | undefined, truncated = false, recovery = '', usedTools = false
    try {
      model = await Promise.race([latestSolModel(), new Promise<never>((_, reject) => job.abort.signal.addEventListener('abort', () => reject(job.abort.signal.reason), { once: true }))])
      job.abort.signal.throwIfAborted()
      const env = agentEnv({ JARVIS_CODE_MODE: '1' }, { withEnvFile: false })
      env.CODEX_HOME ||= join(homedir(), '.codex')
      for await (const event of codexProvider.run({
        runId: `code:${key}`, prompt: input.prompt, cwd: input.cwd || homedir(), model, effort: 'medium',
        resume: sessions.get(key), context: '', env, mcpServers: {},
        gate: async () => ({ allow: true }), signal: job.abort.signal, steering: job.steering, standalone: true, defaultsResolved: true
      })) {
        if (event.type === 'session') {
          job.sessionId = event.sessionId
          if (!job.cancelled) {
            sessions.set(key, event.sessionId)
            try { input.onSession?.(event.sessionId) } catch (error) { console.error('Could not save Codex session:', (error as Error).message) }
          }
        } else if (event.type === 'tool_call') {
          usedTools = true
          recordAction('tool_call', event.name, 'requested', null, `code:${key}`)
        }
        else if (event.type === 'system' && typeof event.data.recovery === 'string') recovery = event.data.recovery
        else if (event.type === 'text' || event.type === 'result') {
          if (event.type === 'result') {
            if (!event.isError || event.text.trim()) { answer = ''; truncated = false }
            if (event.isError) failed = event.error || 'Codex turn failed'
          }
          const text = event.text
          if (answer && text) answer += '\n\n'
          truncated ||= answer.length + text.length > MAX_CAPTURE
          answer = (answer + text).slice(0, MAX_CAPTURE)
        }
      }
    } catch (error) {
      if (!job.cancelled) failed = error instanceof Error ? error.message : String(error)
    }
    await job.steering.close()
    await Promise.all(job.deliveries)
    if (job.cancelled && job.sessionId) codexProvider.discard?.(job.sessionId)
    if (failed && usedTools && isMissingCodexThread(failed)) recovery = 'Codex lost its thread while recording work. Your saved session and any completed changes are kept; I did not replay the task. Send CONTINUE to pick up where it stopped.'
    const output = [recovery, answer].filter(Boolean).join('\n\n') + (truncated ? '\n\n[Codex output exceeded the 2 MB capture limit and was truncated.]' : '')
    const final = job.cancelled ? `Codex CLI stopped${output ? `. Partial output:\n\n${output}` : '.'}`
      : failed ? `Codex CLI ended with ${failed}.${output ? `\n\n${output}` : ''}`
      : `Codex CLI replied (${model}).\n\n${output || '(no final text returned)'}`
    if (input.finalReply) await input.finalReply(final)
    else await report(input, final)
  })().catch(error => {
    console.error('Could not finish Code-mode reply:', (error as Error).message)
  }).finally(() => {
    release()
    if (jobs.get(key) !== job) return
    jobs.delete(key)
    const prompts = queued.get(key), next = prompts?.shift()
    if (!prompts?.length) queued.delete(key)
    if (next) startCodeCli(next)
  })
}

/** STOP/NEW close active or parked processes while leaving the persisted chat id available for normal resume. */
export function stopCodeCli(conversationKey: string): number {
  const job = jobs.get(conversationKey)
  const session = sessions.get(conversationKey)
  const count = Number(!!job) + Number(!!session) + (queued.get(conversationKey)?.length ?? 0)
  queued.delete(conversationKey)
  sessions.delete(conversationKey)
  if (session) codexProvider.discard?.(session)
  if (job) { job.cancelled = true; void job.steering.close(); job.abort.abort() }
  return count
}
