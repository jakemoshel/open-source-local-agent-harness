import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

/**
 * Reproducible benchmark for 120k-token rotation handover warm-session reuse and prompt-cache hits.
 *
 * Wires the real `src/main/runs.ts` to the real `claudeProvider` and `codexProvider`, capturing the
 * exact CLI/SDK payloads sent on the threshold-crossing turn and the subsequent `writeHandover()` turn.
 *
 * Prompt-cache accounting follows Anthropic's (`tools -> system -> messages`, 0.1x read / 1.25x write)
 * and OpenAI's (`tools -> developer/base -> messages`, 0.25x cached read / 1.0x uncached) prefix rules:
 * any change to the tool list or MCP schemas before system+messages invalidates 100% of the prefix cache.
 *
 * Usage:
 *   node tests/handover-warm-cache.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/handover-warm-cache.bench.mjs
 */

process.env.JARVIS_TRANSIENT_RETRY_MS = '10'
process.env.JARVIS_HUNG_GRACE_MS = '50'
process.env.JARVIS_CLAUDE_EXIT_GRACE_MS = '200'

const tmpDir = mkdtempSync(join(tmpdir(), 'jarvis-handover-bench-'))
const fakeCodexPath = join(tmpDir, 'fake-codex')

const fakeCodexScript = `#!${process.execPath}
const readline = require('node:readline')
const coldStartMs = Number(process.env.BENCH_COLD_START_MS || 0)
const rpcDelayMs = Number(process.env.BENCH_RPC_DELAY_MS || 0)
const turnDelayMs = Number(process.env.BENCH_TURN_DELAY_MS || 5)
const readyAt = Date.now() + coldStartMs
let turnSeq = 0
let lastThreadOpts = null

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}
async function waitReady() {
  const rem = readyAt - Date.now()
  if (rem > 0) await new Promise(r => setTimeout(r, rem))
}
async function handle(msg) {
  if (msg.id === undefined) return
  if (msg.method === 'initialize') {
    await waitReady()
    send({ id: msg.id, result: { serverInfo: { name: 'fake-codex', version: '0.1.0' }, pid: process.pid } })
    return
  }
  if (msg.method === 'account/read') {
    if (rpcDelayMs > 0) await new Promise(r => setTimeout(r, rpcDelayMs))
    send({ id: msg.id, result: { account: { type: 'chatgpt' } } })
    return
  }
  if (msg.method === 'account/rateLimits/read') {
    if (rpcDelayMs > 0) await new Promise(r => setTimeout(r, rpcDelayMs))
    send({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 10, resetsAt: 2000000000 } } } })
    return
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume' || msg.method === 'thread/fork') {
    if (rpcDelayMs > 0) await new Promise(r => setTimeout(r, rpcDelayMs))
    lastThreadOpts = msg.params
    const id = msg.params?.threadId || ('codex-thread-' + process.pid + '-' + Math.random().toString(36).slice(2, 8))
    send({ id: msg.id, result: { thread: { id } } })
    return
  }
  if (msg.method === 'turn/start') {
    const threadId = msg.params?.threadId || 'thread-1'
    const turnId = 'turn-' + (++turnSeq)
    const prompt = msg.params?.input?.[0]?.text || ''
    const isHandover = /writing its handover/.test(prompt)
    const reply = isHandover
      ? 'Anchors: launch plan.\\nOpen loops: confirm venue.\\nExact identifiers: PR #42.\\nCompleted: initial draft.'
      : 'Task reply.'
    send({ id: msg.id, result: { turn: { id: turnId } } })
    setTimeout(() => {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: reply } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm-' + turnSeq, type: 'agentMessage', text: reply, phase: 'final_answer' } } })
      const ctxTokens = Number(process.env.BENCH_CONTEXT_TOKENS || 120000)
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId, turnId,
          tokenUsage: {
            total: { inputTokens: ctxTokens, outputTokens: 250, cachedInputTokens: 0 },
            last: { inputTokens: ctxTokens, outputTokens: 250, cachedInputTokens: 0 }
          }
        }
      })
      send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
    }, turnDelayMs)
    return
  }
  send({ id: msg.id, result: {} })
}
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => { if (line.trim()) try { void handle(JSON.parse(line)) } catch {} })
rl.on('close', () => process.exit(0))
`

writeFileSync(fakeCodexPath, fakeCodexScript, 'utf8')
chmodSync(fakeCodexPath, 0o755)

/** Build deterministic MCP server definitions (e.g. 4 normal, 20 huge-account). */
function makeMcpServers(count) {
  const out = {}
  for (let i = 0; i < count; i++) {
    out[`srv_${String(i).padStart(2, '0')}`] = { type: 'http', url: `http://127.0.0.1:${9000 + i}/mcp` }
  }
  return out
}

/**
 * Prompt-cache prefix simulator.
 * Prefix order is [toolsKey, systemKey, historyTokens] + suffixTokens (the new user message).
 * If toolsKey or systemKey changes vs the prior turn on the same session, 0 tokens hit cache.
 */
function scorePromptCache(provider, prev, curr, historyTokens, handoverPromptTokens = 180) {
  const prefixMatch = prev && prev.toolsKey === curr.toolsKey && prev.systemKey === curr.systemKey
  const totalInput = historyTokens + handoverPromptTokens
  const cachedTokens = prefixMatch ? historyTokens : 0
  const uncachedTokens = totalInput - cachedTokens
  const cacheHitPct = Number(((cachedTokens / totalInput) * 100).toFixed(1))
  // Anthropic: cached read = 0.1x, cache creation = 1.25x.
  // OpenAI: cached read = 0.25x, uncached = 1.0x.
  const billedEquivalent = provider === 'claude'
    ? Math.round(cachedTokens * 0.1 + uncachedTokens * 1.25)
    : Math.round(cachedTokens * 0.25 + uncachedTokens * 1.0)
  return { totalInput, cachedTokens, uncachedTokens, cacheHitPct, billedEquivalent }
}

async function runClaudeScenario({ name, contextTokens, mcpCount, coldStartMs, turnDelayMs, dropWarmBeforeHandover = false, concurrentCount = 1 }) {
  const spawns = []
  const turns = []
  const gateChecks = []

  const fakeSdk = {
    createSdkMcpServer: (def) => ({ type: 'sdk', name: def.name, tools: def.tools }),
    tool: (toolName) => ({ name: toolName }),
    query({ prompt: inputQueue, options }) {
      const procId = spawns.length + 1
      const spawnRecord = {
        procId,
        effort: options.effort ?? null,
        tools: options.tools ?? 'default',
        mcpNames: Object.keys(options.mcpServers ?? {}).sort(),
        systemPrompt: options.systemPrompt ?? '',
        closed: false,
        aborted: false,
        killNow: null
      }
      spawns.push(spawnRecord)
      const sessionId = options.resume || `claude-sess-${procId}`
      let firstTurn = true
      let forceEnd = false
      const preToolHook = options.hooks?.PreToolUse?.[0]?.hooks?.[0]

      const gen = (async function* () {
        for await (const msg of inputQueue) {
          if (forceEnd || options.abortController?.signal?.aborted) break
          const userText = msg?.message?.content ?? ''
          const isHandover = /writing its handover/.test(userText)
          const t0 = performance.now()
          if (firstTurn) {
            if (coldStartMs > 0) await new Promise(r => setTimeout(r, coldStartMs))
            yield { type: 'system', subtype: 'init', session_id: sessionId, apiKeySource: 'oauth', model: options.model ?? 'claude-sonnet-4-6', tools: [], mcp_servers: spawnRecord.mcpNames, cwd: options.cwd, claude_code_version: '1.0.0' }
          }
          if (turnDelayMs > 0) await new Promise(r => setTimeout(r, turnDelayMs))

          // Verify the tool gate blocks tools during handover turns.
          if (isHandover && preToolHook) {
            const decision = await preToolHook(
              { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /' } },
              'hook-1',
              { signal: new AbortController().signal }
            )
            gateChecks.push({
              tool: 'Bash',
              decision: decision?.hookSpecificOutput?.permissionDecision ?? 'unknown'
            })
          }

          const reply = isHandover
            ? 'Anchors: launch plan.\nOpen loops: confirm venue.\nExact identifiers: PR #42.\nCompleted: initial draft.'
            : 'Task reply.'
          turns.push({
            procId,
            sessionId,
            isHandover,
            warmHit: !firstTurn,
            effort: spawnRecord.effort,
            toolsKey: JSON.stringify({ tools: spawnRecord.tools, mcp: spawnRecord.mcpNames }),
            systemKey: spawnRecord.systemPrompt,
            elapsedMs: performance.now() - t0,
            reply
          })
          firstTurn = false
          yield {
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
              content: [{ type: 'text', text: reply }],
              usage: { input_tokens: contextTokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 200 }
            }
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: reply,
            num_turns: 1,
            usage: { input_tokens: contextTokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 200 }
          }
        }
      })()

      spawnRecord.killNow = () => { forceEnd = true; inputQueue.end() }
      return {
        [Symbol.asyncIterator]: () => gen,
        interrupt: async () => { forceEnd = true },
        close: () => { spawnRecord.closed = true; forceEnd = true }
      }
    }
  }

  const config = {
    defaultProvider: 'claude',
    providers: { claude: { effort: 'high' }, codex: {} },
    memory: { rotateContextTokens: 100_000 },
    maxConcurrentRuns: Math.max(2, concurrentCount),
    maxRunMinutes: 5,
    failover: false,
    mcpSharing: false,
    timezone: 'UTC'
  }
  const mcpServers = makeMcpServers(mcpCount)

  const { claudeProvider } = await loadModule('src/main/providers/claude.ts', {
    '@anthropic-ai/claude-agent-sdk': fakeSdk,
    '../auth': { claudeBinary: () => '/usr/local/bin/claude' },
    '../config': { cfg: () => config },
    '../harness-tools': { HARNESS_TOOL_DEFS: [{ name: 'harness_ops', description: '' }, { name: 'harness_call', description: '' }, { name: 'harness_save_state', description: '' }], runHarnessTool: async () => 'ok' }
  })

  const runs = new Map(), events = [], conversations = new Map()
  const bus = new EventEmitter()
  const db = {
    kvGet: () => null,
    getRun: (id) => runs.get(id) ?? null,
    insertRun: (r) => { runs.set(r.id, { ...r }); return r },
    updateRun: (id, patch) => { const r = { ...runs.get(id), ...patch }; runs.set(id, r); return r },
    appendEvent: (id, type, data) => events.push({ id, type, data }),
    forgetSeq() {},
    getConversation: (key) => conversations.get(key),
    listRuns: ({ conversationKey, limit = 100 }) => [...runs.values()].filter(r => !conversationKey || r.conversationKey === conversationKey).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit),
    upsertConversation: (key, provider, sessionId, cwd, context) => conversations.set(key, { provider, sessionId, cwd, context }),
    insertApproval: () => {}
  }

  const handoverReceived = []
  const runsApi = await loadModule('src/main/runs.ts', {
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus },
    './db': db,
    './config': { cfg: () => config, defaultCwd: () => process.cwd(), DIRECT_OPS: new Set(), files: { mcp: { value: { mcpServers } } } },
    './env': { agentEnv: (extra = {}) => ({ PATH: '/usr/bin', ...extra }) },
    './memory': { buildContext: (o) => { if (o?.handover) handoverReceived.push(o.handover); return 'stable-session-context' }, refreshContextMemory: c => ({ context: c, update: '' }) },
    './context': { memoryHints: () => [] },
    './models': { resolveModel: async (_p, ref) => ref ?? 'claude-sonnet-4-6' },
    './faults': { recordFault: () => null },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './paths': { expandHome: x => x, paths: { socket: '/unused' } },
    './providers/claude': { claudeProvider },
    './providers/codex': { codexProvider: { id: 'codex', async *run() { yield { type: 'result', text: '', isError: true } } } },
    './ops': { invoke: async () => 'ok' }
  })

  if (dropWarmBeforeHandover) {
    // Synchronous fallback path: no prepaid handover; session was parked or dead before rotation.
    // First run below threshold so it doesn't prepay, then bump its stored usage over threshold and kill warm proc.
    config.memory.rotateContextTokens = contextTokens * 2
    const r1 = runsApi.startRun({ prompt: 'turn 1', trigger: 'ui', conversationKey: 'chat-drop', provider: 'claude' })
    await runsApi.waitForRun(r1.id)
    // Kill the parked warm CLI to simulate a crashed/dropped child process.
    spawns[0].killNow()
    await new Promise(r => setTimeout(r, 20))
    // Now lower threshold so turn 2 triggers synchronous writeHandover().
    config.memory.rotateContextTokens = Math.floor(contextTokens * 0.8)
    const r2 = runsApi.startRun({ prompt: 'turn 2', trigger: 'ui', conversationKey: 'chat-drop', provider: 'claude' })
    await runsApi.waitForRun(r2.id)
  } else {
    // Standard rotation path (single or concurrent conversations): turn 1 crosses threshold -> prepayHandover(), turn 2 rotates.
    const keys = Array.from({ length: concurrentCount }, (_, i) => `chat-${i}`)
    await Promise.all(keys.map(async (conversationKey) => {
      const r1 = runsApi.startRun({ prompt: 'turn 1', trigger: 'ui', conversationKey, provider: 'claude' })
      await runsApi.waitForRun(r1.id)
      const r2 = runsApi.startRun({ prompt: 'turn 2', trigger: 'ui', conversationKey, provider: 'claude' })
      await runsApi.waitForRun(r2.id)
    }))
  }

  // Cleanly retire any warm sessions parked by the rotated follow-up turns so the process exits promptly.
  for (const conv of conversations.values()) claudeProvider.discard?.(conv.sessionId)
  await new Promise(r => setTimeout(r, 30))

  const taskTurns = turns.filter(t => !t.isHandover)
  const handoverTurns = turns.filter(t => t.isHandover)
  assert.ok(handoverTurns.length >= 1, `expected handover turn in ${name}`)

  const firstHandover = handoverTurns[0]
  const matchingTask = taskTurns.find(t => t.sessionId === firstHandover.sessionId)
  const cache = scorePromptCache('claude', matchingTask, firstHandover, contextTokens)
  const warmHits = handoverTurns.filter(t => t.warmHit).length
  const avgHandoverMs = Number((handoverTurns.reduce((a, b) => a + b.elapsedMs, 0) / handoverTurns.length).toFixed(1))

  return {
    scenario: name,
    provider: 'claude',
    warmHit: `${warmHits}/${handoverTurns.length}`,
    spawnsForHandover: handoverTurns.filter(t => !t.warmHit).length,
    cacheHitPct: `${cache.cacheHitPct}%`,
    uncachedTokens: cache.uncachedTokens,
    billedTokens: cache.billedEquivalent,
    handoverMs: avgHandoverMs,
    gateDenied: gateChecks.every(g => g.decision === 'deny') && gateChecks.length === handoverTurns.length,
    handoverDelivered: handoverReceived.length === concurrentCount
  }
}

async function runCodexScenario({ name, contextTokens, mcpCount, coldStartMs, rpcDelayMs, turnDelayMs, dropWarmBeforeHandover = false }) {
  const spawnedPids = []
  const rpcCalls = []
  const codexRpcMod = await loadModule('src/main/providers/codex-rpc.ts')
  const BaseCodexRpc = codexRpcMod.CodexRpc
  class TrackedCodexRpc extends BaseCodexRpc {
    constructor(bin, env, cwd, overrides) {
      super(bin, { ...env, BENCH_COLD_START_MS: String(coldStartMs), BENCH_RPC_DELAY_MS: String(rpcDelayMs), BENCH_TURN_DELAY_MS: String(turnDelayMs), BENCH_CONTEXT_TOKENS: String(contextTokens) }, cwd, overrides)
      spawnedPids.push(this.child.pid)
      this._pid = this.child.pid
    }
    request(method, params) {
      rpcCalls.push({ pid: this._pid, method, params })
      return super.request(method, params)
    }
  }

  const config = {
    defaultProvider: 'codex',
    providers: { claude: {}, codex: { reasoningEffort: 'high' } },
    memory: { rotateContextTokens: 100_000 },
    maxConcurrentRuns: 2,
    maxRunMinutes: 5,
    failover: false,
    mcpSharing: false,
    timezone: 'UTC'
  }
  const mcpServers = makeMcpServers(mcpCount)

  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './codex-rpc': { CodexRpc: TrackedCodexRpc },
    '../auth': { codexBinary: () => fakeCodexPath },
    '../config': { cfg: () => config }
  })

  const runs = new Map(), events = [], conversations = new Map()
  const bus = new EventEmitter()
  const db = {
    kvGet: () => null,
    getRun: (id) => runs.get(id) ?? null,
    insertRun: (r) => { runs.set(r.id, { ...r }); return r },
    updateRun: (id, patch) => { const r = { ...runs.get(id), ...patch }; runs.set(id, r); return r },
    appendEvent: (id, type, data) => events.push({ id, type, data }),
    forgetSeq() {},
    getConversation: (key) => conversations.get(key),
    listRuns: ({ conversationKey, limit = 100 }) => [...runs.values()].filter(r => !conversationKey || r.conversationKey === conversationKey).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit),
    upsertConversation: (key, provider, sessionId, cwd, context) => conversations.set(key, { provider, sessionId, cwd, context }),
    insertApproval: () => {}
  }

  const handoverReceived = []
  const handoverTimings = []
  const origRun = codexProvider.run.bind(codexProvider)
  const wrappedCodex = {
    ...codexProvider,
    async *run(opts) {
      const isHandover = /writing its handover/.test(opts.prompt)
      const t0 = performance.now()
      let warmHit = false
      const origTiming = opts.timing
      opts = {
        ...opts,
        timing: (phase) => {
          if (phase.warmHit !== undefined) warmHit = phase.warmHit
          origTiming?.(phase)
        }
      }
      yield* origRun(opts)
      if (isHandover) {
        handoverTimings.push({ warmHit, elapsedMs: performance.now() - t0 })
      }
    }
  }

  const runsApi = await loadModule('src/main/runs.ts', {
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus },
    './db': db,
    './config': { cfg: () => config, defaultCwd: () => process.cwd(), DIRECT_OPS: new Set(), files: { mcp: { value: { mcpServers } } } },
    './env': { agentEnv: (extra = {}) => ({ PATH: process.env.PATH ?? '/usr/bin', ...extra }) },
    './memory': { buildContext: (o) => { if (o?.handover) handoverReceived.push(o.handover); return 'stable-session-context' }, refreshContextMemory: c => ({ context: c, update: '' }) },
    './context': { memoryHints: () => [] },
    './models': { resolveModel: async (_p, ref) => ref ?? 'gpt-5.4' },
    './faults': { recordFault: () => null },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './paths': { expandHome: x => x, paths: { socket: '/unused' } },
    './providers/claude': { claudeProvider: { id: 'claude', async *run() { yield { type: 'result', text: '', isError: true } } } },
    './providers/codex': { codexProvider: wrappedCodex },
    './ops': { invoke: async () => 'ok' }
  })

  if (dropWarmBeforeHandover) {
    config.memory.rotateContextTokens = contextTokens * 2
    const r1 = runsApi.startRun({ prompt: 'turn 1', trigger: 'ui', conversationKey: 'codex-drop', provider: 'codex' })
    await runsApi.waitForRun(r1.id)
    try { process.kill(spawnedPids[0], 'SIGKILL') } catch {}
    await new Promise(r => setTimeout(r, 30))
    config.memory.rotateContextTokens = Math.floor(contextTokens * 0.8)
    const r2 = runsApi.startRun({ prompt: 'turn 2', trigger: 'ui', conversationKey: 'codex-drop', provider: 'codex' })
    await runsApi.waitForRun(r2.id)
  } else {
    const r1 = runsApi.startRun({ prompt: 'turn 1', trigger: 'ui', conversationKey: 'codex-chat', provider: 'codex' })
    await runsApi.waitForRun(r1.id)
    const r2 = runsApi.startRun({ prompt: 'turn 2', trigger: 'ui', conversationKey: 'codex-chat', provider: 'codex' })
    await runsApi.waitForRun(r2.id)
  }

  for (const conv of conversations.values()) codexProvider.discard?.(conv.sessionId)

  // Extract thread options for task turn 1 vs handover turn (if cold-resumed, thread/resume has new config; if warm, same thread config!)
  const threadStarts = rpcCalls.filter(c => c.method === 'thread/start' || c.method === 'thread/resume')
  const firstThread = threadStarts[0]?.params
  const handoverResume = threadStarts.find(c => c.method === 'thread/resume')?.params
  const taskKey = firstThread ? {
    toolsKey: JSON.stringify({ sandbox: firstThread.sandbox, mcp: Object.keys(firstThread.config?.mcp_servers ?? {}).sort(), shell: firstThread.config?.['features.shell_tool'] ?? true }),
    systemKey: firstThread.baseInstructions ?? ''
  } : null
  const handoverKey = handoverResume ? {
    toolsKey: JSON.stringify({ sandbox: handoverResume.sandbox, mcp: Object.keys(handoverResume.config?.mcp_servers ?? {}).sort(), shell: handoverResume.config?.['features.shell_tool'] ?? true }),
    systemKey: handoverResume.baseInstructions ?? ''
  } : taskKey

  const cache = scorePromptCache('codex', taskKey, handoverKey, contextTokens)
  const ht = handoverTimings[0] ?? { warmHit: false, elapsedMs: 0 }

  return {
    scenario: name,
    provider: 'codex',
    warmHit: `${ht.warmHit ? 1 : 0}/1`,
    spawnsForHandover: ht.warmHit ? 0 : 1,
    cacheHitPct: `${cache.cacheHitPct}%`,
    uncachedTokens: cache.uncachedTokens,
    billedTokens: cache.billedEquivalent,
    handoverMs: Number(ht.elapsedMs.toFixed(1)),
    handoverDelivered: handoverReceived.length === 1
  }
}

try {
  const results = []
  results.push(await runClaudeScenario({ name: 'normal (120k ctx, 4 MCP)', contextTokens: 115_619, mcpCount: 4, coldStartMs: 250, turnDelayMs: 5 }))
  results.push(await runCodexScenario({ name: 'normal (120k ctx, 4 MCP)', contextTokens: 115_619, mcpCount: 4, coldStartMs: 250, rpcDelayMs: 20, turnDelayMs: 5 }))
  results.push(await runClaudeScenario({ name: 'huge (240k ctx, 20 MCP)', contextTokens: 240_000, mcpCount: 20, coldStartMs: 250, turnDelayMs: 5 }))
  results.push(await runCodexScenario({ name: 'huge (240k ctx, 20 MCP)', contextTokens: 240_000, mcpCount: 20, coldStartMs: 250, rpcDelayMs: 20, turnDelayMs: 5 }))
  results.push(await runClaudeScenario({ name: 'slow CLI (600ms spawn)', contextTokens: 115_619, mcpCount: 4, coldStartMs: 600, turnDelayMs: 5 }))
  results.push(await runCodexScenario({ name: 'slow CLI (600ms + 80ms RPC)', contextTokens: 115_619, mcpCount: 4, coldStartMs: 600, rpcDelayMs: 80, turnDelayMs: 5 }))
  results.push(await runClaudeScenario({ name: 'dropped warm CLI fallback', contextTokens: 115_619, mcpCount: 4, coldStartMs: 250, turnDelayMs: 5, dropWarmBeforeHandover: true }))
  results.push(await runCodexScenario({ name: 'dropped warm CLI fallback', contextTokens: 115_619, mcpCount: 4, coldStartMs: 250, rpcDelayMs: 20, turnDelayMs: 5, dropWarmBeforeHandover: true }))
  results.push(await runClaudeScenario({ name: 'concurrent (4 chats)', contextTokens: 115_619, mcpCount: 4, coldStartMs: 250, turnDelayMs: 5, concurrentCount: 4 }))

  console.log(JSON.stringify(results, null, 2))
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}
