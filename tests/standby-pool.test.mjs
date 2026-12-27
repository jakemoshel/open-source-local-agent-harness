import test from 'node:test'
import assert from 'node:assert/strict'
import * as os from 'node:os'
import { loadModule } from './load-module.mjs'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const steering = () => ({ register() {}, async close() {} })
// Keep standby behavior independent of memory pressure on the build machine.
const fixtureOS = { ...os, freemem: () => 2 * 1024 ** 3, totalmem: () => 16 * 1024 ** 3 }

/** Stand-in Claude Code SDK Query in streaming-input mode. */
class FakeClaudeProcess {
  constructor(prompt, options, id, { emitInitEarly = false, apiKeySource = 'oauth', turnDelayMs = 0, dieOnFirstUser = false } = {}) {
    Object.assign(this, {
      id, options, sessionId: options.resume ?? `S${id}`, prompts: [], out: [], waiters: [],
      done: false, closed: false, emitInitEarly, apiKeySource, turnDelayMs, dieOnFirstUser
    })
    if (emitInitEarly) this.emitInit()
    void this.pump(prompt)
  }
  emitInit() {
    if (this._initSent) return
    this._initSent = true
    this.emit({
      type: 'system', subtype: 'init', apiKeySource: this.apiKeySource,
      session_id: this.sessionId, model: this.options.model ?? 'm', tools: [], mcp_servers: [], cwd: this.options.cwd, claude_code_version: 'test'
    })
  }
  emit(value) { const w = this.waiters.shift(); if (w) w({ value, done: false }); else this.out.push(value) }
  kill() { this.done = true; for (const w of this.waiters.splice(0)) w({ value: undefined, done: true }) }
  next() {
    if (this.out.length) return Promise.resolve({ value: this.out.shift(), done: false })
    if (this.done) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve) => this.waiters.push(resolve))
  }
  [Symbol.asyncIterator]() { return this }
  close() { this.closed = true; this.kill() }
  interrupt() { this.interrupted = true; this.kill() }
  async pump(prompt) {
    for await (const m of prompt) {
      if (this.done) return
      if (this.dieOnFirstUser) { this.kill(); return }
      const text = m.message.content
      this.prompts.push(text)
      this.emitInit()
      if (this.turnDelayMs > 0) await wait(this.turnDelayMs)
      await this.onTurn?.(m)
      this.emit({ type: 'assistant', session_id: this.sessionId, message: { content: [{ type: 'text', text: `echo ${text}` }] } })
      this.emit({ type: 'result', subtype: 'success', is_error: false, result: `echo ${text}`, usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1, user_message_uuids: [m.uuid], session_id: this.sessionId })
    }
    this.exited = true
    this.kill()
  }
}

async function createClaudeFixture({ config = {}, nextProcOpts = () => ({}) } = {}) {
  const procs = []
  const harnessCalls = []
  const state = { config: { standbyPool: true, providers: { claude: { loadProjectSettings: false } }, timezone: 'UTC', ...config } }
  const mod = await loadModule('src/main/providers/claude.ts', {
    'node:os': fixtureOS,
    '@anthropic-ai/claude-agent-sdk': {
      query: ({ prompt, options }) => {
        const p = new FakeClaudeProcess(prompt, options, procs.length + 1, nextProcOpts(procs.length))
        procs.push(p)
        return p
      },
      createSdkMcpServer: (s) => s,
      tool: (name, description, schema, handler) => ({ name, handler })
    },
    '../auth': { claudeBinary: () => '/fake/claude' },
    '../config': { cfg: () => state.config },
    '../harness-tools': {
      HARNESS_TOOL_DEFS: [{ name: 'ops' }, { name: 'call' }, { name: 'save_state' }],
      runHarnessTool: async (...args) => { harnessCalls.push(args); return 'ok' }
    }
  })
  const run = async (o = {}) => {
    const timing = {}
    const events = await Array.fromAsync(mod.claudeProvider.run({
      runId: 'run-default',
      prompt: 'hi',
      cwd: '/tmp',
      context: 'SOUL v1',
      env: { PATH: '/usr/bin', JARVIS_RUN_ID: o.runId ?? 'run-default' },
      mcpServers: {},
      gate: async () => ({ allow: true }),
      signal: new AbortController().signal,
      steering: steering(),
      keepWarm: false,
      timing: (p) => Object.assign(timing, p),
      ...o
    }))
    return { events, timing }
  }
  return { ...mod, procs, harnessCalls, state, run }
}

async function createCodexFixture({ config = {}, rateLimitsDelayMs = 0, accountType = 'chatgpt', onRequest, codexBinary = () => '/fake/codex' } = {}) {
  const { AsyncQueue } = await loadModule('src/main/providers/steering.ts')
  const procs = []
  const state = {
    config: { standbyPool: true, providers: { codex: {} }, timezone: 'UTC', ...config },
    accountType
  }
  class FakeCodexRpc {
    constructor(bin, env, cwd) {
      this.id = procs.length + 1
      this.bin = bin
      this.env = { ...env }
      this.cwd = cwd
      this.events = new AsyncQueue()
      this.requests = []
      this.closed = false
      procs.push(this)
    }
    get isClosed() { return this.closed }
    notify() {}
    close() {
      if (this.closed) return
      this.closed = true
      this.events.end()
    }
    async request(method, params) {
      if (this.closed) throw new Error('Codex app-server is closed')
      this.requests.push({ method, params })
      if (onRequest) {
        const custom = await onRequest(this, method, params)
        if (custom !== undefined) return custom
      }
      if (method === 'initialize') return { serverInfo: { name: 'fake' } }
      if (method === 'account/read') return { account: { type: state.accountType } }
      if (method === 'account/rateLimits/read') {
        if (rateLimitsDelayMs > 0) await wait(rateLimitsDelayMs)
        return { rateLimits: { primary: { usedPercent: 15, resetsAt: 2000000000 } } }
      }
      if (method === 'thread/start') {
        return { thread: { id: `T${this.id}-${this.requests.length}` } }
      }
      if (method === 'turn/start') {
        const threadId = params.threadId
        const turnId = `turn-${this.id}-${this.requests.length}`
        setTimeout(() => {
          if (this.closed) return
          this.events.push({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'hello' } })
          this.events.push({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm1', type: 'agentMessage', text: 'hello', phase: 'final_answer' } } })
          this.events.push({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
        }, 5)
        return { turn: { id: turnId } }
      }
      return {}
    }
  }
  const mod = await loadModule('src/main/providers/codex.ts', {
    'node:os': fixtureOS,
    './codex-rpc': { CodexRpc: FakeCodexRpc },
    '../auth': { codexBinary },
    '../config': { cfg: () => state.config }
  })
  const run = async (o = {}) => {
    const runId = o.runId ?? 'codex-run'
    const token = o.token ?? `tok-${runId}`
    const timing = {}
    const events = await Array.fromAsync(mod.codexProvider.run({
      runId,
      prompt: 'hi',
      cwd: '/tmp',
      model: 'gpt-5.4-mini',
      resume: null,
      context: 'SOUL v1',
      env: { PATH: '/usr/bin', JARVIS_RUN_ID: runId },
      mcpServers: {
        harness: {
          type: 'stdio',
          command: process.execPath,
          args: ['/fake/harness-mcp.js'],
          env: { JARVIS_SOCKET: '/tmp/s.sock', JARVIS_RUN_ID: runId, JARVIS_RUN_TOKEN: token }
        }
      },
      gate: async () => ({ allow: true }),
      signal: new AbortController().signal,
      steering: steering(),
      keepWarm: false,
      timing: (p) => Object.assign(timing, p),
      ...o
    }))
    return { events, timing }
  }
  return { ...mod, procs, state, run }
}

function withEnv(vars, fn) {
  const saved = {}
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = String(v)
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
}

test('Claude standby replenishes when idle without prior runId, denies tools while idle, and binds claiming run', async () => {
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '10', JARVIS_STANDBY_MIN_FREE_MB: '0' }, async () => {
    const f = await createClaudeFixture({ nextProcOpts: () => ({ emitInitEarly: true }) })
    try {
      const r1 = await f.run({ runId: 'run-1', prompt: 'first' })
      assert.equal(r1.timing.warmHit, false)
      assert.equal(f.procs.length, 1)

      await wait(40)
      assert.equal(f.procs.length, 2, 'one standby spawned after idle delay')
      const standbyProc = f.procs[1]
      assert.equal(standbyProc.options.env.JARVIS_RUN_ID, undefined, 'standby must never carry prior JARVIS_RUN_ID')

      // While idle in standby, PreToolUse must fail closed
      const idleDecision = await standbyProc.options.hooks.PreToolUse[0].hooks[0](
        { hook_event_name: 'PreToolUse', tool_name: 'Bash' }, '', { signal: new AbortController().signal }
      )
      assert.equal(idleDecision.hookSpecificOutput.permissionDecision, 'deny')

      // Second fresh run claims the standby and binds its own runId & gate
      let claimedDecision
      standbyProc.onTurn = async () => {
        await standbyProc.options.mcpServers.harness.tools[1].handler({ op: 'ping' })
        claimedDecision = await standbyProc.options.hooks.PreToolUse[0].hooks[0](
          { hook_event_name: 'PreToolUse', tool_name: 'Bash' }, '', { signal: new AbortController().signal }
        )
      }
      const r2 = await f.run({
        runId: 'run-2',
        prompt: 'second',
        gate: async () => ({ allow: false, message: 'denied-by-run-2' })
      })
      assert.equal(r2.timing.warmHit, true)
      assert.equal(r2.timing.spawnMs, 0)
      assert.equal(f.procs.length, 2, 'reused standby without spawning a 3rd process during claim')
      assert.equal(f.harnessCalls[0][2], 'run-2', 'harness tool attributed to claiming run')
      assert.equal(claimedDecision.hookSpecificOutput.permissionDecision, 'deny')
      assert.equal(claimedDecision.hookSpecificOutput.permissionDecisionReason, 'denied-by-run-2')
      assert.ok(r2.events.some((e) => e.type === 'session' && e.sessionId === standbyProc.sessionId))
    } finally {
      f.claudeProvider.invalidateStandby()
    }
  })
})

test('Claude does not prewarm standby with shared MCP headers from a finished run', async () => {
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '10', JARVIS_STANDBY_MIN_FREE_MB: '0' }, async () => {
    const f = await createClaudeFixture({ nextProcOpts: () => ({ emitInitEarly: true }) })
    try {
      const { events } = await f.run({
        runId: 'run-1',
        mcpServers: { shared: { type: 'http', url: 'http://localhost/mcp/shared', headers: { 'X-Jarvis-Run-Id': 'run-1' } } }
      })
      assert.ok(events.some(e => e.type === 'result' && !e.isError))
      await wait(40)
      assert.equal(f.procs.length, 1)
    } finally {
      f.claudeProvider.invalidateStandby()
    }
  })
})

test('Claude standby discards non-subscription auth during pre-warm and invalidates on context/model/MCP/env changes', async () => {
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '10', JARVIS_STANDBY_MIN_FREE_MB: '0' }, async () => {
    // 1. Bad apiKeySource during early init discards standby
    {
      const f = await createClaudeFixture({
        nextProcOpts: (idx) => ({ emitInitEarly: idx === 1, apiKeySource: idx === 1 ? 'apiKey' : 'oauth' })
      })
      try {
        await f.run({ runId: 'r1' })
        await wait(40)
        assert.equal(f.procs.length, 2)
        assert.equal(f.procs[1].closed, true, 'non-subscription standby must be discarded')
        const r2 = await f.run({ runId: 'r2' })
        assert.equal(r2.timing.warmHit, false)
        assert.equal(f.procs.length, 3)
      } finally {
        f.claudeProvider.invalidateStandby()
      }
    }

    // 2. Context (SOUL/skills), model, MCP, and env changes all invalidate standby
    for (const change of [
      { context: 'SOUL v2 (changed)' },
      { model: 'claude-opus-4-6' },
      { mcpServers: { docs: { type: 'http', url: 'http://127.0.0.1:9/docs' } } },
      { env: { PATH: '/usr/bin', LOGIN_ENV: 'updated' } }
    ]) {
      const f = await createClaudeFixture()
      try {
        await f.run({ runId: 'r1' })
        await wait(40)
        assert.equal(f.procs.length, 2)
        const r2 = await f.run({ runId: 'r2', ...change })
        assert.equal(r2.timing.warmHit, false, `expected cold spawn when ${Object.keys(change)[0]} changed`)
        assert.equal(f.procs[1].closed, true, 'stale standby must be closed')
        assert.equal(f.procs.length, 3)
      } finally {
        f.claudeProvider.invalidateStandby()
      }
    }
  })
})

test('Claude concurrent race for one standby hands it to exactly one run, and dead standby retries cold transparently', async () => {
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '10', JARVIS_STANDBY_MIN_FREE_MB: '0' }, async () => {
    // 1. Concurrent race
    {
      const f = await createClaudeFixture({ nextProcOpts: () => ({ turnDelayMs: 20 }) })
      try {
        await f.run({ runId: 'seed' })
        await wait(40)
        assert.equal(f.procs.length, 2)
        const [a, b] = await Promise.all([f.run({ runId: 'race-a', prompt: 'A' }), f.run({ runId: 'race-b', prompt: 'B' })])
        assert.equal(Number(a.timing.warmHit) + Number(b.timing.warmHit), 1, 'exactly one concurrent run claims the single standby')
        assert.equal(f.procs.length, 3)
      } finally {
        f.claudeProvider.invalidateStandby()
      }
    }

    // 2. Standby dies right as user message arrives -> transparent cold retry preserves queued steering follow-ups
    {
      const { SteeringChannel } = await loadModule('src/main/providers/steering.ts')
      const f = await createClaudeFixture({
        nextProcOpts: (idx) => ({ dieOnFirstUser: idx === 1 })
      })
      try {
        await f.run({ runId: 'seed' })
        await wait(40)
        assert.equal(f.procs.length, 2)
        const ch = new SteeringChannel()
        const queued = ch.send('follow-up')
        const r = await f.run({ runId: 'after-dead', prompt: 'hello', steering: ch })
        await queued
        assert.equal(f.procs.length, 3, 'retried cold after standby died before yielding')
        assert.deepEqual(f.procs[2].prompts, ['hello', 'follow-up'])
        assert.equal(r.events.at(-1).text, 'echo follow-up')
      } finally {
        f.claudeProvider.invalidateStandby()
      }
    }
  })
})

test('Claude standby honors standbyPool: false, idle expiry, and memory pressure', async () => {
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '10', JARVIS_STANDBY_IDLE_MS: '45', JARVIS_STANDBY_MIN_FREE_MB: '0' }, async () => {
    // 1. Idle expiry
    const f = await createClaudeFixture()
    try {
      await f.run({ runId: 'r1' })
      await wait(30)
      assert.equal(f.procs.length, 2)
      assert.equal(f.procs[1].closed, false)
      await wait(60)
      assert.equal(f.procs[1].closed, true, 'idle standby closed after TTL')
    } finally {
      f.claudeProvider.invalidateStandby()
    }

    // 2. Kill switch standbyPool: false
    const f2 = await createClaudeFixture({ config: { standbyPool: false } })
    try {
      await f2.run({ runId: 'r1' })
      await wait(40)
      assert.equal(f2.procs.length, 1, 'no standby spawned when standbyPool is false')
    } finally {
      f2.claudeProvider.invalidateStandby()
    }
  })

  // 3. Memory pressure blocks standby spawn
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '10', JARVIS_STANDBY_MIN_FREE_MB: '999999999' }, async () => {
    const f = await createClaudeFixture()
    try {
      await f.run({ runId: 'r1' })
      await wait(40)
      assert.equal(f.procs.length, 1, 'no standby spawned under memory pressure')
    } finally {
      f.claudeProvider.invalidateStandby()
    }
  })
})

test('Codex account/rateLimits/read runs off the critical path without blocking thread/start and still emits rateLimits', async () => {
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '5000' }, async () => {
    const order = []
    let resolveLimits
    const f = await createCodexFixture({
      config: { standbyPool: false },
      onRequest: async (rpc, method) => {
        order.push(method)
        if (method === 'account/rateLimits/read') {
          return await new Promise((r) => { resolveLimits = r })
        }
        if (method === 'turn/start') {
          // Resolve rateLimits before turn/completed fires so we verify it is delivered during the turn
          setTimeout(() => resolveLimits?.({ rateLimits: { primary: { usedPercent: 42, resetsAt: 2000000000 } } }), 1)
          const threadId = 'T-nb'
          const turnId = 'turn-nb'
          setTimeout(() => {
            rpc.events.push({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'fast' } })
            rpc.events.push({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm1', type: 'agentMessage', text: 'fast', phase: 'final_answer' } } })
            rpc.events.push({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
          }, 25)
          return { turn: { id: turnId } }
        }
        if (method === 'thread/start') return { thread: { id: 'T-nb' } }
      }
    })
    const { events } = await f.run({ runId: 'nb-1' })
    assert.ok(order.indexOf('thread/start') > -1 && order.indexOf('turn/start') > -1, 'thread/start and turn/start ran while account/rateLimits/read was still pending')
    const rateEv = events.find((e) => e.type === 'system' && e.data?.rateLimits)
    assert.ok(rateEv, 'rateLimits system event still delivered once resolved')
    assert.equal(rateEv.data.rateLimits.rateLimits.primary.usedPercent, 42)
  })
})

test('Codex drops stale account/rateLimits/read reply when a newer native account/rateLimits/updated arrives first', async () => {
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '5000' }, async () => {
    let resolveLimits
    const f = await createCodexFixture({
      config: { standbyPool: false },
      onRequest: async (rpc, method) => {
        if (method === 'account/rateLimits/read') {
          return await new Promise((r) => { resolveLimits = r })
        }
        if (method === 'thread/start') return { thread: { id: 'T-race' } }
        if (method === 'turn/start') {
          const threadId = 'T-race'
          const turnId = 'turn-race'
          // Simulate same-chunk delivery: reply promise resolves AND native exhaustion notification arrives synchronously
          setTimeout(() => {
            resolveLimits?.({ rateLimits: { primary: { usedPercent: 10, resetsAt: 2000000000 } } })
            const nativeUpdate = { method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 100, resetsAt: 2000000999 } } } }
            rpc.onNotification?.(nativeUpdate)
            rpc.events.push(nativeUpdate)
            setTimeout(() => {
              rpc.events.push({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm1', type: 'agentMessage', text: 'done', phase: 'final_answer' } } })
              rpc.events.push({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
            }, 10)
          }, 5)
          return { turn: { id: turnId } }
        }
      }
    })
    const { events } = await f.run({ runId: 'race-rl' })
    const rateEvents = events.filter((e) => e.type === 'system' && e.data?.rateLimits)
    assert.equal(rateEvents.length, 1, 'stale read reply must not overwrite newer native update')
    assert.equal(rateEvents[0].data.rateLimits.rateLimits.primary.usedPercent, 100)
  })
})

test('Codex flushes late account/rateLimits/read snapshot when a fast turn completes before the read resolves', async () => {
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '5000' }, async () => {
    let resolveLimits
    const f = await createCodexFixture({
      config: { standbyPool: false },
      onRequest: async (rpc, method) => {
        if (method === 'account/rateLimits/read') {
          return await new Promise((r) => { resolveLimits = r })
        }
        if (method === 'thread/start') return { thread: { id: 'T-fast' } }
        if (method === 'turn/start') {
          const threadId = 'T-fast'
          const turnId = 'turn-fast'
          // Turn finishes immediately, before the slow account/rateLimits/read resolves.
          setTimeout(() => {
            rpc.events.push({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm1', type: 'agentMessage', text: 'quick', phase: 'final_answer' } } })
            rpc.events.push({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
          }, 5)
          setTimeout(() => {
            resolveLimits?.({ rateLimits: { primary: { usedPercent: 100, resetsAt: 2000001234 } } })
          }, 40)
          return { turn: { id: turnId } }
        }
      }
    })
    const { events } = await f.run({ runId: 'fast-turn-rl' })
    const rateEv = events.find((e) => e.type === 'system' && e.data?.rateLimits)
    assert.ok(rateEv, 'late account/rateLimits/read snapshot must still be emitted')
    assert.equal(rateEv.data.rateLimits.rateLimits.primary.usedPercent, 100)
  })
})

test('Codex standby pre-warms only initialize+account/read with zero harness token, binds claiming run token at thread/start', async () => {
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '10', JARVIS_STANDBY_MIN_FREE_MB: '0' }, async () => {
    const f = await createCodexFixture()
    try {
      const r1 = await f.run({ runId: 'c-1', token: 'secret-tok-1' })
      assert.equal(r1.timing.warmHit, false)
      assert.equal(f.procs.length, 1)

      await wait(40)
      assert.equal(f.procs.length, 2, 'one Codex standby spawned after idle delay')
      const sb = f.procs[1]
      assert.equal(sb.env.JARVIS_RUN_ID, undefined, 'Codex standby process env has no JARVIS_RUN_ID')
      assert.deepEqual(sb.requests.map((r) => r.method), ['initialize', 'account/read'], 'standby never calls thread/start before claim')

      // Claim with a different runId and fresh token
      const r2 = await f.run({ runId: 'c-2', token: 'secret-tok-2' })
      assert.equal(r2.timing.warmHit, true)
      assert.equal(r2.timing.spawnMs, 0)
      assert.equal(f.procs.length, 2)
      const threadReq = sb.requests.find((r) => r.method === 'thread/start')
      assert.ok(threadReq, 'claiming run called thread/start on standby')
      assert.equal(threadReq.params.config.mcp_servers.harness.env.JARVIS_RUN_ID, 'c-2')
      assert.equal(threadReq.params.config.mcp_servers.harness.env.JARVIS_RUN_TOKEN, 'secret-tok-2')
    } finally {
      f.codexProvider.invalidateStandby()
    }
  })
})

test('Codex verifies cold and standby binaries on the run PATH and keys standby by the verified binary', async () => {
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '10', JARVIS_STANDBY_MIN_FREE_MB: '0' }, async () => {
    let cached = '/fake/old-codex'
    let installed = null
    const f = await createCodexFixture({ codexBinary: (opts) => {
      assert.equal(typeof opts === 'string' ? opts : opts.path, '/usr/bin')
      if (typeof opts === 'object' && opts.verify) cached = installed
      return cached
    } })
    try {
      await assert.rejects(f.run(), /Codex CLI not found/)
      assert.equal(f.procs.length, 0)

      cached = '/fake/old-codex'
      installed = '/fake/new-codex'
      const first = await f.run({ runId: 'first' })
      assert.equal(first.timing.warmHit, false)
      assert.equal(f.procs[0].bin, installed)

      await wait(40)
      assert.equal(f.procs[1]?.bin, installed)
      const second = await f.run({ runId: 'second' })
      assert.equal(second.timing.warmHit, true)
      assert.equal(f.procs.length, 2)
    } finally {
      f.codexProvider.invalidateStandby()
    }
  })
})

test('Codex standby rejects bad auth, handles concurrent race, and recovers from dead standby', async () => {
  await withEnv({ JARVIS_STANDBY_REPLENISH_MS: '10', JARVIS_STANDBY_MIN_FREE_MB: '0' }, async () => {
    // 1. Auth expires before standby pre-warm -> standby discarded
    {
      const f = await createCodexFixture()
      try {
        await f.run({ runId: 'auth-1' })
        f.state.accountType = 'apiKey'
        await wait(40)
        assert.equal(f.procs.length, 2)
        assert.equal(f.procs[1].closed, true, 'unauthenticated standby discarded')
      } finally {
        f.codexProvider.invalidateStandby()
      }
    }

    // 2. Concurrent race for single Codex standby
    {
      const f = await createCodexFixture()
      try {
        await f.run({ runId: 'seed' })
        await wait(40)
        assert.equal(f.procs.length, 2)
        const [a, b] = await Promise.all([f.run({ runId: 'race-a' }), f.run({ runId: 'race-b' })])
        assert.equal(Number(a.timing.warmHit) + Number(b.timing.warmHit), 1, 'exactly one concurrent run claims Codex standby')
        assert.equal(f.procs.length, 3)
      } finally {
        f.codexProvider.invalidateStandby()
      }
    }

    // 3. Dead standby during thread/start retries cold transparently
    {
      let failOnce = true
      const f = await createCodexFixture({
        onRequest: async (rpc, method) => {
          if (rpc.id === 2 && method === 'thread/start' && failOnce) {
            failOnce = false
            rpc.close()
            throw new Error('Codex app-server closed')
          }
        }
      })
      try {
        await f.run({ runId: 'seed' })
        await wait(40)
        assert.equal(f.procs.length, 2)
        const r = await f.run({ runId: 'recover' })
        assert.equal(f.procs.length, 3, 'cold fallback spawned after standby died on thread/start')
        assert.equal(r.events.at(-1).text, 'hello')
      } finally {
        f.codexProvider.invalidateStandby()
      }
    }
  })
})
