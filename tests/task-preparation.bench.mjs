import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

/**
 * Reproducible benchmark for warm-turn task preparation (intake) and Claude warm-pool eviction.
 * Drives the real src/main/runs.ts, src/main/task-preparation.ts, and src/main/providers/claude.ts
 * against a fake @anthropic-ai/claude-agent-sdk process that simulates cold CLI spawn,
 * intake memory tool calls, warm-session reuse, and token accounting.
 *
 * Usage:
 *   node tests/task-preparation.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/task-preparation.bench.mjs
 */

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve())

class FakeClaudeProcess {
  constructor(prompt, options, id, config, stats) {
    this.options = options
    this.sessionId = options.resume ?? `S${id}`
    this.config = config
    this.stats = stats
    this.out = []
    this.waiters = []
    this.done = false
    this.closed = false
    this.turnCount = 0
    this.contextTokens = config.systemTokens
    stats.coldSpawns++
    void this.pump(prompt)
  }

  emit(value) {
    const w = this.waiters.shift()
    if (w) w({ value, done: false })
    else this.out.push(value)
  }

  kill() {
    this.done = true
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true })
  }

  next() {
    if (this.out.length) return Promise.resolve({ value: this.out.shift(), done: false })
    if (this.done) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  [Symbol.asyncIterator]() { return this }

  close() {
    this.closed = true
    this.kill()
  }

  interrupt() {
    this.emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['interrupted'],
      usage: { input_tokens: 0, output_tokens: 0 },
      num_turns: 1,
      session_id: this.sessionId
    })
  }

  async pump(prompt) {
    let first = true
    const isIntake = String(this.options.systemPrompt ?? '').includes('request-preparation agent')
    for await (const m of prompt) {
      if (this.done) return
      if (first) {
        await sleep(this.config.coldStartMs)
        if (this.done) return
        this.emit({
          type: 'system',
          subtype: 'init',
          apiKeySource: 'oauth',
          session_id: this.sessionId,
          model: 'claude-sonnet-4-6',
          tools: this.options.tools ? [] : ['Read', 'Write', 'Bash', 'mcp__harness__harness_call'],
          mcp_servers: [{ name: 'harness', status: 'connected' }],
          cwd: this.options.cwd ?? '/',
          claude_code_version: '2.1.0'
        })
        first = false
      } else {
        this.stats.warmHits++
      }

      this.turnCount++
      this.stats.modelRuns++
      if (isIntake) this.stats.intakeRuns++
      else this.stats.mainRuns++

      if (isIntake && this.config.hangIntake) {
        // Simulate dropped network / stalled intake until aborted or killed.
        await new Promise((resolve) => {
          const done = () => resolve()
          this.options.abortController?.signal?.addEventListener('abort', done, { once: true })
          const check = setInterval(() => { if (this.done || this.closed) { clearInterval(check); done() } }, 20)
          check.unref()
        })
        return
      }

      const delayMs = isIntake ? this.config.intakeWorkMs : this.config.mainWorkMs
      await sleep(delayMs)
      if (this.done) return

      // Token model:
      // - Cold intake: uncached system + context + multi-turn memory tool results (~18k-28k raw tokens, low cache hit).
      // - Warm main turn: cached conversation prefix (0.1x billed) + small uncached delta (~1.2k).
      // - Cold main turn (first turn or after warm-pool eviction): full prefix cache-creation / uncached.
      let uncachedIn, cachedIn, outputTokens, numTurns
      if (isIntake) {
        uncachedIn = this.config.intakeUncachedTokens
        cachedIn = this.config.intakeCachedTokens
        outputTokens = 450
        numTurns = 3
      } else {
        const isWarm = this.turnCount > 1
        const turnDelta = this.config.turnDeltaTokens
        if (isWarm) {
          cachedIn = this.contextTokens
          uncachedIn = turnDelta
        } else {
          cachedIn = 0
          uncachedIn = this.contextTokens + turnDelta
        }
        this.contextTokens = Math.min(this.config.maxContextTokens, this.contextTokens + turnDelta + 300)
        outputTokens = 300
        numTurns = 1
      }

      this.stats.rawInputTokens += uncachedIn + cachedIn
      this.stats.cachedInputTokens += cachedIn
      // Anthropic prompt-cache billing: cached reads ~0.1x uncached input.
      this.stats.billedEquivTokens += uncachedIn + Math.round(cachedIn * 0.1)
      this.stats.outputTokens += outputTokens

      const replyText = isIntake
        ? 'Intake brief: sourced facts [[proj-alpha]] and constraints.'
        : `Completed turn ${this.turnCount}`

      this.emit({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: replyText } }
      })
      this.emit({
        type: 'assistant',
        parent_tool_use_id: null,
        session_id: this.sessionId,
        message: {
          content: [{ type: 'text', text: replyText }],
          usage: {
            input_tokens: uncachedIn,
            cache_read_input_tokens: cachedIn,
            cache_creation_input_tokens: 0,
            output_tokens: outputTokens
          }
        }
      })
      this.emit({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: replyText,
        usage: {
          input_tokens: uncachedIn,
          cache_read_input_tokens: cachedIn,
          cache_creation_input_tokens: 0,
          output_tokens: outputTokens
        },
        num_turns: numTurns,
        user_message_uuids: [m.uuid],
        session_id: this.sessionId
      })
    }
    this.kill()
  }
}

async function createHarness(simConfig) {
  const stats = {
    coldSpawns: 0,
    warmHits: 0,
    modelRuns: 0,
    intakeRuns: 0,
    mainRuns: 0,
    rawInputTokens: 0,
    cachedInputTokens: 0,
    billedEquivTokens: 0,
    outputTokens: 0
  }
  const procs = []
  const dbRuns = new Map()
  const conversations = new Map()

  const claudeMod = await loadModule('src/main/providers/claude.ts', {
    '@anthropic-ai/claude-agent-sdk': {
      query: ({ prompt, options }) => {
        const p = new FakeClaudeProcess(prompt, options, procs.length + 1, simConfig, stats)
        procs.push(p)
        return p
      },
      createSdkMcpServer: (s) => s,
      tool: (name, description, schema, handler) => ({ name, handler })
    },
    '../auth': { claudeBinary: () => '/unused' },
    '../config': {
      cfg: () => ({ providers: { claude: { effort: 'medium' } }, timezone: 'UTC' }),
      files: { safeguards: { value: { approvalTimeoutSec: 1 } } }
    },
    '../harness-tools': {
      HARNESS_TOOL_DEFS: [{ name: 'ops' }, { name: 'call' }, { name: 'save_state' }],
      runHarnessTool: async () => 'ok'
    }
  })

  const runsMod = await loadModule('src/main/runs.ts', {
    './db': {
      insertRun: (r) => { dbRuns.set(r.id, { ...r }); return dbRuns.get(r.id) },
      updateRun: (id, patch) => { const next = { ...dbRuns.get(id), ...patch }; dbRuns.set(id, next); return next },
      getRun: (id) => dbRuns.get(id) ?? null,
      listRuns: ({ conversationKey, limit = 10 } = {}) => [...dbRuns.values()]
        .filter((r) => !conversationKey || r.conversationKey === conversationKey)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit),
      appendEvent: () => {},
      forgetSeq: () => {},
      getConversation: (k) => conversations.get(k) ?? null,
      upsertConversation: (k, provider, sessionId, cwd, context) => {
        conversations.set(k, { key: k, provider, sessionId, cwd, context })
      },
      kvGet: () => null,
      kvSet: () => {},
      recordAction: () => {}
    },
    './config': {
      cfg: () => ({
        defaultProvider: 'claude',
        maxConcurrentRuns: 4,
        maxRunMinutes: 10,
        timezone: 'UTC',
        failover: false,
        mcpSharing: false,
        providers: { claude: { model: 'claude-sonnet-4-6', effort: 'medium' }, codex: {} }
      }),
      defaultCwd: () => process.cwd(),
      DIRECT_OPS: new Set(['memory_backup']),
      files: { mcp: { value: { mcpServers: {} } }, safeguards: { value: {} } }
    },
    './auth': { assertSubscription: async () => {}, BillingGuardError: class BillingGuardError extends Error {} },
    './bus': { bus: { emit() {}, on() {} } },
    './ops': { invoke: async () => 'ok' },
    './env': { agentEnv: () => ({}) },
    './memory': {
      buildContext: () => 'Durable memory summary: [[proj-alpha]]',
      refreshContextMemory: (context) => ({ context, update: '' })
    },
    './context': { memoryHints: () => [{ id: 'proj-alpha', type: 'project' }] },
    './models': { resolveModel: async (_p, m) => m ?? undefined },
    './faults': { recordFault: () => null },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill: () => {} },
    './paths': { expandHome: (x) => x, paths: { socket: '/unused' } },
    './providers/claude': { claudeProvider: claudeMod.claudeProvider },
    './providers/codex': { codexProvider: claudeMod.claudeProvider },
    './browser-tabs': { closeTaskBrowser: async () => {}, hasDisposableTaskTab: () => false },
    './mcp-share': { shareConnections: async () => new Map(), shareable: () => false, sharedEntry: () => null },
    './untrusted': { clearUntrusted: () => {}, markUntrusted: () => {}, untrustedSources: () => [], untrustedTool: () => null },
    './net': { assertPublicUrl: async () => {} }
  })

  return {
    runsMod,
    claudeMod,
    stats,
    procs,
    conversations,
    cleanup() {
      for (const c of conversations.values()) claudeMod.claudeProvider.discard?.(c.sessionId)
      for (const p of procs) if (!p.closed) p.close()
    }
  }
}

async function runScenario(name, simConfig, fn) {
  const h = await createHarness(simConfig)
  try {
    const res = await fn(h)
    return { name, ...res, ...h.stats }
  } finally {
    h.cleanup()
  }
}

const BASE_SIM = {
  coldStartMs: 150,   // scaled 10x from 1500ms so full suite finishes quickly; wall times are real measured ms
  intakeWorkMs: 200,  // scaled 10x from 2000ms
  mainWorkMs: 30,     // scaled 10x from 300ms
  systemTokens: 6000,
  turnDeltaTokens: 1200,
  maxContextTokens: 80000,
  intakeUncachedTokens: 18000,
  intakeCachedTokens: 6000,
  hangIntake: false
}

// 1. Normal 10-turn single conversation (realistic 1x latencies: 1500ms cold, 2000ms intake, 300ms warm)
// Run 6 turns at real 1x latency so wall times directly reflect user-perceived latency.
const normal1x = await runScenario('normal_6turn_1x', {
  ...BASE_SIM,
  coldStartMs: 1500,
  intakeWorkMs: 2000,
  mainWorkMs: 300
}, async (h) => {
  const turnMs = []
  for (let i = 1; i <= 6; i++) {
    const t0 = performance.now()
    const run = h.runsMod.startRun({
      prompt: `Work on step ${i} of the release checklist`,
      trigger: 'ui',
      conversationKey: 'chat-main'
    })
    const done = await h.runsMod.waitForRun(run.id)
    assert.equal(done.status, 'succeeded')
    turnMs.push(performance.now() - t0)
  }
  const warmTurns = turnMs.slice(1)
  return {
    turns: 6,
    totalWallMs: Math.round(turnMs.reduce((a, b) => a + b, 0)),
    avgTurnMs: Math.round(turnMs.reduce((a, b) => a + b, 0) / turnMs.length),
    avgWarmTurnMs: Math.round(warmTurns.reduce((a, b) => a + b, 0) / warmTurns.length),
    turn1Ms: Math.round(turnMs[0])
  }
})

// 2. Huge account: 50-turn conversation (scaled 10x faster clock, exact token & spawn counts)
const huge50 = await runScenario('huge_50turn', {
  ...BASE_SIM,
  coldStartMs: 15,
  intakeWorkMs: 20,
  mainWorkMs: 3
}, async (h) => {
  const turnMs = []
  for (let i = 1; i <= 50; i++) {
    const t0 = performance.now()
    const run = h.runsMod.startRun({
      prompt: `Continue analysis on item ${i} with full history`,
      trigger: 'ui',
      conversationKey: 'chat-huge'
    })
    const done = await h.runsMod.waitForRun(run.id)
    assert.equal(done.status, 'succeeded')
    turnMs.push(performance.now() - t0)
  }
  const warmTurns = turnMs.slice(1)
  return {
    turns: 50,
    totalWallMs: Math.round(turnMs.reduce((a, b) => a + b, 0)),
    avgTurnMs: Math.round(turnMs.reduce((a, b) => a + b, 0) / turnMs.length),
    avgWarmTurnMs: Math.round(warmTurns.reduce((a, b) => a + b, 0) / warmTurns.length)
  }
})

// 3. Multi-chat warm-pool eviction (6 active chats, 2 turns each)
const multiChat = await runScenario('multi_chat_6x2_pool', {
  ...BASE_SIM,
  coldStartMs: 80,
  intakeWorkMs: 100,
  mainWorkMs: 15
}, async (h) => {
  const turn2Ms = []
  for (let c = 1; c <= 6; c++) {
    const r = h.runsMod.startRun({ prompt: `Start project ${c}`, trigger: 'ui', conversationKey: `chat-${c}` })
    assert.equal((await h.runsMod.waitForRun(r.id)).status, 'succeeded')
  }
  for (let c = 1; c <= 6; c++) {
    const t0 = performance.now()
    const r = h.runsMod.startRun({ prompt: `Follow up on project ${c}`, trigger: 'ui', conversationKey: `chat-${c}` })
    assert.equal((await h.runsMod.waitForRun(r.id)).status, 'succeeded')
    turn2Ms.push(performance.now() - t0)
  }
  return {
    chats: 6,
    avgTurn2Ms: Math.round(turn2Ms.reduce((a, b) => a + b, 0) / turn2Ms.length),
    expectedWarmHits: 6
  }
})

// 4. Slow network (3x latency: 450ms/600ms/90ms at 0.1x clock = 4.5s/6s/0.9s real)
const slowNet = await runScenario('slow_network_3x', {
  ...BASE_SIM,
  coldStartMs: 450,
  intakeWorkMs: 600,
  mainWorkMs: 90
}, async (h) => {
  const turnMs = []
  for (let i = 1; i <= 5; i++) {
    const t0 = performance.now()
    const r = h.runsMod.startRun({ prompt: `Slow net task ${i}`, trigger: 'imessage', conversationKey: 'chat-slow' })
    assert.equal((await h.runsMod.waitForRun(r.id)).status, 'succeeded')
    turnMs.push(performance.now() - t0)
  }
  const warmTurns = turnMs.slice(1)
  return {
    turns: 5,
    totalWallMs: Math.round(turnMs.reduce((a, b) => a + b, 0)),
    avgWarmTurnMs: Math.round(warmTurns.reduce((a, b) => a + b, 0) / warmTurns.length)
  }
})

// 5. Dropped connection / stalled intake (with bounded timeout fallback + turn 2 unaffected)
process.env.JARVIS_PREP_TIMEOUT_MS = '250'
const droppedNet = await runScenario('dropped_intake_2turn', {
  ...BASE_SIM,
  coldStartMs: 50,
  intakeWorkMs: 0,
  mainWorkMs: 20,
  hangIntake: true
}, async (h) => {
  const t1Start = performance.now()
  const r1 = h.runsMod.startRun({ prompt: 'First turn while intake hangs', trigger: 'ui', conversationKey: 'chat-drop' })
  const d1 = await h.runsMod.waitForRun(r1.id)
  const turn1Ms = Math.round(performance.now() - t1Start)
  assert.equal(d1.status, 'succeeded')

  const t2Start = performance.now()
  const r2 = h.runsMod.startRun({ prompt: 'Second turn while intake would hang', trigger: 'ui', conversationKey: 'chat-drop' })
  const d2 = await h.runsMod.waitForRun(r2.id)
  const turn2Ms = Math.round(performance.now() - t2Start)
  assert.equal(d2.status, 'succeeded')

  return { turn1Ms, turn2Ms, prepTimeoutMs: 250 }
})
delete process.env.JARVIS_PREP_TIMEOUT_MS

const results = [normal1x, huge50, multiChat, slowNet, droppedNet]
console.log(JSON.stringify(results, null, 2))
