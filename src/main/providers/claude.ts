import type { HookCallback, McpServerConfig, Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { createHash, randomUUID } from 'node:crypto'
import { AsyncQueue } from './steering'
import { z } from 'zod'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import type { ClaudeEffort, McpServerEntry } from '@shared/types'
import { claudeBinary } from '../auth'
import { cfg } from '../config'
import { HARNESS_TOOL_DEFS, runHarnessTool } from '../harness-tools'
import { releaseWarmRunSessions, retainRunSessions } from '../mcp-share'
import { STATE_WRITE_OPS } from '../../shared/harness-tool-contract'
import { isMemoryUnderPressure, standbyIdleMs, standbyMemoryCheckMs, standbyRecipeTtlMs, standbyReplenishDelayMs, stripRunEnv } from './standby'
import { BillingViolation, codingTaskPrompt, stringifyOutput, systemPrompt, type Provider, type ProviderEvent, type ProviderStartOptions, type ToolGate } from './types'

const CLAUDE_EFFORTS = new Set<string>(['low', 'medium', 'high', 'xhigh', 'max'])

const SUBSCRIPTION_KEY_SOURCES = new Set(['none', 'oauth'])
/** After a turn ends with a follow-up still unaccounted for, wait this long for the next turn to start before parking. */
const FOLLOW_UP_IDLE_MS = Number(process.env.JARVIS_FOLLOW_UP_IDLE_MS ?? 45_000)
/** A parked session's CLI stays alive this long waiting for the conversation's next turn, then closes gracefully. */
const WARM_IDLE_MS = (() => {
  const ms = Number(process.env.JARVIS_WARM_IDLE_MS ?? 30 * 60_000)
  return Number.isFinite(ms) && ms > 0 ? ms : 30 * 60_000
})()
/** Parked sessions beyond this many close least-recently-used first. */
const WARM_POOL_MAX = 6
/** Maximum time to wait for a warm CLI to apply live model/effort updates before discarding and respawning. */
const CONTROL_TIMEOUT_MS = (() => {
  const ms = Number(process.env.JARVIS_CLAUDE_CONTROL_TIMEOUT_MS ?? 5_000)
  return Number.isFinite(ms) && ms > 0 ? ms : 5_000
})()
const IDLE = Symbol('idle')

function raceIdle<T>(p: Promise<T>, ms: number): Promise<T | typeof IDLE> {
  let t: NodeJS.Timeout | undefined
  return Promise.race([p, new Promise<typeof IDLE>((r) => (t = setTimeout(() => r(IDLE), ms)))]).finally(() => clearTimeout(t))
}

function toSdkMcp(servers: Record<string, McpServerEntry>): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {}
  for (const [name, s] of Object.entries(servers)) {
    if (s.url && (s.type === 'http' || s.type === 'sse' || !s.command)) {
      out[name] = { type: s.type === 'sse' ? 'sse' : 'http', url: s.url, headers: s.headers }
    } else if (s.command) {
      out[name] = { type: 'stdio', command: s.command, args: s.args ?? [], env: s.env }
    }
  }
  return out
}

function isHome(dir: string): boolean {
  try {
    return realpathSync(dir) === realpathSync(homedir())
  } catch {
    return false
  }
}

/** Per-turn hooks on a pooled session: the tool gate, harness run id and liveness pings belong to the run in flight, never to a parked one. */
interface TurnHooks {
  runId: string
  gate: ToolGate
  alive?: () => void
  notices?: () => string[]
}

type ClaudeSdk = typeof import('@anthropic-ai/claude-agent-sdk')
let claudeSdkPromise: Promise<ClaudeSdk> | null = null
function loadClaudeSdk(): Promise<ClaudeSdk> {
  return (claudeSdkPromise ??= import('@anthropic-ai/claude-agent-sdk').catch((err) => {
    claudeSdkPromise = null
    throw err
  }))
}

function harnessServer(sdk: ClaudeSdk, holder: { s: Session | null }): McpServerConfig {
  const exec = (name: string) => async (args: Record<string, unknown>) => {
    holder.s?.hooks?.alive?.()
    const timer = setInterval(() => holder.s?.hooks?.alive?.(), 5000)
    timer.unref()
    try {
      return { content: [{ type: 'text' as const, text: await runHarnessTool(name, args, holder.s?.hooks?.runId ?? '') }] }
    } catch (err) {
      return { content: [{ type: 'text' as const, text: (err as Error).message }], isError: true }
    } finally {
      clearInterval(timer)
      holder.s?.hooks?.alive?.()
    }
  }
  return sdk.createSdkMcpServer({
    name: 'harness',
    version: '0.1.0',
    tools: [
      sdk.tool(HARNESS_TOOL_DEFS[0].name, HARNESS_TOOL_DEFS[0].description, { names: z.boolean().optional(), op: z.string().optional(), category: z.string().optional(), query: z.string().optional(), limit: z.number().int().min(1).max(5).optional() }, exec(HARNESS_TOOL_DEFS[0].name)),
      sdk.tool(HARNESS_TOOL_DEFS[1].name, HARNESS_TOOL_DEFS[1].description, { op: z.string(), args: z.looseObject({}).optional(), resultId: z.string().optional(), offset: z.number().int().min(0).optional() }, exec(HARNESS_TOOL_DEFS[1].name)),
      sdk.tool(HARNESS_TOOL_DEFS[2].name, HARNESS_TOOL_DEFS[2].description, { op: z.enum(STATE_WRITE_OPS), args: z.looseObject({}) }, exec(HARNESS_TOOL_DEFS[2].name))
    ]
  })
}

/**
 * A Claude Code process the harness keeps alive after a run ends, so the conversation's next turn skips process
 * startup, MCP negotiation and session reload (the "cold start" every turn used to pay). Parked under its session id;
 * the next run resuming that session checks it out, swaps in its own hooks and enqueues the new prompt - the same
 * mechanism as steering. Rotation discards the parked session and starts a fresh one with the handover, which is
 * exactly "/clear" semantics: one warm process per conversation, cleared when its context is spent.
 */
interface Session {
  sessionId: string
  /** Spawning run ID whose X-Jarvis-Run-Id header tags this CLI process's shared MCP sessions. */
  mcpRunId: string
  /** True only once this CLI process has been parked warm and retains its spawning run's MCP sessions. */
  mcpRetained: boolean
  q: Query
  it: AsyncIterator<SDKMessage>
  input: AsyncQueue<SDKUserMessage>
  abort: AbortController
  next: Promise<IteratorResult<SDKMessage>> | null
  /** Set when the process ended, errored, or was cancelled: never reuse or park a dead session. */
  dead: boolean
  hooks: TurnHooks | null
  /** What the process was started with; a turn needing anything else discards and respawns. */
  signature: string
  /** Current model and effort active in this CLI process; updated via SDK control requests on checkout. */
  model: string | undefined
  effort: ClaudeEffort | undefined
  idle?: NodeJS.Timeout
  /** Buffered system:init emitted while parked in standby before the first user turn arrived. */
  bufferedInit?: SDKMessage | null
}

const pull = (s: Session) => (s.next ??= s.it.next())

/** Parked warm sessions by session id. Only one run checks a session out at a time (conversation runs are serialized). */
const warm = new Map<string, Session>()

/**
 * The CLI rotates its OAuth refresh token and then saves the new one. Killed in between, it leaves a dead token on disk; the
 * next process gets invalid_grant and clears the login (the subscription "logs out"). So a finished job only gets end of
 * input and exits by itself, and a cancelled one is interrupted first. Either is killed only if it lingers past its grace.
 */
const EXIT_GRACE_MS = Number(process.env.JARVIS_CLAUDE_EXIT_GRACE_MS ?? 20_000)
const CANCEL_GRACE_MS = Number(process.env.JARVIS_CLAUDE_CANCEL_GRACE_MS ?? 8_000)

function releaseMcp(s: Session): void {
  if (!s.mcpRetained) return
  s.mcpRetained = false
  releaseWarmRunSessions(s.mcpRunId)
}

function closeGracefully(s: Session): void {
  releaseMcp(s)
  s.input.end()
  let timer: NodeJS.Timeout | undefined
  const exited = (async () => { for (;;) { const step = await pull(s); s.next = null; if (step.done) return } })()
  void Promise.race([exited, new Promise((r) => { timer = setTimeout(r, EXIT_GRACE_MS); timer.unref() })])
    .catch(() => undefined)
    .finally(() => { clearTimeout(timer); s.q.close() })
}

function discardSession(s: Session): void {
  if (warm.get(s.sessionId) === s) warm.delete(s.sessionId)
  if (s.idle) clearTimeout(s.idle)
  s.dead = true
  closeGracefully(s)
}

/** Park a finished turn's session for the conversation's next turn, and start watching for the CLI exiting on its own. */
function park(s: Session): void {
  if (s.dead || !s.sessionId) { closeGracefully(s); return }
  s.mcpRetained = true
  retainRunSessions(s.mcpRunId)
  // Re-inserting moves it to the end, so the pool evicts least-recently-parked first.
  warm.delete(s.sessionId)
  warm.set(s.sessionId, s)
  if (warm.size > WARM_POOL_MAX) {
    for (const entry of warm.values()) {
      if (entry !== s && entry.dead) discardSession(entry)
    }
  }
  while (warm.size > WARM_POOL_MAX) {
    const oldest = warm.keys().next().value!
    const old = warm.get(oldest)!
    if (old !== s) discardSession(old)
    else warm.delete(oldest)
  }
  s.hooks = null
  s.idle = setTimeout(() => discardSession(s), WARM_IDLE_MS)
  s.idle.unref()
  // A parked read notices a CLI that exits or errors while idle, so the next checkout respawns instead of hanging.
  void pull(s).then(
    (step) => { if (step.done) { s.dead = true; releaseMcp(s) } },
    () => { s.dead = true; releaseMcp(s) }
  )
}

function normalizeMcpForSignature(servers: Record<string, McpServerEntry>): [string, McpServerEntry][] {
  return Object.entries(servers)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, s]) => {
      if (!s.headers || !('X-Jarvis-Run-Id' in s.headers)) return [name, s]
      const headers = Object.fromEntries(
        Object.entries(s.headers)
          .filter(([k]) => k !== 'X-Jarvis-Run-Id')
          .sort(([a], [b]) => a.localeCompare(b))
      )
      return [name, { ...s, headers }]
    })
}

/** What a turn needs of its process: anything else discards the parked session and spawns a matching one. */
function sessionSignature(opts: ProviderStartOptions): string {
  return JSON.stringify({
    cwd: opts.cwd,
    harnessOnly: !!opts.harnessOnly,
    mcp: normalizeMcpForSignature(opts.mcpServers),
    projectSettings: !!cfg().providers.claude.loadProjectSettings,
    env: Object.fromEntries(Object.entries(opts.env).filter(([key]) => key !== 'JARVIS_RUN_ID').sort(([a], [b]) => a.localeCompare(b)))
  })
}

async function raceControl(p: Promise<void>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  try {
    const raced = await Promise.race([
      p.then(() => 'ok' as const, () => 'error' as const),
      new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), CONTROL_TIMEOUT_MS); timer.unref() }),
      new Promise<'abort'>((r) => { onAbort = () => r('abort'); signal.addEventListener('abort', onAbort, { once: true }) })
    ])
    return raced === 'ok'
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/** Apply per-turn model and effort overrides to a parked session via SDK control requests; returns false to trigger a cold respawn. */
async function applyTurnSettings(
  s: Session,
  opts: ProviderStartOptions,
  model: string | undefined,
  effort: ClaudeEffort | undefined,
  projectSettings: boolean
): Promise<boolean> {
  if (s.dead || opts.signal.aborted) return false
  if (s.model !== model) {
    // Live reset ignores project/local settings.model and ANTHROPIC_MODEL; respawn when those sources are active.
    if (model === undefined && (projectSettings || !!opts.env.ANTHROPIC_MODEL)) return false
    if (typeof s.q.setModel !== 'function') return false
    if (!await raceControl(Promise.resolve(s.q.setModel(model)), opts.signal) || s.dead) return false
    s.model = model
  }
  if (s.effort !== effort) {
    // Live reset ignores project/local settings.effortLevel and CLAUDE_CODE_EFFORT_LEVEL; respawn when those sources are active.
    if (effort === undefined && (projectSettings || !!opts.env.CLAUDE_CODE_EFFORT_LEVEL)) return false
    if (typeof s.q.applyFlagSettings !== 'function') return false
    if (!await raceControl(Promise.resolve(s.q.applyFlagSettings({ effortLevel: effort ?? null })), opts.signal) || s.dead) return false
    s.effort = effort
  }
  return true
}

/** Full fresh-spawn compatibility key for a pre-warmed standby: includes binary, systemPrompt (SOUL/skills/memory/timezone), and all spawn inputs. */
function standbySignature(opts: Pick<ProviderStartOptions, 'cwd' | 'context' | 'mcpServers' | 'env' | 'harnessOnly'>, model: string | undefined, effort: ClaudeEffort | undefined): string {
  const promptHash = createHash('sha256').update(systemPrompt(opts.context, opts.cwd, cfg().timezone)).digest('hex')
  return JSON.stringify({
    bin: claudeBinary(opts.env.PATH),
    model: model ?? null,
    effort: effort ?? null,
    cwd: opts.cwd,
    harnessOnly: !!opts.harnessOnly,
    mcp: Object.entries(opts.mcpServers).sort(([a], [b]) => a.localeCompare(b)),
    projectSettings: !!cfg().providers.claude.loadProjectSettings,
    env: Object.fromEntries(Object.entries(opts.env).filter(([key]) => key !== 'JARVIS_RUN_ID' && key !== 'JARVIS_RUN_TOKEN').sort(([a], [b]) => a.localeCompare(b))),
    promptHash
  })
}

interface ClaudeStandby {
  session: Session
  signature: string
  idle: NodeJS.Timeout
  memCheck: NodeJS.Timeout
}

interface ClaudeStandbyRecipe {
  cwd: string
  context: string
  mcpServers: Record<string, McpServerEntry>
  env: Record<string, string>
  harnessOnly: boolean
  model: string | undefined
  effort: ClaudeEffort | undefined
  signature: string
  sessionSig: string
  seenAt: number
}

let standby: ClaudeStandby | null = null
let lastStandbyRecipe: ClaudeStandbyRecipe | null = null
let standbyReplenishTimer: NodeJS.Timeout | undefined
let activeRuns = 0

function clearStandby(): void {
  const entry = standby
  if (!entry) return
  standby = null
  clearTimeout(entry.idle)
  clearInterval(entry.memCheck)
  discardSession(entry.session)
}

function invalidateStandby(): void {
  clearTimeout(standbyReplenishTimer)
  standbyReplenishTimer = undefined
  lastStandbyRecipe = null
  clearStandby()
}

function watchStandby(entry: ClaudeStandby): void {
  const s = entry.session
  void pull(s).then((step) => {
    if (standby !== entry) return
    if (step.done) {
      s.dead = true
      clearStandby()
      return
    }
    const msg = step.value
    if (msg.type === 'system' && msg.subtype === 'init') {
      if (!SUBSCRIPTION_KEY_SOURCES.has(msg.apiKeySource)) {
        s.dead = true
        clearStandby()
        return
      }
      s.bufferedInit = msg
      s.next = null
      watchStandby(entry)
    }
  }, () => {
    s.dead = true
    if (standby === entry) clearStandby()
  })
}

async function spawnStandby(recipe: ClaudeStandbyRecipe): Promise<void> {
  if (standby || activeRuns > 0 || cfg().standbyPool === false || isMemoryUnderPressure()) return
  try {
    const s = await spawn({
      cwd: recipe.cwd,
      context: recipe.context,
      mcpServers: recipe.mcpServers,
      env: stripRunEnv(recipe.env),
      harnessOnly: recipe.harnessOnly
    }, recipe.model, recipe.effort, recipe.sessionSig)
    // Re-check after async SDK load: a run may have started or config changed in between.
    if (standby || activeRuns > 0 || cfg().standbyPool === false || isMemoryUnderPressure() || lastStandbyRecipe?.signature !== recipe.signature) {
      discardSession(s)
      return
    }
    const entry: ClaudeStandby = {
      session: s,
      signature: recipe.signature,
      idle: setTimeout(() => { if (standby === entry) clearStandby() }, standbyIdleMs()),
      memCheck: setInterval(() => {
        if (standby !== entry) return
        if (s.dead || cfg().standbyPool === false || isMemoryUnderPressure()) clearStandby()
      }, standbyMemoryCheckMs())
    }
    entry.idle.unref()
    entry.memCheck.unref()
    standby = entry
    watchStandby(entry)
  } catch {
    // Background replenish failure is non-fatal; the next real run cold-spawns normally.
  }
}

function scheduleStandbyReplenish(): void {
  clearTimeout(standbyReplenishTimer)
  standbyReplenishTimer = undefined
  if (activeRuns > 0 || standby || cfg().standbyPool === false) return
  const recipe = lastStandbyRecipe
  if (!recipe || Date.now() - recipe.seenAt > standbyRecipeTtlMs()) return
  if (isMemoryUnderPressure()) return
  standbyReplenishTimer = setTimeout(() => {
    standbyReplenishTimer = undefined
    if (activeRuns > 0 || standby || cfg().standbyPool === false) return
    const current = lastStandbyRecipe
    if (!current || Date.now() - current.seenAt > standbyRecipeTtlMs()) return
    if (isMemoryUnderPressure()) return
    void spawnStandby(current)
  }, standbyReplenishDelayMs())
  standbyReplenishTimer.unref()
}

type SpawnInput = Pick<ProviderStartOptions, 'cwd' | 'context' | 'mcpServers' | 'env' | 'harnessOnly'> & Partial<Pick<ProviderStartOptions, 'runId' | 'resume' | 'fork' | 'outputSchema'>>

async function spawn(opts: SpawnInput, model: string | undefined, effort: ClaudeEffort | undefined, signature: string): Promise<Session> {
  const sdk = await loadClaudeSdk()
  const c = cfg().providers.claude
  const settingSources: Options['settingSources'] = c.loadProjectSettings && !isHome(opts.cwd) ? ['project', 'local'] : []
  const sdkMcp = toSdkMcp(opts.mcpServers)
  const prompt = systemPrompt(opts.context, opts.cwd, cfg().timezone)

  const abort = new AbortController()
  // Hooks are created once per process but delegate to the checked-out run's hooks, so a reused session's
  // tool gate, harness run id and notices always belong to the run in flight.
  const holder: { s: Session | null } = { s: null }
  const preToolUse: HookCallback = async (input, _id, { signal }) => {
    holder.s?.hooks?.alive?.()
    if (input.hook_event_name !== 'PreToolUse') return {}
    const hooks = holder.s?.hooks
    const decision = hooks ? await hooks.gate(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, signal) : { allow: false as const, message: 'No run holds this session.' }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision.allow ? 'allow' : 'deny',
        permissionDecisionReason: decision.allow ? 'Allowed by Jarvis run contract' : decision.message
      }
    }
  }
  const postToolUse: HookCallback = async (input) => {
    const notices = input.hook_event_name === 'PostToolUse' ? holder.s?.hooks?.notices?.() : undefined
    return notices?.length ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notices.join('\n') } } : {}
  }
  const options: Options = {
    cwd: opts.cwd,
    model,
    effort,
    resume: opts.resume ?? undefined,
    forkSession: opts.fork && opts.resume ? true : undefined,
    abortController: abort,
    env: opts.env,
    pathToClaudeCodeExecutable: claudeBinary({ path: opts.env.PATH, verify: true }) ?? undefined,
    // Jarvis's own prompt only: the claude_code preset added ~15k tokens of coding-agent instructions to every run.
    systemPrompt: prompt,
    settingSources,
    mcpServers: { ...sdkMcp, harness: harnessServer(sdk, holder) },
    strictMcpConfig: true,
    ...(opts.outputSchema ? { outputFormat: { type: 'json_schema' as const, schema: opts.outputSchema } } : {}),
    ...(opts.harnessOnly ? { tools: [] } : {}),
    includePartialMessages: true,
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    hooks: { PreToolUse: [{ hooks: [preToolUse], timeout: 60 }], PostToolUse: [{ hooks: [postToolUse] }] },
    canUseTool: async () => ({ behavior: 'allow' })
  }
  const input = new AsyncQueue<SDKUserMessage>()
  const q = sdk.query({ prompt: input, options })
  const s: Session = {
    sessionId: opts.resume && !opts.fork ? opts.resume : '',
    mcpRunId: opts.runId ?? '',
    mcpRetained: false,
    q, it: q[Symbol.asyncIterator](), input, abort,
    next: null, dead: false, hooks: null, signature, model, effort
  }
  holder.s = s
  return s
}

export const claudeProvider: Provider = {
  id: 'claude',

  discard(sessionId: string): void {
    const s = warm.get(sessionId)
    if (s) discardSession(s)
  },

  invalidateStandby,

  async *run(opts: ProviderStartOptions): AsyncGenerator<ProviderEvent> {
    const c = cfg().providers.claude
    const model = opts.model || undefined
    // Codex-only levels use the CLI default for captured runs; uncaptured callers retain the Settings fallback.
    const effort = (opts.effort && CLAUDE_EFFORTS.has(opts.effort) ? opts.effort as ClaudeEffort : undefined) ?? (opts.defaultsResolved ? undefined : c.effort)
    const signature = sessionSignature(opts)
    const projectSettings = !!c.loadProjectSettings && !isHome(opts.cwd)
    const standbySig = standbySignature(opts, model, effort)
    // Structured-output and harness-only maintenance turns get their own process and never occupy warm pool slots.
    const reusable = !opts.outputSchema && !opts.harnessOnly
    const standbyEligible = reusable && !opts.resume && !opts.fork && !Object.values(opts.mcpServers).some(s => s.headers?.['X-Jarvis-Run-Id'])
    const standbyEnabled = cfg().standbyPool !== false

    activeRuns++
    clearTimeout(standbyReplenishTimer)
    standbyReplenishTimer = undefined
    if (!standbyEnabled) clearStandby()

    let s: Session | undefined
    let reused = false
    let fromStandby = false
    if (reusable && opts.resume && !opts.fork) {
      const parked = warm.get(opts.resume)
      if (parked) {
        warm.delete(opts.resume)
        if (parked.idle) clearTimeout(parked.idle)
        if (!parked.dead && parked.signature === signature && await applyTurnSettings(parked, opts, model, effort, projectSettings)) {
          s = parked
          reused = true
        } else {
          discardSession(parked)
        }
      }
    } else if (standbyEligible && standbyEnabled && standby) {
      // Atomically pop the single standby slot before any await so concurrent runs never double-claim.
      const candidate = standby
      standby = null
      clearTimeout(candidate.idle)
      clearInterval(candidate.memCheck)
      if (!candidate.session.dead && candidate.signature === standbySig) {
        s = candidate.session
        s.signature = signature
        fromStandby = true
      } else {
        discardSession(candidate.session)
      }
    }
    const started = performance.now()
    let retryCold = false
    try {
      s ??= await spawn(opts, model, effort, signature)
    } catch (err) {
      activeRuns = Math.max(0, activeRuns - 1)
      if (activeRuns === 0) scheduleStandbyReplenish()
      throw err
    }
    const warmHit = reused || fromStandby
    opts.timing?.({ warmHit, ...(warmHit ? { spawnMs: 0 } : {}) })
    s.hooks = { runId: opts.runId, gate: opts.gate, alive: opts.alive, notices: opts.notices }

    let stopping = false
    const onAbort = () => {
      if (stopping) return
      stopping = true
      // A cancelled turn's session is never reused: interrupt the turn and close the process once it winds down.
      s.dead = true
      void opts.steering.close()
      // Stop the turn without killing the process; tool calls after this are denied by the run's gate anyway.
      try { void Promise.resolve(s.q.interrupt()).catch(() => undefined) } catch { /* not started yet */ }
      s.input.end()
      setTimeout(() => s.abort.abort(), CANCEL_GRACE_MS).unref()
    }
    // Cancelled before anything was sent: there is no turn to interrupt.
    if (opts.signal.aborted) { s.dead = true; s.abort.abort() }
    else opts.signal.addEventListener('abort', onAbort, { once: true })
    try {
      let yielded = false
      for await (const ev of turn(s, opts, reused, fromStandby, started)) {
        yielded = true
        yield ev
      }
      if (fromStandby && !yielded && s.dead && !opts.signal.aborted) {
        retryCold = true
      }
    } catch (err) {
      s.dead = true
      throw err
    } finally {
      if (!retryCold) void opts.steering.close()
      opts.signal.removeEventListener('abort', onAbort)
      s.hooks = null
      if (s.abort.signal.aborted) { s.input.end(); s.q.close(); releaseMcp(s) }
      else if (!s.dead && reusable && opts.keepWarm !== false) park(s)
      else closeGracefully(s)
      activeRuns = Math.max(0, activeRuns - 1)
      if (standbyEligible && !opts.signal.aborted && !retryCold) {
        lastStandbyRecipe = {
          cwd: opts.cwd,
          context: opts.context,
          mcpServers: structuredClone(opts.mcpServers),
          env: stripRunEnv(opts.env),
          harnessOnly: !!opts.harnessOnly,
          model,
          effort,
          signature: standbySig,
          sessionSig: signature,
          seenAt: Date.now()
        }
      }
      if (activeRuns === 0 && !retryCold) scheduleStandbyReplenish()
    }
    if (retryCold) {
      yield* claudeProvider.run(opts)
    }
  }
}

async function* turn(s: Session, opts: ProviderStartOptions, reused: boolean, fromStandby: boolean, started: number): AsyncGenerator<ProviderEvent> {
  const pending = new Set<string>()
  const enqueue = (text: string) => {
    const uuid = randomUUID()
    pending.add(uuid)
    s.input.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: s.sessionId, uuid, priority: 'now' })
  }
  enqueue(codingTaskPrompt(opts.prompt, opts.harnessOnly))
  let steeringRegistered = false
  const registerSteering = () => {
    if (steeringRegistered) return
    steeringRegistered = true
    opts.steering.register(async (text) => {
      if (stoppingSession(s) || s.abort.signal.aborted) throw new Error('Run was cancelled')
      enqueue(text)
    })
  }
  // Defer steering registration on a claimed standby until it proves alive so a dead-standby cold retry never drops queued follow-ups.
  if (!fromStandby) registerSteering()
  // A reused session has no init message; it announces on its first live message instead, so a parked session
  // that turns out dead yields no session event and the engine retries fresh (resumed && !sawSession).
  let announced = false
  const announce = function* (data: Record<string, unknown>): Generator<ProviderEvent> {
    if (announced) return
    announced = true
    registerSteering()
    yield { type: 'session', sessionId: s.sessionId }
    yield { type: 'system', data }
  }
  // A result that arrived while a follow-up was still unaccounted for; released if no further turn starts.
  let held: ProviderEvent | null = null
  let assistantError: string | undefined
  /** Prompt size of the latest top-level model call: what the next turn has to carry. */
  let contextTokens: number | undefined
  for (;;) {
    let msg: SDKMessage
    if (s.bufferedInit) {
      msg = s.bufferedInit
      s.bufferedInit = null
    } else {
      const step: IteratorResult<SDKMessage> | typeof IDLE = held ? await raceIdle(pull(s), FOLLOW_UP_IDLE_MS) : await pull(s)
      if (step === IDLE) break
      s.next = null
      if (step.done) { s.dead = true; break }
      msg = step.value
    }
    opts.alive?.()
    if (reused && !announced) yield* announce({ warmSession: true })
    // Anything after a held result means the SDK started another turn for the follow-up.
    if (held && msg.type !== 'result') held = null
    if (msg.type === 'system' && msg.subtype === 'init') {
      if (!SUBSCRIPTION_KEY_SOURCES.has(msg.apiKeySource)) {
        s.dead = true
        s.abort.abort()
        throw new BillingViolation(`Claude Code is using "${msg.apiKeySource}" credentials, which bill the API. Only a Claude subscription login is allowed.`)
      }
      const readyMs = Math.round(performance.now() - started)
      opts.timing?.({ spawnMs: readyMs, ...(msg.mcp_servers.length ? { mcpReadyMs: readyMs } : {}) })
      s.sessionId = msg.session_id
      yield* announce({ model: msg.model, tools: msg.tools.length, mcpTools: msg.tools.filter((t) => t.startsWith('mcp__')), mcp: msg.mcp_servers, cwd: msg.cwd, version: msg.claude_code_version, auth: msg.apiKeySource })
      continue
    }
    switch (msg.type) {
      case 'stream_event': {
        const ev = msg.event
        if (msg.parent_tool_use_id === null && ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') yield { type: 'delta', text: ev.delta.text }
        break
      }
      case 'assistant': {
        const u = msg.parent_tool_use_id === null ? msg.message.usage : undefined
        if (u) contextTokens = u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
        if (msg.error) assistantError = [msg.error, ...msg.message.content.filter((b) => b.type === 'text').map((b) => b.text)].join(': ')
        for (const block of msg.message.content) {
          if (block.type === 'text' && block.text.trim()) yield { type: 'text', text: block.text }
          else if (block.type === 'thinking' && block.thinking) yield { type: 'thinking', text: block.thinking }
          else if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
            yield { type: 'tool_call', id: block.id, name: block.name, input: block.input }
          } else if (block.type.endsWith('_tool_result') && 'tool_use_id' in block) {
            // Server-side tools (web search, MCP connectors) return in the assistant message, not as a user tool_result.
            // A failed search reports itself as content of type "…_error" rather than with is_error.
            const failed = ('is_error' in block && !!block.is_error) || /_error$/.test(String((block.content as { type?: unknown } | null)?.type ?? ''))
            yield { type: 'tool_result', id: block.tool_use_id, output: stringifyOutput(block.content, 20_000), isError: failed }
          }
        }
        break
      }
      case 'user': {
        const content = msg.message.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (typeof block === 'object' && block.type === 'tool_result') {
              yield { type: 'tool_result', id: block.tool_use_id, output: stringifyOutput(block.content, 20_000), isError: !!block.is_error }
            }
          }
        }
        break
      }
      case 'result': {
        if (msg.session_id) s.sessionId = msg.session_id
        const consumed = msg.user_message_uuids ?? (msg.user_message_uuid ? [msg.user_message_uuid] : [])
        if (consumed.length) for (const id of consumed) pending.delete(id)
        else pending.delete(pending.values().next().value!)
        const usage = msg.usage
        yield {
          type: 'usage',
          usage: {
            inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
            outputTokens: usage.output_tokens,
            cachedInputTokens: usage.cache_read_input_tokens ?? 0,
            ...(contextTokens ? { contextTokens } : {}),
            turns: msg.num_turns
          }
        }
        const ok = msg.subtype === 'success' && !msg.is_error
        if (!ok) s.dead = true
        const result: ProviderEvent = msg.subtype === 'success'
          ? { type: 'result', text: opts.outputSchema && msg.structured_output !== undefined ? JSON.stringify(msg.structured_output) : msg.result, isError: msg.is_error, error: msg.is_error ? [assistantError, msg.result].filter(Boolean).join(': ') : undefined }
          : { type: 'result', text: '', isError: true, error: [msg.subtype, ...(msg.errors ?? []), assistantError].filter(Boolean).join(': ') }
        // A steering message can be consumed in this turn or in the following turn.
        // Keep the input stream alive until every accepted prompt has a result.
        if (ok && pending.size) {
          held = result
          break
        }
        await opts.steering.close()
        yield result
        return
      }
    }
  }
  // The stream ended, or no further turn started for a follow-up the SDK folded into the last one.
  if (!(fromStandby && !announced && s.dead && !opts.signal.aborted)) await opts.steering.close()
  if (held) yield held
}

/** The abort path marks the session dead; the steering callback checks it without holding its own flag. */
function stoppingSession(s: Session): boolean {
  return s.dead
}
