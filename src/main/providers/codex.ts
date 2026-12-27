import { isMissingCodexThread } from './failures'
import { isDeepStrictEqual } from 'node:util'
import type { McpServerEntry } from '@shared/types'
import { codexBinary } from '../auth'
import { cfg } from '../config'
import { releaseWarmRunSessions, retainRunSessions } from '../mcp-share'
import { SteeringClosedError } from './steering'
import { CodexRpc } from './codex-rpc'
import { HARNESS_TOOL_DEFS } from '../../shared/harness-tool-contract'
import { isMemoryUnderPressure, standbyIdleMs, standbyMemoryCheckMs, standbyRecipeTtlMs, standbyReplenishDelayMs, stripRunEnv } from './standby'
import { BillingViolation, CODE_REPOSITORY_POLICY, codingTaskPrompt, stringifyOutput, systemPrompt, type Provider, type ProviderEvent, type ProviderStartOptions } from './types'

const mcpKey = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, '_')

function toCodexMcp(servers: Record<string, McpServerEntry>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, s] of Object.entries(servers)) {
    const key = mcpKey(name)
    if (s.command) out[key] = { command: s.command, args: s.args ?? [], ...(s.env ? { env: s.env } : {}) }
    else if (s.url) out[key] = { url: s.url, ...(s.headers ? { http_headers: s.headers } : {}) }
  }
  return out
}

function itemToEvents(item: Record<string, any> | undefined, completed: boolean): ProviderEvent[] {
  switch (item?.type) {
    case 'agentMessage': return completed && item.text?.trim() ? [{ type: 'text', text: item.text }] : []
    case 'reasoning': return completed ? [{ type: 'thinking', text: [...(item.summary ?? []), ...(item.content ?? [])].join('\n') }] : []
    case 'commandExecution': return completed
      ? [{ type: 'tool_result', id: item.id, output: (item.aggregatedOutput ?? '').slice(-20_000), isError: item.status === 'failed' || (item.exitCode ?? 0) !== 0 }]
      : [{ type: 'tool_call', id: item.id, name: 'shell', input: { command: item.command } }]
    case 'fileChange': return completed ? [
      { type: 'tool_call', id: item.id, name: 'apply_patch', input: { changes: item.changes } },
      { type: 'tool_result', id: item.id, output: stringifyOutput(item.changes, 20_000), isError: item.status === 'failed' }
    ] : []
    case 'mcpToolCall': return completed
      ? [{ type: 'tool_result', id: item.id, output: item.error?.message?.slice(0, 20_000) ?? stringifyOutput(item.result?.content ?? '', 20_000), isError: item.status === 'failed' }]
      : [{ type: 'tool_call', id: item.id, name: `mcp__${item.server}__${item.tool}`, input: item.arguments }]
    // Completing it like any other call keeps the search from showing as forever pending (and from pausing the stall watch).
    case 'webSearch': return completed
      ? [{ type: 'tool_result', id: item.id, output: item.query ? `Searched: ${item.query}` : '', isError: false }]
      : [{ type: 'tool_call', id: item.id, name: 'web_search', input: { query: item.query } }]
    default: return []
  }
}

interface HarnessAuth { runId: string; token: string }
interface WarmSession { rpc: CodexRpc; signature: string; idle: NodeJS.Timeout; harnessAuth?: HarnessAuth; mcpRunId: string }
/** Parked sessions beyond this many close least-recently-used first (matches Claude's warm pool). */
const WARM_POOL_MAX = 6
const HARNESS_RUN_ENV = new Set(['JARVIS_RUN_ID', 'JARVIS_RUN_TOKEN'])
const PROCESS_RUN_ENV = new Set(['JARVIS_RUN_ID'])
const MCP_RUN_HEADERS = new Set(['X-Jarvis-Run-Id'])

function sortEnv(env: Record<string, string>, omit?: ReadonlySet<string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env)
      .filter(([key]) => !omit?.has(key))
      .sort(([a], [b]) => a.localeCompare(b))
  )
}

function normalizeMcpForSignature(servers: Record<string, McpServerEntry>): [string, McpServerEntry][] {
  return Object.entries(servers)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, s]) => {
      let next = s
      if (next.env) next = { ...next, env: sortEnv(next.env, name === 'harness' ? HARNESS_RUN_ENV : undefined) }
      if (next.headers && 'X-Jarvis-Run-Id' in next.headers) next = { ...next, headers: sortEnv(next.headers, MCP_RUN_HEADERS) }
      return [name, next]
    })
}

function sessionSignature(opts: ProviderStartOptions, bin: string): string {
  return JSON.stringify({
    bin,
    cwd: opts.cwd,
    env: sortEnv(opts.env, PROCESS_RUN_ENV),
    mcp: normalizeMcpForSignature(opts.mcpServers),
    standalone: !!opts.standalone,
    harnessOnly: !!opts.harnessOnly,
    model: opts.model ?? null,
    context: opts.context,
    timezone: cfg().timezone ?? null
  })
}

const warm = new Map<string, WarmSession>()
function discard(sessionId: string): void {
  const session = warm.get(sessionId)
  if (!session) return
  warm.delete(sessionId)
  clearTimeout(session.idle)
  session.rpc.close()
  releaseWarmRunSessions(session.mcpRunId)
}

interface CodexStandby {
  rpc: CodexRpc
  signature: string
  ready: Promise<boolean>
  idle: NodeJS.Timeout
  memCheck: NodeJS.Timeout
}

interface CodexStandbyRecipe {
  bin: string
  cwd: string
  env: Record<string, string>
  signature: string
  seenAt: number
}

let standby: CodexStandby | null = null
let lastStandbyRecipe: CodexStandbyRecipe | null = null
let standbyReplenishTimer: NodeJS.Timeout | undefined
let activeRuns = 0

function standbySignature(opts: ProviderStartOptions, bin: string): string {
  return JSON.stringify({
    bin,
    cwd: opts.cwd,
    env: sortEnv(opts.env, HARNESS_RUN_ENV),
    standalone: !!opts.standalone
  })
}

function clearStandby(): void {
  const s = standby
  if (!s) return
  standby = null
  clearTimeout(s.idle)
  clearInterval(s.memCheck)
  s.rpc.close()
}

function invalidateStandby(): void {
  clearTimeout(standbyReplenishTimer)
  standbyReplenishTimer = undefined
  lastStandbyRecipe = null
  clearStandby()
}

function spawnStandby(recipe: CodexStandbyRecipe): void {
  if (standby || activeRuns > 0 || cfg().standbyPool === false || isMemoryUnderPressure()) return
  if (codexBinary({ path: recipe.env.PATH, verify: true }) !== recipe.bin) return
  const rpc = new CodexRpc(recipe.bin, stripRunEnv(recipe.env), recipe.cwd)
  const entry: CodexStandby = {
    rpc,
    signature: recipe.signature,
    ready: Promise.resolve(false),
    idle: setTimeout(() => { if (standby === entry) clearStandby() }, standbyIdleMs()),
    memCheck: setInterval(() => {
      if (standby !== entry) return
      if (rpc.isClosed || cfg().standbyPool === false || isMemoryUnderPressure()) clearStandby()
    }, standbyMemoryCheckMs())
  }
  entry.idle.unref()
  entry.memCheck.unref()
  standby = entry
  // Pre-warm only process boot, JSON-RPC handshake, and auth check — never thread/start or any run's harness token.
  entry.ready = (async () => {
    try {
      await rpc.request('initialize', { clientInfo: { name: 'jarvis', title: 'Jarvis', version: '0.1.0' } })
      rpc.notify('initialized', {})
      const auth = await rpc.request('account/read', { refreshToken: false })
      if (auth.account?.type !== 'chatgpt') {
        if (standby === entry) clearStandby()
        else rpc.close()
        return false
      }
      if (rpc.isClosed) {
        if (standby === entry) clearStandby()
        return false
      }
      return true
    } catch {
      if (standby === entry) clearStandby()
      else rpc.close()
      return false
    }
  })()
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
    spawnStandby(current)
  }, standbyReplenishDelayMs())
  standbyReplenishTimer.unref()
}

function waitStandbyReady(ready: Promise<boolean>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => resolve(false)
    signal.addEventListener('abort', onAbort, { once: true })
    void ready.then(
      (ok) => { signal.removeEventListener('abort', onAbort); resolve(ok) },
      () => { signal.removeEventListener('abort', onAbort); resolve(false) }
    )
  })
}

export const codexProvider: Provider = {
  id: 'codex',
  discard,
  invalidateStandby,
  async *run(opts: ProviderStartOptions): AsyncGenerator<ProviderEvent> {
    const started = performance.now()
    let bin = codexBinary(opts.env.PATH)
    if (!bin) throw new Error('Codex CLI not found')
    opts.signal.throwIfAborted()
    activeRuns++
    clearTimeout(standbyReplenishTimer)
    standbyReplenishTimer = undefined
    const standbyEnabled = cfg().standbyPool !== false
    if (!standbyEnabled) clearStandby()
    let signature = sessionSignature(opts, bin)
    let standbySig = standbySignature(opts, bin)
    const standbyEligible = !opts.resume && !opts.fork && !opts.outputSchema && !opts.standalone
    const harnessEnv = opts.mcpServers.harness?.env
    const ownHarnessAuth: HarnessAuth | undefined = harnessEnv?.JARVIS_RUN_ID && harnessEnv?.JARVIS_RUN_TOKEN
      ? { runId: harnessEnv.JARVIS_RUN_ID, token: harnessEnv.JARVIS_RUN_TOKEN }
      : undefined
    const canReuseHarness = (p: WarmSession): boolean => {
      if (!p.harnessAuth || !ownHarnessAuth) return !p.harnessAuth && !ownHarnessAuth
      if (p.harnessAuth.runId === ownHarnessAuth.runId && p.harnessAuth.token === ownHarnessAuth.token) return true
      return !!opts.bindHarnessCapability
    }
    const warmEnabled = cfg().providers.codex.warmSessions !== false
    const parked = opts.resume && !opts.fork ? warm.get(opts.resume) : undefined
    let rpc: CodexRpc | undefined
    let reused = false
    let mcpRunId = opts.runId
    let fromStandby = false
    let harnessAuth: HarnessAuth | undefined = ownHarnessAuth
    let unbindHarness: (() => void) | undefined
    const releaseHarness = () => { unbindHarness?.(); unbindHarness = undefined }
    if (warmEnabled && parked && !parked.rpc.isClosed && parked.signature === signature && canReuseHarness(parked)) {
      const needsRebind = !!(parked.harnessAuth && (!ownHarnessAuth || parked.harnessAuth.runId !== ownHarnessAuth.runId || parked.harnessAuth.token !== ownHarnessAuth.token))
      const bound = needsRebind ? opts.bindHarnessCapability?.(parked.harnessAuth!.runId, parked.harnessAuth!.token) : undefined
      if (!needsRebind || bound) {
        warm.delete(opts.resume!)
        clearTimeout(parked.idle)
        rpc = parked.rpc
        reused = true
        mcpRunId = parked.mcpRunId
        harnessAuth = parked.harnessAuth
        unbindHarness = bound ?? undefined
      }
    }
    if (!rpc) {
      if (parked) discard(opts.resume!)
      if (standbyEnabled && standbyEligible && standby) {
        // Atomically pop the single standby slot before any await so concurrent runs never double-claim.
        const candidate = standby
        standby = null
        clearTimeout(candidate.idle)
        clearInterval(candidate.memCheck)
        if (candidate.signature === standbySig && !candidate.rpc.isClosed) {
          const ok = await waitStandbyReady(candidate.ready, opts.signal)
          if (ok && !candidate.rpc.isClosed && !opts.signal.aborted) {
            rpc = candidate.rpc
            fromStandby = true
          } else {
            candidate.rpc.close()
          }
        } else {
          candidate.rpc.close()
        }
      }
      if (!rpc) {
        if (opts.signal.aborted) {
          activeRuns = Math.max(0, activeRuns - 1)
          opts.signal.throwIfAborted()
        }
        const spawnBin = codexBinary({ path: opts.env.PATH, verify: true })
        if (!spawnBin) {
          activeRuns = Math.max(0, activeRuns - 1)
          throw new Error('Codex CLI not found')
        }
        if (spawnBin !== bin) {
          bin = spawnBin
          signature = sessionSignature(opts, bin)
          standbySig = standbySignature(opts, bin)
        }
        rpc = new CodexRpc(bin, opts.env, opts.cwd)
      }
    }
    const idleMinutes = opts.standalone ? 10 : 30
    let completed = false
    let retryCold = false
    let replyTimer: NodeJS.Timeout | undefined
    let replyExpired = false
    const clearReplyTimer = () => { clearTimeout(replyTimer); replyTimer = undefined }
    const sandbox = opts.harnessOnly ? 'read-only' : 'danger-full-access'
    const harnessApprovals = !!opts.harnessOnly && !!opts.mcpServers.harness
    const decide = (allowed: boolean) => ({ decision: opts.signal.aborted ? 'cancel' : allowed ? 'accept' : 'decline' })
    const mcpCalls = new Map<string, { server: string; tool: string; input: Record<string, unknown>; threadId: string; turnId: string }>()
    const reportRequest = (method: string, reason: string) => rpc.events.push({ method: 'jarvis/serverRequest', params: { method, reason } })
    let sawNativeRateLimits = false
    rpc.onNotification = (msg) => {
      opts.alive?.()
      if (msg.method === 'account/rateLimits/updated') sawNativeRateLimits = true
      const ownTurn = (!msg.params?.threadId || msg.params.threadId === threadId) && (!msg.params?.turnId || msg.params.turnId === turnId)
      if (ownTurn && (msg.method === 'item/started' || msg.method.endsWith('/delta'))) clearReplyTimer()
      const item = msg.params?.item
      if (msg.method === 'item/completed') {
        mcpCalls.delete(item?.id)
        return
      }
      if (msg.method !== 'item/started') return
      if (item?.type === 'mcpToolCall') {
        mcpCalls.set(item.id, { server: item.server, tool: item.tool, input: item.arguments ?? {}, threadId: msg.params.threadId, turnId: msg.params.turnId })
        return
      }
    }
    // MCP approvals are empty forms tagged by Codex. Ordinary forms and URL flows need user input,
    // and must never be mistaken for permission to execute a tool. Never persist a Codex approval.
    rpc.onRequest = async (method, p) => {
      if (method === 'mcpServer/elicitation/request') {
        const reply = (allow: boolean) => ({ action: opts.signal.aborted ? 'cancel' : allow ? 'accept' : 'decline', content: null, _meta: null })
        if (opts.signal.aborted) return reply(false)
        try {
          const schema = p.requestedSchema
          const meta = p._meta
          const input = meta?.tool_params ?? {}
          if (p.mode !== 'form' || meta?.codex_approval_kind !== 'mcp_tool_call' || meta.codex_requires_user_input ||
              schema?.type !== 'object' || !schema.properties || Object.keys(schema.properties).length || schema.required?.length ||
              !input || typeof input !== 'object' || Array.isArray(input)) {
            reportRequest(method, 'Declined elicitation requiring unsupported user input')
            return reply(false)
          }
          // 0.160 does not include the tool name in approval metadata. Correlate the item/started
          // notification and exact arguments; ambiguous calls fail closed rather than gate the wrong tool.
          const calls = [...mcpCalls.values()].filter(c => c.server === p.serverName && c.threadId === p.threadId &&
            (!p.turnId || c.turnId === p.turnId) && isDeepStrictEqual(c.input, input))
          const tools = new Set(calls.map(c => c.tool))
          if (tools.size !== 1) {
            reportRequest(method, 'Declined MCP approval without an unambiguous active tool call')
            return reply(false)
          }
          const tool = calls[0].tool
          // The harness control socket authenticates the run and gates each operation itself.
          if (p.serverName === 'harness' && opts.mcpServers.harness) return reply(true)
          return reply((await opts.gate(`mcp__${p.serverName}__${tool}`, input, opts.signal)).allow)
        } catch {
          reportRequest(method, 'Declined MCP request after a run-gate error')
          return reply(false)
        }
      }
      if (method === 'item/permissions/requestApproval') {
        reportRequest(method, 'Declined additional sandbox permissions')
        return { permissions: {}, scope: 'turn' }
      }
      if (method === 'item/tool/requestUserInput') {
        reportRequest(method, 'User input requests are not supported by Jarvis')
        return { answers: {} }
      }
      if (method !== 'item/commandExecution/requestApproval' && method !== 'item/fileChange/requestApproval') {
        reportRequest(method, 'Server request is not supported by Jarvis')
        return undefined
      }
      // Foreground runs never ask; handle older CLI requests without opening a permission UI.
      return decide(!opts.harnessOnly)
    }
    let threadId: string | null = null
    let turnId: string | null = null
    const onAbort = () => {
      releaseHarness()
      void opts.steering.close()
      if (threadId && turnId) {
        const kill = setTimeout(() => rpc.close(), 3000)
        kill.unref()
        void rpc.request('turn/interrupt', { threadId, turnId }).catch(() => undefined).finally(() => { clearTimeout(kill); rpc.close() })
      } else rpc.close()
    }
    opts.signal.addEventListener('abort', onAbort, { once: true })
    const replyWatch = setInterval(() => {
      if (!replyTimer || opts.signal.aborted) return
      // A final answer awaiting its completion frame is idle, not a stalled task to retry.
      opts.alive?.()
    }, 30_000)
    replyWatch.unref()
    let turnDone = false
    let emittedRateLimits = false
    let pendingRateLimits: Record<string, unknown> | null = null
    let rateLimitsPromise: Promise<Record<string, unknown> | null> | null = null
    const fetchRateLimits = () => {
      rateLimitsPromise = rpc.request('account/rateLimits/read', {})
        .then((limits) => {
          // Drop stale snapshot if a native account/rateLimits/updated frame already arrived so an older read cannot clear a newer cooldown.
          if (sawNativeRateLimits || !limits || rpc.isClosed) return null
          const snapshot = limits as Record<string, unknown>
          if (!turnDone) pendingRateLimits = snapshot
          return snapshot
        })
        .catch(() => null)
    }
    const waitRateLimits = (p: Promise<Record<string, unknown> | null>, signal: AbortSignal): Promise<Record<string, unknown> | null> => {
      if (signal.aborted) return Promise.resolve(null)
      return new Promise((resolve) => {
        const done = (v: Record<string, unknown> | null) => {
          clearTimeout(t)
          signal.removeEventListener('abort', onAbort)
          resolve(v)
        }
        const onAbort = () => done(null)
        const t = setTimeout(() => done(null), 2_000)
        t.unref()
        signal.addEventListener('abort', onAbort, { once: true })
        void p.then(done, () => done(null))
      })
    }
    runBody: try {
      if (!reused && !fromStandby) {
        await rpc.request('initialize', { clientInfo: { name: 'jarvis', title: 'Jarvis', version: '0.1.0' } })
        rpc.notify('initialized', {})
      }
      const warmHit = reused || fromStandby
      opts.timing?.({ warmHit, spawnMs: warmHit ? 0 : Math.round(performance.now() - started) })
      if (!reused && !fromStandby) {
        const auth = await rpc.request('account/read', { refreshToken: false })
        if (auth.account?.type !== 'chatgpt') throw new BillingViolation('Codex app-server requires a ChatGPT subscription login')
        // Fire without awaiting: rate limits also stream via account/rateLimits/updated and must not block thread/start.
        fetchRateLimits()
      } else if (fromStandby) {
        fetchRateLimits()
      }
      const c = cfg().providers.codex
      const model = opts.model || undefined
      const mcpServers = { ...opts.mcpServers }
      const threadOptions = () => ({
        // Replaces Codex's built-in coding-agent instructions with Jarvis's own prompt.
        ...(opts.standalone ? { developerInstructions: CODE_REPOSITORY_POLICY } : { baseInstructions: systemPrompt(opts.context, opts.cwd, cfg().timezone) }),
        model, modelProvider: 'openai', cwd: opts.cwd, approvalPolicy: harnessApprovals ? 'untrusted' : 'never', sandbox,
        ...(opts.standalone ? {} : { config: { mcp_servers: toCodexMcp(mcpServers), 'sandbox_workspace_write.network_access': !opts.harnessOnly, ...(opts.harnessOnly ? { 'features.shell_tool': false, 'features.unified_exec': false, 'features.apps': false, web_search: 'disabled' } : {}) } })
      })
      if (reused) threadId = opts.resume!
      else for (;;) {
        opts.signal.throwIfAborted()
        try {
          const thread = await rpc.request(opts.resume ? (opts.fork ? 'thread/fork' : 'thread/resume') : 'thread/start', {
            ...threadOptions(), ...(opts.resume ? { threadId: opts.resume } : {})
          })
          threadId = thread.thread.id
          break
        } catch (error) {
          if (fromStandby && rpc.isClosed && !opts.signal.aborted) {
            retryCold = true
            break runBody
          }
          // Codex merges thread overrides into its native MCP tables. A shared URL cannot replace a stdio command there.
          const key = error instanceof Error && /^failed to load configuration: url is not supported for stdio\nin `mcp_servers\.([\w-]+)`\n/.exec(error.message)?.[1]
          const name = !opts.standalone && key && Object.keys(mcpServers).findLast(n => mcpKey(n) === key && (mcpServers[n].command || mcpServers[n].url))
          const original = name ? opts.privateMcpServers?.get(name) : undefined
          if (name && original && mcpServers[name] !== original) {
            mcpServers[name] = original
            yield { type: 'system', data: { warning: `Codex already configures MCP server "${name}" as stdio; starting a private copy instead of using the shared proxy.` } }
            continue
          }
          // No turn ran yet, so a fresh CODE session cannot repeat an action.
          if (!opts.standalone || !opts.resume || opts.fork || !isMissingCodexThread(error)) throw error
          opts.signal.throwIfAborted()
          const thread = await rpc.request('thread/start', threadOptions())
          threadId = thread.thread.id
          yield { type: 'system', data: { recovery: 'The saved CODE session was unavailable; started a fresh CODE session for this message.' } }
          break
        }
      }
      if (!reused) {
        yield { type: 'session', sessionId: threadId! }
        yield { type: 'system', data: { provider: 'codex', model: model ?? 'default', sandbox, approvals: harnessApprovals ? 'harness MCP only (scoped job)' : 'none', steering: true } }
      }
      // thread/start can succeed even when MCP startup failed. Scoped jobs have no fallback
      // tools: check this thread's live catalog before asking the model to do any work.
      if (harnessApprovals) {
        try {
          const catalog = await rpc.request<{ data: { name: string; runtimeStatus: string | null; tools: Record<string, unknown>; toolsError: string | null }[] }>(
            'mcpServerStatus/list', { threadId, serverName: 'harness' })
          opts.timing?.({ mcpReadyMs: Math.round(performance.now() - started) })
          const harness = catalog.data.find(s => s.name === 'harness')
          const missing = HARNESS_TOOL_DEFS.map(tool => tool.name).filter(tool => !Object.hasOwn(harness?.tools ?? {}, tool))
          if (!harness || harness.runtimeStatus !== 'connected' || harness.toolsError || missing.length) {
            throw new Error(harness?.toolsError || `harness status: ${harness?.runtimeStatus ?? 'unavailable'}; missing tools: ${missing.join(', ') || 'none'}`)
          }
        } catch (err) {
          opts.signal.throwIfAborted()
          throw new Error(`Required harness tools unavailable before turn: ${err instanceof Error ? err.message : String(err)}. Check Jarvis’s MCP connection, then retry the run.`)
        }
      }
      opts.signal.throwIfAborted()
      try {
        const turn = await rpc.request('turn/start', {
          threadId, input: [{ type: 'text', text: opts.standalone ? opts.prompt : codingTaskPrompt(opts.prompt, opts.harnessOnly) }], effort: opts.effort ?? (opts.defaultsResolved ? undefined : c.reasoningEffort), ...(opts.outputSchema ? { outputSchema: opts.outputSchema } : {})
        })
        turnId = turn.turn.id
      } catch (err) {
        if ((reused || fromStandby) && rpc.isClosed && !opts.signal.aborted) {
          retryCold = true
          break runBody
        }
        throw err
      }
      if (reused) {
        yield { type: 'session', sessionId: threadId! }
        yield { type: 'system', data: { warmSession: true, provider: 'codex', model: model ?? 'default', sandbox, approvals: harnessApprovals ? 'harness MCP only (scoped job)' : 'none', steering: true } }
      }
      opts.steering.register(async (message) => {
        opts.signal.throwIfAborted()
        clearReplyTimer()
        try {
          await rpc.request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text: message }] })
        } catch (error) {
          // The server can finish the turn before the completion notification reaches this loop.
          if (error instanceof Error && error.message === 'no active turn to steer (-32600)') {
            throw new SteeringClosedError(error.message)
          }
          throw error
        }
      })
      let last = ''
      let base: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | undefined
      if (pendingRateLimits && !sawNativeRateLimits) {
        emittedRateLimits = true
        yield { type: 'system', data: { rateLimits: pendingRateLimits } }
      }
      pendingRateLimits = null
      for await (const ev of rpc.events) {
        if (pendingRateLimits && !sawNativeRateLimits) {
          emittedRateLimits = true
          yield { type: 'system', data: { rateLimits: pendingRateLimits } }
        }
        pendingRateLimits = null
        const p = ev.params
        // Child-agent notifications share this connection; only render the requested thread/turn.
        if (p.threadId && p.threadId !== threadId) continue
        if (p.turnId && p.turnId !== turnId) continue
        if (ev.method === 'item/started' || ev.method.endsWith('/delta')) clearReplyTimer()
        switch (ev.method) {
          case 'item/agentMessage/delta': yield { type: 'delta', text: p.delta }; break
          case 'item/started': yield* itemToEvents(p.item, false); break
          case 'item/completed':
            if (p.item?.type === 'agentMessage' && typeof p.item.text === 'string') {
              last = p.item.text
              if (p.item.phase === 'final_answer' && last.trim() && !opts.harnessOnly) {
                clearReplyTimer()
                replyTimer = setTimeout(() => { clearReplyTimer(); replyExpired = true; rpc.close() }, idleMinutes * 60_000)
                replyTimer.unref()
              }
            }
            yield* itemToEvents(p.item, true)
            break
          case 'thread/tokenUsage/updated': {
            // `total` spans the whole (possibly resumed) thread and `last` is one call: report this run's share, plus the context size.
            const { total, last: call } = p.tokenUsage ?? {}
            if (!total || !call) break
            base ??= { inputTokens: total.inputTokens - call.inputTokens, outputTokens: total.outputTokens - call.outputTokens, cachedInputTokens: total.cachedInputTokens - call.cachedInputTokens }
            yield { type: 'usage', usage: { inputTokens: total.inputTokens - base.inputTokens, outputTokens: total.outputTokens - base.outputTokens, cachedInputTokens: total.cachedInputTokens - base.cachedInputTokens, contextTokens: call.inputTokens } }
            break
          }
          case 'jarvis/serverRequest': yield { type: 'system', data: { codexServerRequest: p.method, message: p.reason } }; break
          case 'account/rateLimits/updated':
            emittedRateLimits = true
            yield { type: 'system', data: { rateLimits: p } }
            break
          case 'error': yield { type: 'system', data: { error: p.error, willRetry: p.willRetry } }; break
          case 'turn/completed':
            if (p.turn?.id !== turnId) break
            completed = p.turn.status === 'completed' && !opts.signal.aborted
            releaseHarness()
            await opts.steering.close()
            if (!emittedRateLimits && !sawNativeRateLimits && rateLimitsPromise && !opts.signal.aborted && !rpc.isClosed) {
              const limits = await waitRateLimits(rateLimitsPromise, opts.signal)
              if (limits && !sawNativeRateLimits && !emittedRateLimits) {
                emittedRateLimits = true
                yield { type: 'system', data: { rateLimits: limits } }
              }
            }
            yield { type: 'result', text: last, isError: p.turn.status !== 'completed' && !opts.signal.aborted, error: p.turn.error?.message ?? (p.turn.status === 'interrupted' ? 'Turn interrupted' : undefined) }
            return
        }
      }
      if (replyExpired && !opts.signal.aborted) {
        releaseHarness()
        await opts.steering.close()
        yield { type: 'system', data: { message: `${opts.standalone ? 'Codex' : 'Jarvis'} closed after ${idleMinutes} minutes without a follow-up to its final reply.` } }
        yield { type: 'result', text: last, isError: false }
        return
      }
      if (!opts.signal.aborted) throw new Error('Codex app-server stopped before the turn completed')
    } finally {
      turnDone = true
      releaseHarness()
      clearInterval(replyWatch)
      clearReplyTimer()
      if (!retryCold) void opts.steering.close()
      opts.signal.removeEventListener('abort', onAbort)
      rpc.onNotification = undefined
      rpc.onRequest = undefined
      if (cfg().providers.codex.warmSessions !== false && completed && threadId && !rpc.isClosed && !opts.signal.aborted && opts.keepWarm !== false && !opts.harnessOnly && !opts.outputSchema) {
        discard(threadId)
        retainRunSessions(mcpRunId)
        const idle = setTimeout(() => discard(threadId!), idleMinutes * 60_000)
        idle.unref()
        warm.set(threadId, { rpc, signature, idle, harnessAuth, mcpRunId })
        while (warm.size > WARM_POOL_MAX) {
          const oldest = warm.keys().next().value!
          if (oldest !== threadId) discard(oldest)
          else break
        }
      } else {
        rpc.close()
        if (reused) releaseWarmRunSessions(mcpRunId)
      }
      activeRuns = Math.max(0, activeRuns - 1)
      if (standbyEligible && !opts.signal.aborted && !retryCold) {
        lastStandbyRecipe = { bin, cwd: opts.cwd, env: stripRunEnv(opts.env), signature: standbySig, seenAt: Date.now() }
      }
      if (activeRuns === 0 && !retryCold) scheduleStandbyReplenish()
    }
    if (retryCold) {
      yield* codexProvider.run(opts)
    }
  }
}
