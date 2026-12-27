import test from 'node:test'
import assert from 'node:assert/strict'
import { createConnection } from 'node:net'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { loadModule, tick } from './load-module.mjs'

async function codexFixture({ request } = {}) {
  const { AsyncQueue, SteeringChannel, SteeringClosedError } = await loadModule('src/main/providers/steering.ts')
  const processes = []
  const requests = []
  let seq = 0
  let timezone = 'UTC'
  let warmSessions = true

  class Rpc {
    events = new AsyncQueue()
    closed = false
    constructor(_bin, env, cwd) {
      this.env = env
      this.cwd = cwd
      this.id = ++seq
      processes.push(this)
    }
    async request(method, args) {
      requests.push({ rpcId: this.id, method, args })
      if (request) {
        const res = await request(method, args, this)
        if (res !== undefined) return res
      }
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'account/rateLimits/read') return { rateLimits: { primary: { usedPercent: 10, resetsAt: 2000000000 } } }
      if (method.startsWith('thread/')) return { thread: { id: args.threadId ?? `thread-${this.id}` } }
      if (method === 'turn/start') return { turn: { id: `turn-${requests.length}` } }
      return {}
    }
    notify() {}
    emit(method, params) {
      const event = { method, params }
      this.onNotification?.(event)
      this.events.push(event)
    }
    get isClosed() { return this.closed }
    close() { this.closed = true; this.events.end() }
  }

  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './steering': { SteeringClosedError },
    './codex-rpc': { CodexRpc: Rpc },
    '../auth': { codexBinary: () => 'codex' },
    '../config': { cfg: () => ({ providers: { codex: { warmSessions } }, timezone }) }
  })

  const runTurn = async (patch = {}, onTurn) => {
    const steering = new SteeringChannel()
    const abort = patch.abort ?? new AbortController()
    const timing = {}
    const seen = []
    const runId = patch.runId ?? `run-${Math.random().toString(36).slice(2, 8)}`
    const token = patch.token ?? randomBytes(32).toString('hex')
    const socket = patch.socket ?? '/tmp/jarvis.sock'
    const opts = {
      runId,
      prompt: patch.prompt ?? 'hello',
      cwd: patch.cwd ?? '/tmp',
      model: patch.model ?? 'gpt-5.4-mini',
      context: patch.context ?? 'ctx',
      env: { PATH: '/usr/bin', JARVIS_RUN_ID: runId, ...(patch.extraEnv ?? {}) },
      mcpServers: patch.mcpServers ?? {
        harness: {
          type: 'stdio',
          command: process.execPath,
          args: ['/fake/harness-mcp.js'],
          env: { ELECTRON_RUN_AS_NODE: '1', JARVIS_SOCKET: socket, JARVIS_RUN_ID: runId, JARVIS_RUN_TOKEN: token }
        }
      },
      gate: async () => ({ allow: true }),
      signal: abort.signal,
      steering,
      timing: (p) => Object.assign(timing, p),
      ...patch
    }
    const done = (async () => {
      for await (const ev of codexProvider.run(opts)) seen.push(ev)
      return seen
    })()
    await tick()
    const rpc = processes.at(-1)
    const lastTurn = [...requests].reverse().find(r => r.method === 'turn/start' && r.rpcId === rpc.id)
    const threadId = lastTurn?.args.threadId ?? patch.resume ?? `thread-${rpc.id}`
    const turnId = `turn-${requests.length}`
    if (onTurn) await onTurn({ rpc, threadId, turnId, abort, seen, done })
    else {
      rpc.emit('item/completed', { threadId, turnId, item: { id: 'a', type: 'agentMessage', text: 'ok', phase: 'final_answer' } })
      rpc.emit('turn/completed', { threadId, turnId, turn: { id: turnId, status: 'completed' } })
      await done
    }
    return { rpc, threadId, turnId, timing, seen, runId, token, done, abort }
  }

  return { codexProvider, processes, requests, runTurn, setTimezone: (tz) => { timezone = tz }, setWarmSessions: (v) => { warmSessions = v } }
}

test('Codex warm session reuses process across unique per-run env and harness tokens, skipping redundant RPCs', async () => {
  const f = await codexFixture()
  const bindings = []
  const makeBinder = (targetRunId) => (sourceRunId, sourceToken) => {
    const entry = { sourceRunId, sourceToken, targetRunId, released: false }
    bindings.push(entry)
    return () => { entry.released = true }
  }

  const r1 = await f.runTurn({ runId: 'run-1', token: 'tok-1', bindHarnessCapability: makeBinder('run-1') })
  assert.equal(f.processes.length, 1)
  assert.equal(r1.timing.warmHit, false)
  assert.equal(bindings.length, 0, 'cold start does not need an alias')

  const reqsBefore2 = f.requests.length
  const r2 = await f.runTurn({ runId: 'run-2', token: 'tok-2', resume: r1.threadId, bindHarnessCapability: makeBinder('run-2') })
  assert.equal(f.processes.length, 1, 'turn 2 reuses parked process')
  assert.equal(r2.rpc, r1.rpc)
  assert.equal(r2.timing.warmHit, true)
  assert.equal(r2.timing.spawnMs, 0)
  assert.ok(r2.seen.some(e => e.type === 'system' && e.data.warmSession === true))
  assert.deepEqual(f.requests.slice(reqsBefore2).map(r => r.method), ['turn/start'], 'warm hit skips initialize, account/read, rateLimits/read, and thread/resume')
  assert.deepEqual(bindings[0], { sourceRunId: 'run-1', sourceToken: 'tok-1', targetRunId: 'run-2', released: true })

  // Turn 3 still binds the ORIGINAL spawn credentials (run-1/tok-1), not run-2/tok-2.
  const r3 = await f.runTurn({ runId: 'run-3', token: 'tok-3', resume: r1.threadId, bindHarnessCapability: makeBinder('run-3') })
  assert.equal(f.processes.length, 1)
  assert.equal(r3.timing.warmHit, true)
  assert.deepEqual(bindings[1], { sourceRunId: 'run-1', sourceToken: 'tok-1', targetRunId: 'run-3', released: true })

  f.codexProvider.discard(r1.threadId)
})

test('Codex fails closed and respawns if harness credentials differ without bindHarnessCapability', async () => {
  const f = await codexFixture()
  const r1 = await f.runTurn({ runId: 'run-1', token: 'tok-1' })
  const r2 = await f.runTurn({ runId: 'run-2', token: 'tok-2', resume: r1.threadId })
  assert.equal(f.processes.length, 2)
  assert.equal(r1.rpc.closed, true)
  assert.equal(r2.timing.warmHit, false)
  f.codexProvider.discard(r2.threadId)
})

test('changing socket path, model, cwd, non-run env, timezone, mcpServers, or harnessOnly invalidates the warm process', async () => {
  for (const patch of [
    { socket: '/tmp/other.sock' },
    { model: 'gpt-5.4' },
    { cwd: '/var/tmp' },
    { extraEnv: { CUSTOM: 'changed' } },
    { timezone: 'America/New_York' },
    { mcpServers: { harness: { type: 'stdio', command: process.execPath, args: ['/fake/harness-mcp.js'], env: { ELECTRON_RUN_AS_NODE: '1', JARVIS_SOCKET: '/tmp/jarvis.sock', JARVIS_RUN_ID: 'run-2', JARVIS_RUN_TOKEN: 'tok-2' } }, extra: { type: 'http', url: 'http://127.0.0.1:9999/mcp' } } },
    { harnessOnly: true, mcpServers: { harness: { type: 'stdio', command: process.execPath, args: ['/fake/harness-mcp.js'], env: { ELECTRON_RUN_AS_NODE: '1', JARVIS_SOCKET: '/tmp/jarvis.sock', JARVIS_RUN_ID: 'run-2', JARVIS_RUN_TOKEN: 'tok-2' } } } }
  ]) {
    const f = await codexFixture({
      request: async (method) => {
        if (method === 'mcpServerStatus/list') return { data: [{ name: 'harness', runtimeStatus: 'connected', tools: { harness_ops: {}, harness_call: {}, harness_save_state: {} }, toolsError: null }] }
      }
    })
    const binder = () => () => {}
    const r1 = await f.runTurn({ runId: 'run-1', token: 'tok-1', bindHarnessCapability: binder })
    if (patch.timezone) f.setTimezone(patch.timezone)
    if (patch.harnessOnly) {
      // harnessOnly uses mcpServerStatus/list mock; run via codexProvider directly
      const r2 = await f.runTurn({ runId: 'run-2', token: 'tok-2', resume: r1.threadId, bindHarnessCapability: binder, ...patch })
      assert.equal(f.processes.length, 2)
      assert.equal(r1.rpc.closed, true)
      assert.equal(r2.timing.warmHit, false)
    } else {
      const r2 = await f.runTurn({ runId: 'run-2', token: 'tok-2', resume: r1.threadId, bindHarnessCapability: binder, ...patch })
      assert.equal(f.processes.length, 2)
      assert.equal(r1.rpc.closed, true)
      assert.equal(r2.timing.warmHit, false)
      f.codexProvider.discard(r2.threadId)
    }
  }
})

test('warm pool evicts least-recently-used sessions beyond WARM_POOL_MAX (6)', async () => {
  const f = await codexFixture()
  const sessions = []
  for (let i = 0; i < 8; i++) {
    const r = await f.runTurn({ runId: `run-${i}`, token: `tok-${i}`, bindHarnessCapability: () => () => {} })
    sessions.push(r)
  }
  assert.equal(sessions[0].rpc.closed, true, 'oldest session evicted')
  assert.equal(sessions[1].rpc.closed, true, 'second-oldest session evicted')
  for (let i = 2; i < 8; i++) {
    assert.equal(sessions[i].rpc.closed, false, `recent session ${i} stays warm`)
    f.codexProvider.discard(sessions[i].threadId)
  }
})

test('dead parked process during turn/start transparently respawns cold and resumes the same thread', async () => {
  let failNextTurnStart = false
  const f = await codexFixture({
    request: async (method, _args, rpc) => {
      if (method === 'turn/start' && failNextTurnStart) {
        failNextTurnStart = false
        rpc.close()
        throw new Error('Codex app-server closed')
      }
    }
  })
  let releases = 0
  const r1 = await f.runTurn({ runId: 'run-1', token: 'tok-1', bindHarnessCapability: () => () => { releases++ } })
  failNextTurnStart = true
  const r2 = await f.runTurn({ runId: 'run-2', token: 'tok-2', resume: r1.threadId, bindHarnessCapability: () => () => { releases++ } })
  assert.equal(f.processes.length, 2, 'respawned a fresh CodexRpc process')
  assert.equal(r1.rpc.closed, true, 'dead warm process was closed')
  assert.equal(releases, 1, 'warm capability alias released before cold respawn')
  assert.equal(r2.timing.warmHit, false, 'cold retry reported warmHit=false')
  assert.ok(f.requests.some(r => r.rpcId === f.processes[1].id && r.method === 'thread/resume'), 'cold respawn reopened the saved thread via thread/resume')
  assert.equal(r2.threadId, r1.threadId, 'preserved the saved threadId')
  assert.equal(r2.seen.find(e => e.type === 'result')?.isError, false, 'completed turn after cold respawn')
  f.codexProvider.discard(r2.threadId)
})

test('control socket attributes reused harness MCP calls to the active run and rejects parked, wrong-token, and STOPPED calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ctrl-warm-'))
  const sockPath = join(dir, 'control.sock')
  const toolCalls = []
  const gateCalls = []

  // Minimal in-memory capability store matching runs.ts semantics, wired to real control.ts
  const { timingSafeEqual } = await import('node:crypto')
  const activeRuns = new Map()
  const aliases = new Map()

  const resolveRunCapability = (id, token) => {
    const given = Buffer.from(token ?? '')
    const direct = id ? activeRuns.get(id) : undefined
    if (direct && !direct.finished) {
      const expected = Buffer.from(direct.token)
      if (expected.length && given.length === expected.length && timingSafeEqual(given, expected)) return id
      throw new Error('Invalid run capability. Start a new Jarvis run.')
    }
    const alias = id ? aliases.get(id) : undefined
    if (alias && activeRuns.get(alias.activeRunId) && !activeRuns.get(alias.activeRunId).finished) {
      const expected = Buffer.from(alias.token)
      if (expected.length && given.length === expected.length && timingSafeEqual(given, expected)) return alias.activeRunId
    }
    throw new Error('Invalid run capability. Start a new Jarvis run.')
  }

  const bind = (sourceRunId, sourceToken, activeRunId) => {
    const entry = { token: sourceToken, activeRunId }
    aliases.set(sourceRunId, entry)
    return () => { if (aliases.get(sourceRunId) === entry) aliases.delete(sourceRunId) }
  }

  const control = await loadModule('src/main/control.ts', {
    electron: { dialog: { showMessageBox: async () => ({ response: 0 }) } },
    './paths': { paths: { socket: sockPath } },
    './doctor': {},
    './correction-evals': {},
    './harness-tools': {
      HARNESS_TOOL_DEFS: [],
      runHarnessTool: async (tool, args, runId) => { toolCalls.push({ tool, args, runId }); return `ran:${runId}` }
    },
    './runs': {
      assertRunCapability: resolveRunCapability,
      runKind: () => 'task',
      runGate: (id) => activeRuns.get(id)?.gate ?? null,
      startRun: () => { throw new Error('unused') },
      waitForRun: async () => { throw new Error('unused') }
    }
  })

  const sendControl = (payload) => new Promise((resolve, reject) => {
    const s = createConnection(sockPath)
    let buf = ''
    s.setEncoding('utf8')
    s.on('connect', () => s.write(JSON.stringify(payload) + '\n'))
    s.on('data', (chunk) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        s.end()
        resolve(JSON.parse(buf.slice(0, nl)))
      }
    })
    s.on('error', reject)
  })

  control.startControlServer()
  await new Promise(r => setTimeout(r, 40))

  try {
    const f = await codexFixture()
    const tok1 = randomBytes(32).toString('hex')
    const tok2 = randomBytes(32).toString('hex')

    // Turn 1: active run-1
    const abort1 = new AbortController()
    activeRuns.set('run-1', {
      token: tok1,
      finished: false,
      gate: {
        signal: abort1.signal,
        gate: async (tool, input) => { gateCalls.push({ runId: 'run-1', tool, input }); return { allow: true } }
      }
    })
    const r1 = await f.runTurn({ runId: 'run-1', token: tok1, socket: sockPath })
    activeRuns.get('run-1').finished = true

    // While parked (idle): run-1's credentials MUST be rejected!
    const whileParked = await sendControl({ id: 1, op: '__call', tool: 'harness_call', args: { op: 'ping' }, runId: 'run-1', token: tok1 })
    assert.match(whileParked.error, /Invalid run capability/)

    // Turn 2: active run-2 reuses run-1's warm process; harness-mcp still sends run-1/tok1
    const abort2 = new AbortController()
    activeRuns.set('run-2', {
      token: tok2,
      finished: false,
      gate: {
        signal: abort2.signal,
        gate: async (tool, input, sig) => {
          gateCalls.push({ runId: 'run-2', tool, input, aborted: sig.aborted })
          return sig.aborted ? { allow: false, message: 'Run was cancelled.' } : { allow: true }
        }
      }
    })

    await f.runTurn(
      {
        runId: 'run-2',
        token: tok2,
        socket: sockPath,
        resume: r1.threadId,
        abort: abort2,
        bindHarnessCapability: (srcId, srcTok) => bind(srcId, srcTok, 'run-2')
      },
      async ({ rpc, threadId, turnId, done }) => {
        // Wrong token must be rejected even while run-2 is active
        const badTok = await sendControl({ id: 2, op: '__call', tool: 'harness_call', args: { op: 'ping' }, runId: 'run-1', token: 'wrong-token' })
        assert.match(badTok.error, /Invalid run capability/)

        // Valid harness-mcp credentials (run-1/tok1) attribute and gate against run-2!
        const ok = await sendControl({ id: 3, op: '__call', tool: 'harness_call', args: { op: 'ping' }, runId: 'run-1', token: tok1 })
        assert.equal(ok.error, undefined)
        assert.equal(ok.result, 'ran:run-2')
        assert.equal(toolCalls.at(-1).runId, 'run-2')
        assert.equal(gateCalls.at(-1).runId, 'run-2')

        // STOP (abort run-2): immediately releases binding so stale calls fail!
        abort2.abort()
        await tick()
        const afterStop = await sendControl({ id: 4, op: '__call', tool: 'harness_call', args: { op: 'ping' }, runId: 'run-1', token: tok1 })
        assert.match(afterStop.error, /Invalid run capability/)
        assert.equal(rpc.closed, true, 'stopped run closes the process instead of parking it')
        await done.catch(() => undefined)
      }
    )
  } finally {
    control.stopControlServer()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a real CodexRpc child killed mid-idle is detected and respawned on the next turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-codex-kill-'))
  const fakeBin = join(dir, 'fake-codex')
  writeFileSync(fakeBin, `#!${process.execPath}
const readline = require('node:readline')
let turn = 0
const send = m => process.stdout.write(JSON.stringify(m) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.id === undefined) return
  if (m.method === 'initialize') return send({ id: m.id, result: { pid: process.pid } })
  if (m.method === 'account/read') return send({ id: m.id, result: { account: { type: 'chatgpt' } } })
  if (m.method === 'account/rateLimits/read') return send({ id: m.id, result: {} })
  if (m.method.startsWith('thread/')) return send({ id: m.id, result: { thread: { id: m.params?.threadId || 'real-thread' } } })
  if (m.method === 'turn/start') {
    const turnId = 't-' + (++turn)
    const threadId = m.params.threadId
    send({ id: m.id, result: { turn: { id: turnId } } })
    send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'i-' + turn, type: 'agentMessage', text: 'pid:' + process.pid, phase: 'final_answer' } } })
    send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
    return
  }
  send({ id: m.id, result: {} })
})
rl.on('close', () => process.exit(0))
`, 'utf8')
  chmodSync(fakeBin, 0o755)

  try {
    const { CodexRpc } = await loadModule('src/main/providers/codex-rpc.ts')
    const pids = []
    class Tracked extends CodexRpc {
      constructor(bin, env, cwd, overrides) {
        super(bin, env, cwd, overrides)
        pids.push(this.child.pid)
      }
    }
    const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
      './codex-rpc': { CodexRpc: Tracked },
      '../auth': { codexBinary: () => fakeBin },
      '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }) }
    })

    const run = async (runId, resume) => {
      const timing = {}
      const events = await Array.fromAsync(codexProvider.run({
        runId, prompt: 'ping', cwd: dir, model: 'gpt-5.4-mini', context: 'ctx', resume,
        env: { PATH: process.env.PATH ?? '', JARVIS_RUN_ID: runId },
        mcpServers: { harness: { type: 'stdio', command: process.execPath, args: ['/fake'], env: { ELECTRON_RUN_AS_NODE: '1', JARVIS_SOCKET: '/tmp/s', JARVIS_RUN_ID: runId, JARVIS_RUN_TOKEN: randomBytes(16).toString('hex') } } },
        gate: async () => ({ allow: true }),
        signal: new AbortController().signal,
        steering: { register() {}, async close() {} },
        bindHarnessCapability: () => () => {},
        timing: p => Object.assign(timing, p)
      }))
      return { events, timing, sessionId: events.find(e => e.type === 'session').sessionId }
    }

    const r1 = await run('r1', null)
    assert.equal(pids.length, 1)
    assert.equal(r1.timing.warmHit, false)

    // Kill the parked child mid-idle
    process.kill(pids[0], 'SIGKILL')
    await new Promise(r => setTimeout(r, 80))

    const r2 = await run('r2', r1.sessionId)
    assert.equal(pids.length, 2, 'killed parked child was detected and respawned')
    assert.equal(r2.timing.warmHit, false)
    assert.equal(r2.events.at(-1).text, `pid:${pids[1]}`)

    // Next turn on the respawned child IS a warm hit
    const r3 = await run('r3', r2.sessionId)
    assert.equal(pids.length, 2)
    assert.equal(r3.timing.warmHit, true)
    assert.equal(r3.events.at(-1).text, `pid:${pids[1]}`)

    codexProvider.discard(r3.sessionId)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('end-to-end runs.ts + codex.ts + control.ts: warm turn reuses process, attributes harness calls to current run, and blocks after STOP', async () => {
  const { EventEmitter } = await import('node:events')
  const { AsyncQueue, SteeringClosedError } = await loadModule('src/main/providers/steering.ts')
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-e2e-warm-'))
  const sockPath = join(dir, 'control.sock')
  const processes = []
  let spawnedHarnessEnv = null
  let onTurnStart = null
  let turnSeq = 0

  class Rpc {
    events = new AsyncQueue()
    closed = false
    constructor() { processes.push(this) }
    async request(method, args) {
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'account/rateLimits/read') return { rateLimits: {} }
      if (method.startsWith('thread/')) {
        spawnedHarnessEnv ??= args.config?.mcp_servers?.harness?.env ?? null
        return { thread: { id: args.threadId ?? 'e2e-thread' } }
      }
      if (method === 'turn/start') {
        const turnId = `turn-${++turnSeq}`
        const threadId = args.threadId
        if (onTurnStart) void onTurnStart({ rpc: this, threadId, turnId })
        else queueMicrotask(() => {
          this.events.push({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm', type: 'agentMessage', text: 'ok', phase: 'final_answer' } } })
          this.events.push({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
        })
        return { turn: { id: turnId } }
      }
      return {}
    }
    notify() {}
    get isClosed() { return this.closed }
    close() { this.closed = true; this.events.end() }
  }

  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './steering': { SteeringClosedError },
    './codex-rpc': { CodexRpc: Rpc },
    '../auth': { codexBinary: () => 'codex' },
    '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }) }
  })

  const runsMap = new Map()
  const conversations = new Map()
  const bus = new EventEmitter()
  const config = { defaultProvider: 'codex', providers: { claude: {}, codex: {} }, maxConcurrentRuns: 2, maxRunMinutes: 5, failover: false, timezone: 'UTC' }
  const db = {
    kvGet: () => null,
    getRun: (id) => runsMap.get(id) ?? null,
    insertRun: (r) => { runsMap.set(r.id, { ...r }); return r },
    updateRun: (id, patch) => { const r = { ...runsMap.get(id), ...patch }; runsMap.set(id, r); return r },
    appendEvent() {}, forgetSeq() {},
    getConversation: (key) => conversations.get(key) ?? null,
    listRuns: ({ conversationKey, limit = 100 }) => [...runsMap.values()].filter(r => !conversationKey || r.conversationKey === conversationKey).slice(0, limit),
    upsertConversation: (key, provider, sessionId, cwd, context) => conversations.set(key, { provider, sessionId, cwd, context }),
    insertApproval() {}
  }
  const runsMod = await loadModule('src/main/runs.ts', {
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus },
    './db': db,
    './config': { cfg: () => config, defaultCwd: () => dir, DIRECT_OPS: new Set(), files: { mcp: { value: { mcpServers: {} } } } },
    './env': { agentEnv: (extra = {}) => ({ PATH: '/usr/bin', ...extra }) },
    './memory': { buildContext: () => 'ctx', refreshContextMemory: (c) => ({ context: c, update: '' }) },
    './context': { memoryHints: () => [] },
    './models': { resolveModel: async (_p, ref) => ref ?? undefined },
    './faults': { recordFault: () => null },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './paths': { expandHome: (x) => x, paths: { socket: sockPath } },
    './providers/claude': { claudeProvider: { id: 'claude', async *run() {} } },
    './providers/codex': { codexProvider },
    './ops': { invoke: async () => 'ok' }
  })

  const toolCalls = []
  const control = await loadModule('src/main/control.ts', {
    electron: { dialog: { showMessageBox: async () => ({ response: 0 }) } },
    './paths': { paths: { socket: sockPath } },
    './doctor': {},
    './correction-evals': {},
    './harness-tools': {
      HARNESS_TOOL_DEFS: [],
      runHarnessTool: async (tool, args, runId) => { toolCalls.push({ tool, args, runId }); return `ok:${runId}` }
    },
    './runs': runsMod
  })

  const sendControl = (payload) => new Promise((resolve, reject) => {
    const s = createConnection(sockPath)
    let buf = ''
    s.setEncoding('utf8')
    s.on('connect', () => s.write(JSON.stringify(payload) + '\n'))
    s.on('data', (chunk) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl >= 0) { s.end(); resolve(JSON.parse(buf.slice(0, nl))) }
    })
    s.on('error', reject)
  })

  control.startControlServer()
  await new Promise(r => setTimeout(r, 40))

  try {
    // Turn 1: cold spawn
    const r1 = runsMod.startRun({ prompt: 'first', provider: 'codex', trigger: 'ui', conversationKey: 'conv-e2e' })
    const done1 = await runsMod.waitForRun(r1.id)
    assert.equal(done1.status, 'succeeded')
    assert.equal(processes.length, 1)
    assert.ok(spawnedHarnessEnv?.JARVIS_RUN_ID === r1.id && spawnedHarnessEnv?.JARVIS_RUN_TOKEN)

    // Parked between turns: old credentials must be rejected
    const parkedRes = await sendControl({ id: 1, op: '__call', tool: 'harness_call', args: { op: 'x' }, runId: spawnedHarnessEnv.JARVIS_RUN_ID, token: spawnedHarnessEnv.JARVIS_RUN_TOKEN })
    assert.match(parkedRes.error, /Invalid run capability/)

    // Turn 2: warm hit on same conversation
    let r2Id = null
    onTurnStart = async ({ rpc, threadId, turnId }) => {
      // Simulate harness-mcp.js (still holding turn 1's env) calling the control socket during turn 2
      const res = await sendControl({ id: 2, op: '__call', tool: 'harness_call', args: { op: 'x' }, runId: spawnedHarnessEnv.JARVIS_RUN_ID, token: spawnedHarnessEnv.JARVIS_RUN_TOKEN })
      assert.equal(res.error, undefined)
      assert.equal(res.result, `ok:${r2Id}`)
      assert.equal(toolCalls.at(-1).runId, r2Id)
      rpc.events.push({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm2', type: 'agentMessage', text: 'second', phase: 'final_answer' } } })
      rpc.events.push({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
    }
    const r2 = runsMod.startRun({ prompt: 'second', provider: 'codex', trigger: 'ui', conversationKey: 'conv-e2e' })
    r2Id = r2.id
    const done2 = await runsMod.waitForRun(r2.id)
    assert.equal(done2.status, 'succeeded')
    assert.equal(processes.length, 1, 'turn 2 reused the parked CodexRpc process')

    // Turn 3: cancel (STOP) mid-turn -> immediately revokes alias!
    let stopChecked
    onTurnStart = async () => {
      runsMod.cancelRun(r3.id)
      const afterStop = await sendControl({ id: 3, op: '__call', tool: 'harness_call', args: { op: 'x' }, runId: spawnedHarnessEnv.JARVIS_RUN_ID, token: spawnedHarnessEnv.JARVIS_RUN_TOKEN })
      assert.match(afterStop.error, /Invalid run capability/)
      stopChecked()
    }
    const stopDone = new Promise(r => { stopChecked = r })
    const r3 = runsMod.startRun({ prompt: 'third', provider: 'codex', trigger: 'ui', conversationKey: 'conv-e2e' })
    const done3 = await runsMod.waitForRun(r3.id)
    await stopDone
    assert.equal(done3.status, 'cancelled')
    assert.equal(processes[0].closed, true)
  } finally {
    control.stopControlServer()
    codexProvider.discard('e2e-thread')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Codex fails closed and respawns when bindHarnessCapability refuses binding (returns null)', async () => {
  const f = await codexFixture()
  const r1 = await f.runTurn({ runId: 'run-1', token: 'tok-1', bindHarnessCapability: () => () => {} })
  assert.equal(f.processes.length, 1)
  assert.equal(r1.rpc.closed, false)

  const r2 = await f.runTurn({ runId: 'run-2', token: 'tok-2', resume: r1.threadId, bindHarnessCapability: () => null })
  assert.equal(f.processes.length, 2, 'refused binding forces cold respawn')
  assert.equal(r1.rpc.closed, true, 'parked process discarded when binding fails')
  assert.equal(r2.timing.warmHit, false)
  f.codexProvider.discard(r2.threadId)
})

test('config kill switch (providers.codex.warmSessions: false) falls back to cold spawns and discards parked sessions', async () => {
  const f = await codexFixture()
  const binder = () => () => {}
  // Turn 1 parks normally while warmSessions is true (default)
  const r1 = await f.runTurn({ runId: 'run-1', token: 'tok-1', bindHarnessCapability: binder })
  assert.equal(r1.rpc.closed, false, 'turn 1 parks when warmSessions is enabled')

  // Flip kill switch off -> turn 2 discards parked session, cold-spawns, and does not park after completion
  f.setWarmSessions(false)
  const r2 = await f.runTurn({ runId: 'run-2', token: 'tok-2', resume: r1.threadId, bindHarnessCapability: binder })
  assert.equal(f.processes.length, 2, 'cold-spawned when kill switch is off')
  assert.equal(r1.rpc.closed, true, 'previously parked process was discarded')
  assert.equal(r2.timing.warmHit, false)
  assert.equal(r2.rpc.closed, true, 'turn 2 did not park while kill switch is off')

  // Turn 3 also cold-spawns
  const r3 = await f.runTurn({ runId: 'run-3', token: 'tok-3', resume: r1.threadId, bindHarnessCapability: binder })
  assert.equal(f.processes.length, 3)
  assert.equal(r3.timing.warmHit, false)
  assert.equal(r3.rpc.closed, true)

  // Disabling warmSessions mid-turn prevents parking when that turn finishes
  f.setWarmSessions(true)
  const r4 = await f.runTurn({ runId: 'run-4', token: 'tok-4', bindHarnessCapability: binder }, async ({ rpc, threadId, turnId, done }) => {
    f.setWarmSessions(false)
    rpc.emit('item/completed', { threadId, turnId, item: { id: 'a', type: 'agentMessage', text: 'ok', phase: 'final_answer' } })
    rpc.emit('turn/completed', { threadId, turnId, turn: { id: turnId, status: 'completed' } })
    await done
  })
  assert.equal(r4.rpc.closed, true, 'disabling warmSessions mid-turn closes process instead of parking')
})

test('aborting a warm turn revokes capability binding immediately and never parks the process', async () => {
  const f = await codexFixture()
  let activeBindings = 0
  const binder = () => {
    activeBindings++
    let released = false
    return () => { if (!released) { released = true; activeBindings-- } }
  }
  const r1 = await f.runTurn({ runId: 'run-1', token: 'tok-1', bindHarnessCapability: binder })
  assert.equal(activeBindings, 0)
  assert.equal(r1.rpc.closed, false)

  await f.runTurn({ runId: 'run-2', token: 'tok-2', resume: r1.threadId, bindHarnessCapability: binder }, async ({ abort, done }) => {
    assert.equal(activeBindings, 1, 'binding active while warm turn is running')
    abort.abort()
    assert.equal(activeBindings, 0, 'binding revoked synchronously on abort')
    await done
  })
  assert.equal(r1.rpc.closed, true, 'aborted warm process closed and never parked')

  const r3 = await f.runTurn({ runId: 'run-3', token: 'tok-3', resume: r1.threadId, bindHarnessCapability: binder })
  assert.equal(f.processes.length, 2, 'next turn cold-spawns after abort')
  assert.equal(r3.timing.warmHit, false)
  f.codexProvider.discard(r3.threadId)
})

test('real CodexRpc child killed mid-turn revokes binding, does not park, and next turn respawns cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-codex-midturn-kill-'))
  const bin = join(dir, 'fake-codex.mjs')
  const pidFile = join(dir, 'pids.log')
  const holdFlag = join(dir, 'hold-turn')
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
appendFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n')
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
let tSeq = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  if (msg.method === 'initialize') return send({ id: msg.id, result: {} })
  if (msg.method === 'account/read') return send({ id: msg.id, result: { account: { type: 'chatgpt' } } })
  if (msg.method === 'account/rateLimits/read') return send({ id: msg.id, result: { rateLimits: {} } })
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    return send({ id: msg.id, result: { thread: { id: msg.params?.threadId ?? 'thread-midturn' } } })
  }
  if (msg.method === 'turn/start') {
    const turnId = 'turn-' + (++tSeq)
    const threadId = msg.params.threadId
    send({ id: msg.id, result: { turn: { id: turnId } } })
    if (existsSync(${JSON.stringify(holdFlag)})) return
    send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm', type: 'agentMessage', text: 'ok', phase: 'final_answer' } } })
    send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
  }
})
`)
  chmodSync(bin, 0o755)

  const { AsyncQueue, SteeringChannel, SteeringClosedError } = await loadModule('src/main/providers/steering.ts')
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './steering': { AsyncQueue, SteeringClosedError },
    '../auth': { codexBinary: () => bin },
    '../config': { cfg: () => ({ providers: { codex: { warmSessions: true } }, timezone: 'UTC' }) }
  })

  const { readFileSync, unlinkSync } = await import('node:fs')
  let activeBindings = 0
  const binder = () => {
    activeBindings++
    let released = false
    return () => { if (!released) { released = true; activeBindings-- } }
  }
  const makeOpts = (runId, token, resume, timing) => ({
    runId,
    prompt: 'hi',
    cwd: dir,
    model: 'gpt-5.4-mini',
    context: 'ctx',
    resume,
    env: { ...process.env, JARVIS_RUN_ID: runId },
    mcpServers: { harness: { type: 'stdio', command: process.execPath, args: ['/fake/harness-mcp.js'], env: { ELECTRON_RUN_AS_NODE: '1', JARVIS_SOCKET: '/tmp/j.sock', JARVIS_RUN_ID: runId, JARVIS_RUN_TOKEN: token } } },
    gate: async () => ({ allow: true }),
    signal: new AbortController().signal,
    steering: new SteeringChannel(),
    timing: (p) => Object.assign(timing, p),
    bindHarnessCapability: binder
  })

  try {
    // Turn 1: cold spawn & park
    const t1 = {}
    for await (const _ of codexProvider.run(makeOpts('r1', 't1', undefined, t1))) {}
    assert.equal(t1.warmHit, false)
    const pid1 = Number(readFileSync(pidFile, 'utf8').trim().split('\n')[0])

    // Turn 2: warm hit, then SIGKILL mid-turn after turn/start
    writeFileSync(holdFlag, '1')
    const t2 = {}
    await assert.rejects(async () => {
      for await (const ev of codexProvider.run(makeOpts('r2', 't2', 'thread-midturn', t2))) {
        if (ev.type === 'session') {
          assert.equal(activeBindings, 1, 'binding active mid-turn')
          process.kill(pid1, 'SIGKILL')
        }
      }
    }, /exited|closed|stopped/i)
    assert.equal(t2.warmHit, true)
    assert.equal(activeBindings, 0, 'binding revoked after mid-turn crash')

    // Turn 3: respawns cleanly into a fresh live process
    unlinkSync(holdFlag)
    const t3 = {}
    let gotResult = false
    for await (const ev of codexProvider.run(makeOpts('r3', 't3', 'thread-midturn', t3))) {
      if (ev.type === 'result' && !ev.isError) gotResult = true
    }
    assert.equal(t3.warmHit, false, 'respawned cold after mid-turn crash')
    assert.equal(gotResult, true, 'turn 3 completed cleanly')
    const pids = readFileSync(pidFile, 'utf8').trim().split('\n').map(Number)
    assert.equal(pids.length, 2)
    assert.notEqual(pids[0], pids[1])
  } finally {
    codexProvider.discard('thread-midturn')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('LRU eviction actually kills the evicted real OS child process while keeping recent 6 alive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-codex-lru-kill-'))
  const bin = join(dir, 'fake-codex.mjs')
  const pidFile = join(dir, 'pids.log')
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
appendFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n')
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
let tSeq = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  if (msg.method === 'initialize') return send({ id: msg.id, result: {} })
  if (msg.method === 'account/read') return send({ id: msg.id, result: { account: { type: 'chatgpt' } } })
  if (msg.method === 'account/rateLimits/read') return send({ id: msg.id, result: { rateLimits: {} } })
  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thread-' + process.pid } } })
  if (msg.method === 'turn/start') {
    const turnId = 'turn-' + (++tSeq)
    const threadId = msg.params.threadId
    send({ id: msg.id, result: { turn: { id: turnId } } })
    send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm', type: 'agentMessage', text: 'ok', phase: 'final_answer' } } })
    send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
  }
})
`)
  chmodSync(bin, 0o755)

  const { AsyncQueue, SteeringChannel, SteeringClosedError } = await loadModule('src/main/providers/steering.ts')
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './steering': { AsyncQueue, SteeringClosedError },
    '../auth': { codexBinary: () => bin },
    '../config': { cfg: () => ({ providers: { codex: { warmSessions: true } }, timezone: 'UTC' }) }
  })

  const { readFileSync } = await import('node:fs')
  const isAlive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  const threadIds = []
  try {
    for (let i = 0; i < 7; i++) {
      let tid = null
      for await (const ev of codexProvider.run({
        runId: `lru-${i}`,
        prompt: 'hi',
        cwd: dir,
        model: 'gpt-5.4-mini',
        context: 'ctx',
        env: { ...process.env, JARVIS_RUN_ID: `lru-${i}` },
        mcpServers: {},
        gate: async () => ({ allow: true }),
        signal: new AbortController().signal,
        steering: new SteeringChannel()
      })) {
        if (ev.type === 'session') tid = ev.sessionId
      }
      threadIds.push(tid)
    }
    const pids = readFileSync(pidFile, 'utf8').trim().split('\n').map(Number)
    assert.equal(pids.length, 7)
    // Wait briefly for OS process termination after stdin close / SIGTERM
    const deadline = Date.now() + 2000
    while (isAlive(pids[0]) && Date.now() < deadline) await new Promise(r => setTimeout(r, 25))
    assert.equal(isAlive(pids[0]), false, 'evicted oldest OS child process must actually exit')
    for (let i = 1; i < 7; i++) {
      assert.equal(isAlive(pids[i]), true, `recent parked child ${i} (pid ${pids[i]}) stays alive`)
    }
  } finally {
    for (const tid of threadIds) if (tid) codexProvider.discard(tid)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('concurrent warm runs on different threads never cross capabilities and finished-run tokens are rejected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-codex-concurrent-'))
  const sockPath = join(dir, 'control.sock')
  const dbPath = join(dir, 'jarvis.db')
  const toolCalls = []
  const processes = []
  const spawnedByThread = new Map()
  let seq = 0

  const { AsyncQueue, SteeringClosedError } = await loadModule('src/main/providers/steering.ts')
  let onTurnStart = null

  class MockCodexRpc {
    events = new AsyncQueue()
    closed = false
    constructor(_bin, env, cwd) {
      this.id = ++seq
      this.env = env
      this.cwd = cwd
      this.threadId = `conc-thread-${this.id}`
      processes.push(this)
    }
    async request(method, args) {
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'account/rateLimits/read') return { rateLimits: {} }
      if (method === 'thread/start') {
        const hEnv = args?.config?.mcp_servers?.harness?.env
        if (hEnv) spawnedByThread.set(this.threadId, { runId: hEnv.JARVIS_RUN_ID, token: hEnv.JARVIS_RUN_TOKEN })
        return { thread: { id: this.threadId } }
      }
      if (method === 'thread/resume') return { thread: { id: args.threadId } }
      if (method === 'turn/start') {
        const turnId = `turn-${this.id}-${Math.random().toString(36).slice(2, 6)}`
        const threadId = args.threadId
        if (onTurnStart) {
          void Promise.resolve(onTurnStart({ rpc: this, threadId, turnId }))
        } else {
          queueMicrotask(() => {
            this.events.push({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm', type: 'agentMessage', text: 'ok', phase: 'final_answer' } } })
            this.events.push({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
          })
        }
        return { turn: { id: turnId } }
      }
      return {}
    }
    notify() {}
    get isClosed() { return this.closed }
    close() { this.closed = true; this.events.end() }
  }

  const { EventEmitter } = await import('node:events')
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './steering': { SteeringClosedError },
    './codex-rpc': { CodexRpc: MockCodexRpc },
    '../auth': { codexBinary: () => 'codex' },
    '../config': { cfg: () => ({ providers: { codex: { warmSessions: true } }, timezone: 'UTC' }) }
  })

  const runsMap = new Map()
  const conversations = new Map()
  const bus = new EventEmitter()
  const config = { defaultProvider: 'codex', providers: { claude: {}, codex: { warmSessions: true } }, maxConcurrentRuns: 4, maxRunMinutes: 5, failover: false, timezone: 'UTC' }
  const db = {
    kvGet: () => null,
    getRun: (id) => runsMap.get(id) ?? null,
    insertRun: (r) => { runsMap.set(r.id, { ...r }); return r },
    updateRun: (id, patch) => { const r = { ...runsMap.get(id), ...patch }; runsMap.set(id, r); return r },
    appendEvent() {}, forgetSeq() {},
    getConversation: (key) => conversations.get(key) ?? null,
    listRuns: ({ conversationKey, limit = 100 }) => [...runsMap.values()].filter(r => !conversationKey || r.conversationKey === conversationKey).slice(0, limit),
    upsertConversation: (key, provider, sessionId, cwd, context) => conversations.set(key, { provider, sessionId, cwd, context }),
    insertApproval() {}
  }
  const runsMod = await loadModule('src/main/runs.ts', {
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus },
    './db': db,
    './config': { cfg: () => config, defaultCwd: () => dir, DIRECT_OPS: new Set(), files: { mcp: { value: { mcpServers: {} } } } },
    './env': { agentEnv: (extra = {}) => ({ PATH: '/usr/bin', ...extra }) },
    './memory': { buildContext: () => 'ctx', refreshContextMemory: (c) => ({ context: c, update: '' }) },
    './context': { memoryHints: () => [] },
    './models': { resolveModel: async (_p, ref) => ref ?? undefined },
    './faults': { recordFault: () => null },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './paths': { expandHome: (x) => x, paths: { socket: sockPath } },
    './providers/claude': { claudeProvider: { id: 'claude', async *run() {} } },
    './providers/codex': { codexProvider },
    './ops': { invoke: async () => 'ok' }
  })

  const control = await loadModule('src/main/control.ts', {
    electron: { dialog: { showMessageBox: async () => ({ response: 0 }) } },
    './paths': { paths: { socket: sockPath } },
    './doctor': {},
    './correction-evals': {},
    './harness-tools': {
      HARNESS_TOOL_DEFS: [],
      runHarnessTool: async (tool, args, runId) => { toolCalls.push({ tool, args, runId }); return `ok:${runId}` }
    },
    './runs': runsMod
  })

  const sendControl = (payload) => new Promise((resolve, reject) => {
    const s = createConnection(sockPath)
    let buf = ''
    s.setEncoding('utf8')
    s.on('connect', () => s.write(JSON.stringify(payload) + '\n'))
    s.on('data', (chunk) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl >= 0) { s.end(); resolve(JSON.parse(buf.slice(0, nl))) }
    })
    s.on('error', reject)
  })

  control.startControlServer()
  await new Promise(r => setTimeout(r, 40))

  try {
    // Warm up two independent threads: conv-A and conv-B
    const rA1 = runsMod.startRun({ prompt: 'A1', provider: 'codex', trigger: 'ui', conversationKey: 'conv-A' })
    const rB1 = runsMod.startRun({ prompt: 'B1', provider: 'codex', trigger: 'ui', conversationKey: 'conv-B' })
    const [dA1, dB1] = await Promise.all([runsMod.waitForRun(rA1.id), runsMod.waitForRun(rB1.id)])
    assert.equal(dA1.status, 'succeeded')
    assert.equal(dB1.status, 'succeeded')
    assert.equal(processes.length, 2)
    const authA = spawnedByThread.get(dA1.sessionId)
    const authB = spawnedByThread.get(dB1.sessionId)
    assert.ok(authA && authB && authA.runId !== authB.runId)

    // Both finished-run tokens rejected while parked
    const pA = await sendControl({ id: 1, op: '__call', tool: 'harness_call', args: { op: 'a' }, runId: authA.runId, token: authA.token })
    const pB = await sendControl({ id: 2, op: '__call', tool: 'harness_call', args: { op: 'b' }, runId: authB.runId, token: authB.token })
    assert.match(pA.error, /Invalid run capability/)
    assert.match(pB.error, /Invalid run capability/)

    // Now start rA2 and rB2 CONCURRENTLY, holding both open until both have checked out their warm processes
    const inFlight = new Map()
    let bothStarted
    const bothReady = new Promise(r => { bothStarted = r })
    onTurnStart = ({ rpc, threadId, turnId }) => {
      inFlight.set(threadId, { rpc, threadId, turnId })
      if (inFlight.size === 2) bothStarted()
    }
    const rA2 = runsMod.startRun({ prompt: 'A2', provider: 'codex', trigger: 'ui', conversationKey: 'conv-A' })
    const rB2 = runsMod.startRun({ prompt: 'B2', provider: 'codex', trigger: 'ui', conversationKey: 'conv-B' })
    await bothReady
    assert.equal(processes.length, 2, 'both concurrent turns reused their own warm processes')

    // Calls from thread A's harness child attribute strictly to rA2; thread B's strictly to rB2
    const callA = await sendControl({ id: 3, op: '__call', tool: 'harness_call', args: { op: 'from-A' }, runId: authA.runId, token: authA.token })
    const callB = await sendControl({ id: 4, op: '__call', tool: 'harness_call', args: { op: 'from-B' }, runId: authB.runId, token: authB.token })
    assert.equal(callA.result, `ok:${rA2.id}`, 'thread A credentials must execute under rA2, never rA1 or rB2')
    assert.equal(callB.result, `ok:${rB2.id}`, 'thread B credentials must execute under rB2, never rB1 or rA2')

    // Crossed token (A's runId with B's token) must be rejected
    const crossed = await sendControl({ id: 5, op: '__call', tool: 'harness_call', args: { op: 'cross' }, runId: authA.runId, token: authB.token })
    assert.match(crossed.error, /Invalid run capability/)

    // Finish rA2 while rB2 is STILL running: rA1's token must be rejected immediately and cannot authorize calls for rB2!
    const aTurn = inFlight.get(dA1.sessionId)
    aTurn.rpc.events.push({ method: 'item/completed', params: { threadId: aTurn.threadId, turnId: aTurn.turnId, item: { id: 'mA', type: 'agentMessage', text: 'doneA', phase: 'final_answer' } } })
    aTurn.rpc.events.push({ method: 'turn/completed', params: { threadId: aTurn.threadId, turnId: aTurn.turnId, turn: { id: aTurn.turnId, status: 'completed' } } })
    const dA2 = await runsMod.waitForRun(rA2.id)
    assert.equal(dA2.status, 'succeeded')

    const staleA = await sendControl({ id: 6, op: '__call', tool: 'harness_call', args: { op: 'stale-A' }, runId: authA.runId, token: authA.token })
    assert.match(staleA.error, /Invalid run capability/, 'finished run A token rejected while run B is still active')

    // rB2 is unaffected and still attributed to rB2
    const stillB = await sendControl({ id: 7, op: '__call', tool: 'harness_call', args: { op: 'still-B' }, runId: authB.runId, token: authB.token })
    assert.equal(stillB.result, `ok:${rB2.id}`)

    // Finish rB2 -> now B's token is also rejected
    const bTurn = inFlight.get(dB1.sessionId)
    bTurn.rpc.events.push({ method: 'item/completed', params: { threadId: bTurn.threadId, turnId: bTurn.turnId, item: { id: 'mB', type: 'agentMessage', text: 'doneB', phase: 'final_answer' } } })
    bTurn.rpc.events.push({ method: 'turn/completed', params: { threadId: bTurn.threadId, turnId: bTurn.turnId, turn: { id: bTurn.turnId, status: 'completed' } } })
    const dB2 = await runsMod.waitForRun(rB2.id)
    assert.equal(dB2.status, 'succeeded')

    const staleB = await sendControl({ id: 8, op: '__call', tool: 'harness_call', args: { op: 'stale-B' }, runId: authB.runId, token: authB.token })
    assert.match(staleB.error, /Invalid run capability/)
  } finally {
    control.stopControlServer()
    for (const p of processes) codexProvider.discard(p.threadId)
    rmSync(dir, { recursive: true, force: true })
  }
})
