import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { randomBytes, randomUUID } from 'node:crypto'
import { loadModule } from './load-module.mjs'

/**
 * Reproducible benchmark for Codex warm-session reuse (turn-2 time-to-first-output).
 * Spawns a real child process implementing the Codex app-server JSON-RPC protocol so
 * OS spawn overhead, stdio framing, and RPC round-trips are measured end-to-end.
 *
 * Usage:
 *   node tests/codex-warm-sessions.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/codex-warm-sessions.bench.mjs
 */

const tmpDir = mkdtempSync(join(tmpdir(), 'jarvis-codex-bench-'))
const fakeCodexPath = join(tmpDir, 'fake-codex')

const fakeCodexScript = `#!${process.execPath}
const readline = require('node:readline')
const coldStartMs = Number(process.env.BENCH_COLD_START_MS || 0)
const rpcDelayMs = Number(process.env.BENCH_RPC_DELAY_MS || 0)
const turnDelayMs = Number(process.env.BENCH_TURN_DELAY_MS || 5)
const readyAt = Date.now() + coldStartMs
let turnSeq = 0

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
    const id = msg.params?.threadId || ('thread-' + process.pid + '-' + Math.random().toString(36).slice(2, 8))
    send({ id: msg.id, result: { thread: { id } } })
    return
  }
  if (msg.method === 'turn/start') {
    const threadId = msg.params?.threadId || 'thread-1'
    const turnId = 'turn-' + (++turnSeq)
    send({ id: msg.id, result: { turn: { id: turnId } } })
    setTimeout(() => {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'ok' } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm-' + turnSeq, type: 'agentMessage', text: 'ok', phase: 'final_answer' } } })
      send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
    }, turnDelayMs)
    return
  }
  send({ id: msg.id, result: {} })
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  try { void handle(JSON.parse(line)) } catch {}
})
rl.on('close', () => process.exit(0))
`

writeFileSync(fakeCodexPath, fakeCodexScript, 'utf8')
chmodSync(fakeCodexPath, 0o755)

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

async function createProvider() {
  const spawnedPids = []
  const codexRpcMod = await loadModule('src/main/providers/codex-rpc.ts')
  const BaseCodexRpc = codexRpcMod.CodexRpc
  const rpcLog = []
  class TrackedCodexRpc extends BaseCodexRpc {
    constructor(bin, env, cwd, overrides) {
      super(bin, env, cwd, overrides)
      spawnedPids.push(this.child.pid)
    }
    request(method, params) {
      rpcLog.push(method)
      return super.request(method, params)
    }
  }
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './codex-rpc': { CodexRpc: TrackedCodexRpc },
    '../auth': { codexBinary: () => fakeCodexPath },
    '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }) }
  })
  return { codexProvider, spawnedPids, rpcLog }
}

function makeRunOpts({ runId, resume, coldStartMs, rpcDelayMs, turnDelayMs = 5, keepWarm = true }) {
  const token = randomBytes(32).toString('hex')
  const timing = {}
  return {
    timing,
    opts: {
      runId,
      prompt: 'hello',
      cwd: tmpDir,
      model: 'gpt-5.4-mini',
      resume,
      context: 'Jarvis Luna day 2026-12-24',
      env: {
        PATH: process.env.PATH ?? '',
        JARVIS_RUN_ID: runId,
        BENCH_COLD_START_MS: String(coldStartMs),
        BENCH_RPC_DELAY_MS: String(rpcDelayMs),
        BENCH_TURN_DELAY_MS: String(turnDelayMs)
      },
      mcpServers: {
        harness: {
          type: 'stdio',
          command: process.execPath,
          args: ['/fake/harness-mcp.js'],
          env: {
            ELECTRON_RUN_AS_NODE: '1',
            JARVIS_SOCKET: '/tmp/jarvis.sock',
            JARVIS_RUN_ID: runId,
            JARVIS_RUN_TOKEN: token
          }
        }
      },
      gate: async () => ({ allow: true }),
      signal: new AbortController().signal,
      steering: { register() {}, async close() {} },
      bindHarnessCapability: () => () => {},
      timing: (phase) => Object.assign(timing, phase),
      keepWarm
    }
  }
}

async function runTurn(codexProvider, params) {
  const { opts, timing } = makeRunOpts(params)
  const t0 = performance.now()
  let firstOutputMs = null
  let sessionId = null
  for await (const ev of codexProvider.run(opts)) {
    if (ev.type === 'session') sessionId = ev.sessionId
    if (firstOutputMs === null && (ev.type === 'delta' || ev.type === 'text')) {
      firstOutputMs = performance.now() - t0
    }
  }
  assert.ok(sessionId, 'expected session id')
  assert.ok(firstOutputMs !== null, 'expected first output')
  return { sessionId, firstOutputMs, warmHit: !!timing.warmHit, spawnMs: timing.spawnMs }
}

async function benchColdStart({ coldStartMs, rpcDelayMs, iterations = 5 }) {
  const { codexProvider, spawnedPids, rpcLog } = await createProvider()
  const turn1Samples = []
  const turn2Samples = []
  let warmHits = 0
  const turn2Rpcs = []

  try {
    for (let i = 0; i < iterations; i++) {
      const r1 = await runTurn(codexProvider, { runId: randomUUID(), resume: null, coldStartMs, rpcDelayMs })
      turn1Samples.push(r1.firstOutputMs)

      const rpcBefore = rpcLog.length
      const r2 = await runTurn(codexProvider, { runId: randomUUID(), resume: r1.sessionId, coldStartMs, rpcDelayMs })
      turn2Samples.push(r2.firstOutputMs)
      if (r2.warmHit) warmHits++
      turn2Rpcs.push(rpcLog.slice(rpcBefore))

      codexProvider.discard(r2.sessionId)
    }
  } finally {
    // cleanup any remaining processes
  }

  return {
    coldStartMs,
    rpcDelayMs,
    iterations,
    turn1MedianMs: Number(median(turn1Samples).toFixed(1)),
    turn2MedianMs: Number(median(turn2Samples).toFixed(1)),
    warmHitRate: `${warmHits}/${iterations}`,
    spawns: spawnedPids.length,
    turn2RpcMethods: turn2Rpcs[0]
  }
}

async function benchDroppedChild() {
  const { codexProvider, spawnedPids } = await createProvider()
  const r1 = await runTurn(codexProvider, { runId: randomUUID(), resume: null, coldStartMs: 50, rpcDelayMs: 10 })
  const pid = spawnedPids.at(-1)
  try { process.kill(pid, 'SIGKILL') } catch {}
  await new Promise(r => setTimeout(r, 80))
  const r2 = await runTurn(codexProvider, { runId: randomUUID(), resume: r1.sessionId, coldStartMs: 50, rpcDelayMs: 10 })
  codexProvider.discard(r2.sessionId)
  return {
    recovered: r2.sessionId === r1.sessionId,
    warmHitAfterKill: r2.warmHit,
    spawns: spawnedPids.length,
    recoveryMs: Number(r2.firstOutputMs.toFixed(1))
  }
}

async function benchHugeAccount(threadCount = 30) {
  const { codexProvider, spawnedPids } = await createProvider()
  const sessions = []
  try {
    for (let i = 0; i < threadCount; i++) {
      const r = await runTurn(codexProvider, { runId: randomUUID(), resume: null, coldStartMs: 10, rpcDelayMs: 5 })
      sessions.push(r.sessionId)
    }
    const isAlive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
    await new Promise(r => setTimeout(r, 50))
    const aliveAfterParking = spawnedPids.filter(isAlive).length
    // Resume the most recent 6 threads
    let recentHits = 0
    const recentLatencies = []
    for (const sid of sessions.slice(-6)) {
      const r = await runTurn(codexProvider, { runId: randomUUID(), resume: sid, coldStartMs: 10, rpcDelayMs: 5 })
      if (r.warmHit) recentHits++
      recentLatencies.push(r.firstOutputMs)
    }
    return {
      threadsCreated: threadCount,
      aliveProcessesAfterParking: aliveAfterParking,
      recent6WarmHits: `${recentHits}/6`,
      recent6MedianMs: Number(median(recentLatencies).toFixed(1))
    }
  } finally {
    for (const sid of sessions) codexProvider.discard(sid)
  }
}

try {
  const results = {
    normal_50ms: await benchColdStart({ coldStartMs: 50, rpcDelayMs: 15, iterations: 5 }),
    normal_500ms: await benchColdStart({ coldStartMs: 500, rpcDelayMs: 15, iterations: 5 }),
    normal_1500ms: await benchColdStart({ coldStartMs: 1500, rpcDelayMs: 15, iterations: 3 }),
    slow_network_rpc: await benchColdStart({ coldStartMs: 500, rpcDelayMs: 150, iterations: 3 }),
    dropped_child: await benchDroppedChild(),
    huge_account_30_threads: await benchHugeAccount(30)
  }
  console.log(JSON.stringify(results, null, 2))
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}
