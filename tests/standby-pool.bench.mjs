import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { randomBytes, randomUUID } from 'node:crypto'
import { loadModule } from './load-module.mjs'

/**
 * Reproducible benchmark for cold-start standby pool (Claude + Codex) and
 * non-blocking Codex `account/rateLimits/read`.
 *
 * Drives the real `@anthropic-ai/claude-agent-sdk` `query()` and real `CodexRpc`
 * over stdio with realistic fake CLI executables so OS spawn overhead, stdio
 * framing, SDK control handshakes, and RPC round-trips are measured end-to-end.
 *
 * Usage:
 *   node tests/standby-pool.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/standby-pool.bench.mjs
 */

process.env.JARVIS_STANDBY_REPLENISH_MS = '10'
process.env.JARVIS_CLAUDE_EXIT_GRACE_MS = '1000'
process.env.JARVIS_CODEX_EXIT_GRACE_MS = '1000'

const tmpDir = mkdtempSync(join(tmpdir(), 'jarvis-standby-bench-'))
const fakeClaudePath = join(tmpDir, 'fake-claude')
const fakeCodexPath = join(tmpDir, 'fake-codex')

const fakeClaudeScript = `#!${process.execPath}
const readline = require('node:readline')
const bootMs = Number(process.env.BENCH_CLAUDE_BOOT_MS || 450)
const mcpMs = Number(process.env.BENCH_CLAUDE_MCP_MS || 0)
const apiMs = Number(process.env.BENCH_CLAUDE_API_MS || 30)
const sessionId = 'claude-s-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
let initialized = false
let initSent = false
let turnSeq = 0

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

function sendInit() {
  if (initSent) return
  initSent = true
  send({
    type: 'system',
    subtype: 'init',
    apiKeySource: 'oauth',
    session_id: sessionId,
    model: 'claude-sonnet-4-6',
    tools: ['Bash', 'Read', 'mcp__harness__call'],
    mcp_servers: mcpMs > 0 ? [{ name: 'm1', status: 'connected' }, { name: 'm2', status: 'connected' }, { name: 'm3', status: 'connected' }] : [],
    cwd: process.cwd(),
    claude_code_version: '2.1.0-bench'
  })
}

async function handle(msg) {
  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    const delay = bootMs + mcpMs
    if (delay > 0) await new Promise(r => setTimeout(r, delay))
    initialized = true
    send({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          commands: [],
          output_style: 'default',
          available_output_styles: ['default']
        }
      }
    })
    return
  }
  if (msg.type === 'control_request') {
    send({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response: {} }
    })
    return
  }
  if (msg.type === 'user') {
    if (!initialized) {
      const delay = bootMs + mcpMs
      if (delay > 0) await new Promise(r => setTimeout(r, delay))
      initialized = true
    }
    sendInit()
    turnSeq++
    if (apiMs > 0) await new Promise(r => setTimeout(r, apiMs))
    const text = 'ok-' + turnSeq
    send({
      type: 'stream_event',
      parent_tool_use_id: null,
      session_id: sessionId,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
    })
    send({
      type: 'assistant',
      parent_tool_use_id: null,
      session_id: sessionId,
      message: {
        content: [{ type: 'text', text }],
        usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
      }
    })
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      num_turns: 1,
      session_id: sessionId,
      user_message_uuids: msg.uuid ? [msg.uuid] : [],
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    })
  }
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  try { void handle(JSON.parse(line)) } catch {}
})
rl.on('close', () => process.exit(0))
`

const fakeCodexScript = `#!${process.execPath}
const readline = require('node:readline')
const bootMs = Number(process.env.BENCH_CODEX_BOOT_MS || 280)
const authMs = Number(process.env.BENCH_CODEX_AUTH_MS || 25)
const rateLimitsMs = Number(process.env.BENCH_CODEX_RATE_LIMITS_MS || 200)
const threadMs = Number(process.env.BENCH_CODEX_THREAD_MS || 10)
const turnMs = Number(process.env.BENCH_CODEX_TURN_MS || 5)
const readyAt = Date.now() + bootMs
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
    if (authMs > 0) await new Promise(r => setTimeout(r, authMs))
    send({ id: msg.id, result: { account: { type: 'chatgpt' } } })
    return
  }
  if (msg.method === 'account/rateLimits/read') {
    if (rateLimitsMs > 0) await new Promise(r => setTimeout(r, rateLimitsMs))
    send({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 12, resetsAt: 2000000000 } } } })
    return
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume' || msg.method === 'thread/fork') {
    if (threadMs > 0) await new Promise(r => setTimeout(r, threadMs))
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
    }, turnMs)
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

writeFileSync(fakeClaudePath, fakeClaudeScript, 'utf8')
writeFileSync(fakeCodexPath, fakeCodexScript, 'utf8')
chmodSync(fakeClaudePath, 0o755)
chmodSync(fakeCodexPath, 0o755)

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function readRssMb(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status)
    return m ? Number(m[1]) / 1024 : null
  } catch {
    return null
  }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

const steering = () => ({ register() {}, async close() {} })

async function createClaudeProvider(standbyPool = true) {
  const mod = await loadModule('src/main/providers/claude.ts', {
    '../auth': { claudeBinary: () => fakeClaudePath },
    '../config': {
      cfg: () => ({
        standbyPool,
        providers: { claude: { loadProjectSettings: false } },
        timezone: 'UTC'
      })
    },
    '../harness-tools': {
      HARNESS_TOOL_DEFS: [{ name: 'ops', description: '' }, { name: 'call', description: '' }, { name: 'save_state', description: '' }],
      runHarnessTool: async () => 'ok'
    }
  })
  return mod
}

async function createCodexProvider(standbyPool = true) {
  const spawnedPids = []
  const codexRpcMod = await loadModule('src/main/providers/codex-rpc.ts')
  const BaseCodexRpc = codexRpcMod.CodexRpc
  class TrackedCodexRpc extends BaseCodexRpc {
    constructor(bin, env, cwd, overrides) {
      super(bin, env, cwd, overrides)
      spawnedPids.push(this.child.pid)
    }
  }
  const mod = await loadModule('src/main/providers/codex.ts', {
    './codex-rpc': { CodexRpc: TrackedCodexRpc },
    '../auth': { codexBinary: () => fakeCodexPath },
    '../config': { cfg: () => ({ standbyPool, providers: { codex: {} }, timezone: 'UTC' }) }
  })
  return { ...mod, spawnedPids }
}

async function runClaudeTurn(provider, { runId, bootMs, mcpMs, apiMs = 30, harnessOnly = true, mcpServers = {}, context = 'Jarvis SOUL + skills', model = 'claude-sonnet-4-6' }) {
  const timing = {}
  const t0 = performance.now()
  let sysInitMs = null
  let firstApiMs = null
  let sessionId = null
  for await (const ev of provider.run({
    runId,
    prompt: 'hello',
    cwd: tmpDir,
    model,
    resume: null,
    context,
    mcpServers,
    env: {
      PATH: process.env.PATH ?? '',
      JARVIS_RUN_ID: runId,
      BENCH_CLAUDE_BOOT_MS: String(bootMs),
      BENCH_CLAUDE_MCP_MS: String(mcpMs),
      BENCH_CLAUDE_API_MS: String(apiMs)
    },
    gate: async () => ({ allow: true }),
    signal: new AbortController().signal,
    steering: steering(),
    harnessOnly,
    keepWarm: false,
    timing: p => Object.assign(timing, p)
  })) {
    if (ev.type === 'session') sessionId = ev.sessionId
    if (ev.type === 'system' && sysInitMs === null) sysInitMs = performance.now() - t0
    if (ev.type === 'delta' && firstApiMs === null) firstApiMs = performance.now() - t0
  }
  return { sysInitMs, firstApiMs, totalMs: performance.now() - t0, timing, sessionId }
}

async function runCodexTurn(provider, { runId, bootMs = 280, authMs = 25, rateLimitsMs = 200, threadMs = 10, turnMs = 5, context = 'Jarvis SOUL' }) {
  const timing = {}
  const t0 = performance.now()
  let sessionMs = null
  let firstApiMs = null
  let sawRateLimits = false
  for await (const ev of provider.run({
    runId,
    prompt: 'hello',
    cwd: tmpDir,
    model: 'gpt-5.4-mini',
    resume: null,
    context,
    mcpServers: {
      harness: {
        type: 'stdio',
        command: process.execPath,
        args: ['/fake/harness-mcp.js'],
        env: {
          JARVIS_SOCKET: '/tmp/fake.sock',
          JARVIS_RUN_ID: runId,
          JARVIS_RUN_TOKEN: randomBytes(16).toString('hex')
        }
      }
    },
    env: {
      PATH: process.env.PATH ?? '',
      JARVIS_RUN_ID: runId,
      BENCH_CODEX_BOOT_MS: String(bootMs),
      BENCH_CODEX_AUTH_MS: String(authMs),
      BENCH_CODEX_RATE_LIMITS_MS: String(rateLimitsMs),
      BENCH_CODEX_THREAD_MS: String(threadMs),
      BENCH_CODEX_TURN_MS: String(turnMs)
    },
    gate: async () => ({ allow: true }),
    signal: new AbortController().signal,
    steering: steering(),
    keepWarm: false,
    timing: p => Object.assign(timing, p)
  })) {
    if (ev.type === 'session' && sessionMs === null) sessionMs = performance.now() - t0
    if (ev.type === 'delta' && firstApiMs === null) firstApiMs = performance.now() - t0
    if (ev.type === 'system' && ev.data?.rateLimits) sawRateLimits = true
  }
  return { sessionMs, firstApiMs, totalMs: performance.now() - t0, timing, sawRateLimits }
}

const wait = (ms) => new Promise(r => setTimeout(r, ms))

async function benchClaude(label, { bootMs, mcpMs, harnessOnly, mcpServers, turns = 4, idleWaitMs }) {
  const { claudeProvider } = await createClaudeProvider(true)
  // Turn 0 warms the recipe
  await runClaudeTurn(claudeProvider, { runId: `seed-${randomUUID()}`, bootMs, mcpMs, harnessOnly, mcpServers })
  const sysInits = []
  const firstApis = []
  let warmHits = 0
  for (let i = 0; i < turns; i++) {
    await wait(idleWaitMs)
    const r = await runClaudeTurn(claudeProvider, { runId: `r-${i}-${randomUUID()}`, bootMs, mcpMs, harnessOnly, mcpServers })
    sysInits.push(r.sysInitMs)
    firstApis.push(r.firstApiMs)
    if (r.timing.warmHit) warmHits++
  }
  claudeProvider.invalidateStandby?.()
  return { label, sysInitMs: median(sysInits), firstApiMs: median(firstApis), warmHits, turns }
}

async function benchCodex(label, { bootMs, authMs, rateLimitsMs, threadMs, standbyPool, turns = 4, idleWaitMs = 0 }) {
  const { codexProvider, spawnedPids } = await createCodexProvider(standbyPool)
  if (standbyPool) {
    await runCodexTurn(codexProvider, { runId: `seed-${randomUUID()}`, bootMs, authMs, rateLimitsMs, threadMs })
  }
  const firstApis = []
  const sessionMss = []
  let warmHits = 0
  for (let i = 0; i < turns; i++) {
    if (idleWaitMs > 0) await wait(idleWaitMs)
    const r = await runCodexTurn(codexProvider, { runId: `r-${i}-${randomUUID()}`, bootMs, authMs, rateLimitsMs, threadMs })
    firstApis.push(r.firstApiMs)
    sessionMss.push(r.sessionMs)
    if (r.timing.warmHit) warmHits++
  }
  let standbyRssMb = null
  if (standbyPool && idleWaitMs > 0) {
    await wait(idleWaitMs)
    const alive = spawnedPids.filter(isAlive)
    if (alive.length) standbyRssMb = readRssMb(alive.at(-1))
  }
  codexProvider.invalidateStandby?.()
  return { label, sessionMs: median(sessionMss), firstApiMs: median(firstApis), warmHits, turns, spawned: spawnedPids.length, standbyRssMb }
}

async function benchBadConditions() {
  const results = {}

  // 1. Concurrent race: 2 fresh Codex runs arrive simultaneously for 1 standby
  {
    const { codexProvider } = await createCodexProvider(true)
    await runCodexTurn(codexProvider, { runId: 'race-seed', bootMs: 250, authMs: 20, rateLimitsMs: 150, threadMs: 10 })
    await wait(350)
    const [a, b] = await Promise.all([
      runCodexTurn(codexProvider, { runId: 'race-a', bootMs: 250, authMs: 20, rateLimitsMs: 150, threadMs: 10 }),
      runCodexTurn(codexProvider, { runId: 'race-b', bootMs: 250, authMs: 20, rateLimitsMs: 150, threadMs: 10 })
    ])
    const hits = Number(!!a.timing.warmHit) + Number(!!b.timing.warmHit)
    results.concurrentRace = { hits, fastMs: Math.min(a.firstApiMs, b.firstApiMs), slowMs: Math.max(a.firstApiMs, b.firstApiMs) }
    codexProvider.invalidateStandby?.()
  }

  // 2. Dropped standby (SIGKILL while idle)
  {
    const { codexProvider, spawnedPids } = await createCodexProvider(true)
    await runCodexTurn(codexProvider, { runId: 'drop-seed', bootMs: 200, authMs: 20, rateLimitsMs: 100, threadMs: 10 })
    await wait(300)
    for (const pid of spawnedPids) {
      if (isAlive(pid)) try { process.kill(pid, 'SIGKILL') } catch {}
    }
    await wait(40)
    const r = await runCodexTurn(codexProvider, { runId: 'drop-after', bootMs: 200, authMs: 20, rateLimitsMs: 100, threadMs: 10 })
    results.droppedStandby = { recovered: r.firstApiMs > 0, firstApiMs: r.firstApiMs, warmHit: !!r.timing.warmHit }
    codexProvider.invalidateStandby?.()
  }

  // 3. Config changed mid-wait (Claude context/SOUL changed)
  {
    const { claudeProvider } = await createClaudeProvider(true)
    await runClaudeTurn(claudeProvider, { runId: 'cfg-seed', bootMs: 200, mcpMs: 0, context: 'SOUL v1' })
    await wait(300)
    const r = await runClaudeTurn(claudeProvider, { runId: 'cfg-v2', bootMs: 200, mcpMs: 0, context: 'SOUL v2 (edited)' })
    results.configChanged = { warmHit: !!r.timing.warmHit, firstApiMs: r.firstApiMs }
    claudeProvider.invalidateStandby?.()
  }

  // 4. Huge account scale: 20 sequential fresh Codex runs with standby cap <= 1
  {
    const { codexProvider, spawnedPids } = await createCodexProvider(true)
    await runCodexTurn(codexProvider, { runId: 'scale-seed', bootMs: 80, authMs: 10, rateLimitsMs: 50, threadMs: 5 })
    const times = []
    let maxAlive = 0
    for (let i = 0; i < 20; i++) {
      await wait(140)
      const aliveBefore = spawnedPids.filter(isAlive).length
      if (aliveBefore > maxAlive) maxAlive = aliveBefore
      const r = await runCodexTurn(codexProvider, { runId: `scale-${i}`, bootMs: 80, authMs: 10, rateLimitsMs: 50, threadMs: 5 })
      times.push(r.firstApiMs)
    }
    codexProvider.invalidateStandby?.()
    results.hugeAccountScale = { runs: 20, medianFirstApiMs: median(times), maxStandbyAlive: maxAlive }
  }

  return results
}

try {
  const claudeHarness = await benchClaude('Claude harness-only (450ms boot)', {
    bootMs: 450, mcpMs: 0, harnessOnly: true, mcpServers: {}, turns: 4, idleWaitMs: 600
  })
  const claudeFull = await benchClaude('Claude full task + 3 MCPs (1400ms boot)', {
    bootMs: 450, mcpMs: 950, harnessOnly: false,
    mcpServers: {
      m1: { type: 'http', url: 'http://127.0.0.1:1/m1' },
      m2: { type: 'http', url: 'http://127.0.0.1:1/m2' },
      m3: { type: 'http', url: 'http://127.0.0.1:1/m3' }
    },
    turns: 3, idleWaitMs: 1600
  })
  const codexColdNormal = await benchCodex('Codex cold (no standby, normal net)', {
    bootMs: 280, authMs: 25, rateLimitsMs: 200, threadMs: 10, standbyPool: false, turns: 4
  })
  const codexStandbyNormal = await benchCodex('Codex standby (normal net)', {
    bootMs: 280, authMs: 25, rateLimitsMs: 200, threadMs: 10, standbyPool: true, turns: 4, idleWaitMs: 400
  })
  const codexColdSlow = await benchCodex('Codex cold (no standby, slow net)', {
    bootMs: 280, authMs: 60, rateLimitsMs: 550, threadMs: 20, standbyPool: false, turns: 3
  })
  const codexStandbySlow = await benchCodex('Codex standby (slow net)', {
    bootMs: 280, authMs: 60, rateLimitsMs: 550, threadMs: 20, standbyPool: true, turns: 3, idleWaitMs: 450
  })
  const bad = await benchBadConditions()

  console.log('\n=== Standby Pool & Non-Blocking Rate-Limits Benchmark ===')
  for (const r of [claudeHarness, claudeFull]) {
    console.log(`${r.label}: sysInit=${r.sysInitMs.toFixed(1)} ms | firstAPI=${r.firstApiMs.toFixed(1)} ms | warmHits=${r.warmHits}/${r.turns}`)
  }
  for (const r of [codexColdNormal, codexStandbyNormal, codexColdSlow, codexStandbySlow]) {
    const rss = r.standbyRssMb != null ? ` | standbyRSS=${r.standbyRssMb.toFixed(1)} MB` : ''
    console.log(`${r.label}: session=${r.sessionMs.toFixed(1)} ms | firstAPI=${r.firstApiMs.toFixed(1)} ms | warmHits=${r.warmHits}/${r.turns}${rss}`)
  }
  console.log('Bad conditions:', JSON.stringify(bad, null, 2))
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
  process.exit(0)
}
