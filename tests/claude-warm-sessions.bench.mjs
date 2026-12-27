import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { randomUUID } from 'node:crypto'
import { loadModule } from './load-module.mjs'

/**
 * Reproducible benchmark for Claude warm-session reuse across effort/model changes
 * and background work (schedules/reflections).
 *
 * Uses the real @anthropic-ai/claude-agent-sdk query() spawning a real Node child
 * process that speaks the Claude Code streaming-input NDJSON + control protocol.
 *
 * Usage:
 *   node tests/claude-warm-sessions.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/claude-warm-sessions.bench.mjs
 */

const tmpDir = mkdtempSync(join(tmpdir(), 'jarvis-claude-bench-'))
const fakeClaudePath = join(tmpDir, 'fake-claude')
const spawnLogPath = join(tmpDir, 'spawns.log')

const fakeClaudeScript = `#!${process.execPath}
const fs = require('node:fs')
const readline = require('node:readline')

const args = process.argv.slice(2)
function flagValue(name) {
  const idx = args.indexOf(name)
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1]
  const eq = args.find(a => a.startsWith(name + '='))
  return eq ? eq.slice(name.length + 1) : undefined
}

let currentModel = flagValue('--model') ?? 'default'
let currentEffort = flagValue('--effort') ?? 'default'
let sessionId = flagValue('--resume') || ('S-' + process.pid + '-' + Math.random().toString(36).slice(2, 8))

const coldStartMs = Number(process.env.BENCH_COLD_START_MS || 0)
const turnDelayMs = Number(process.env.BENCH_TURN_DELAY_MS || 15)
const controlDelayMs = Number(process.env.BENCH_CONTROL_DELAY_MS || 1)
const failControl = process.env.BENCH_FAIL_CONTROL === '1'
const spawnLog = process.env.BENCH_SPAWN_LOG
if (spawnLog) fs.appendFileSync(spawnLog, String(process.pid) + '\\n')

const readyAt = Date.now() + coldStartMs
let firstTurn = true

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

async function waitReady() {
  const rem = readyAt - Date.now()
  if (rem > 0) await new Promise(r => setTimeout(r, rem))
}

let queue = Promise.resolve()

async function handle(msg) {
  if (msg.type === 'control_request') {
    const sub = msg.request?.subtype
    if (sub === 'initialize') {
      await waitReady()
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
      return
    }
    if (controlDelayMs > 0) await new Promise(r => setTimeout(r, controlDelayMs))
    if (failControl && (sub === 'set_model' || sub === 'apply_flag_settings')) {
      send({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'Unsupported control request: ' + sub } })
      return
    }
    if (sub === 'set_model') {
      currentModel = msg.request.model ?? 'default'
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
      return
    }
    if (sub === 'apply_flag_settings') {
      const eff = msg.request.settings?.effortLevel
      currentEffort = eff === null || eff === undefined ? 'default' : eff
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
      return
    }
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
    return
  }
  if (msg.type === 'user') {
    await waitReady()
    if (firstTurn) {
      firstTurn = false
      send({
        type: 'system',
        subtype: 'init',
        apiKeySource: 'oauth',
        session_id: sessionId,
        model: currentModel,
        tools: [],
        mcp_servers: [],
        cwd: process.cwd(),
        claude_code_version: '2.0.0-bench'
      })
    }
    if (turnDelayMs > 0) await new Promise(r => setTimeout(r, turnDelayMs))
    const reply = currentModel + '|' + currentEffort + '|' + msg.message.content
    send({
      type: 'assistant',
      parent_tool_use_id: null,
      session_id: sessionId,
      message: { content: [{ type: 'text', text: reply }], usage: { input_tokens: 10, output_tokens: 5 } }
    })
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: reply,
      usage: { input_tokens: 10, output_tokens: 5 },
      num_turns: 1,
      user_message_uuids: [msg.uuid],
      session_id: sessionId
    })
  }
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  queue = queue.then(() => handle(msg)).catch(() => {})
})
rl.on('close', () => {
  queue.finally(() => process.exit(0))
})
`

writeFileSync(fakeClaudePath, fakeClaudeScript, 'utf8')
chmodSync(fakeClaudePath, 0o755)

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function mean(values) {
  return values.reduce((a, b) => a + b, 0) / values.length
}

function readSpawns(file) {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(Number)
  } catch {
    return []
  }
}

async function createProvider() {
  const mod = await loadModule('src/main/providers/claude.ts', {
    '../auth': { claudeBinary: () => fakeClaudePath },
    '../config': {
      cfg: () => ({ providers: { claude: { effort: 'high' } }, timezone: 'UTC' }),
      files: { safeguards: { value: { approvalTimeoutSec: 1 } } }
    },
    '../harness-tools': {
      HARNESS_TOOL_DEFS: [{ name: 'ops' }, { name: 'call' }, { name: 'save_state' }],
      runHarnessTool: async () => 'ok'
    }
  })
  return mod.claudeProvider
}

async function runTurn(provider, opts = {}) {
  const prompt = opts.prompt ?? 'hello'
  const model = 'model' in opts ? opts.model : 'claude-sonnet-4-6'
  const effort = 'effort' in opts ? opts.effort : 'high'
  const defaultsResolved = opts.defaultsResolved ?? true
  const resume = opts.resume ?? null
  const harnessOnly = opts.harnessOnly ?? false
  const keepWarm = opts.keepWarm
  const coldStartMs = opts.coldStartMs ?? 1500
  const turnDelayMs = opts.turnDelayMs ?? 15
  const controlDelayMs = opts.controlDelayMs ?? 1
  const failControl = opts.failControl ?? false
  const spawnLog = opts.spawnLog ?? spawnLogPath
  const timing = {}
  const t0 = performance.now()
  let sessionId = null
  let resultText = ''
  const env = {
    PATH: process.env.PATH ?? '',
    JARVIS_RUN_ID: randomUUID(),
    BENCH_COLD_START_MS: String(coldStartMs),
    BENCH_TURN_DELAY_MS: String(turnDelayMs),
    BENCH_CONTROL_DELAY_MS: String(controlDelayMs),
    BENCH_SPAWN_LOG: spawnLog,
    ...(failControl ? { BENCH_FAIL_CONTROL: '1' } : {})
  }
  for await (const ev of provider.run({
    runId: env.JARVIS_RUN_ID,
    prompt,
    cwd: tmpDir,
    model,
    effort,
    defaultsResolved,
    resume,
    context: 'Jarvis bench context',
    env,
    mcpServers: {},
    gate: async () => ({ allow: true }),
    signal: new AbortController().signal,
    steering: { register() {}, async close() {} },
    harnessOnly,
    keepWarm,
    timing: (phase) => Object.assign(timing, phase)
  })) {
    if (ev.type === 'session') sessionId = ev.sessionId
    if (ev.type === 'result') resultText = ev.text
  }
  const wallMs = performance.now() - t0
  assert.ok(sessionId, 'expected sessionId')
  const expectedModel = model ?? 'default'
  const expectedEffort = effort ?? 'default'
  assert.equal(resultText, `${expectedModel}|${expectedEffort}|${prompt}`, `expected turn to run with ${expectedModel}/${expectedEffort}`)
  return { sessionId, wallMs, warmHit: !!timing.warmHit, resultText }
}

async function benchSeqB({ coldStartMs = 1500, turnDelayMs = 15, controlDelayMs = 1 } = {}) {
  const log = join(tmpDir, `spawns-b-${randomUUID()}.log`)
  const provider = await createProvider()
  const turns = [
    { prompt: 'plan my day', effort: 'high' },
    { prompt: 'thanks', effort: 'low' },
    { prompt: 'check my calendar', effort: 'high' },
    { prompt: 'ok', effort: 'low' },
    { prompt: 'draft the email', effort: 'high' },
    { prompt: 'got it', effort: 'low' },
    { prompt: 'send it now', effort: 'high' }
  ]
  let sid = null
  const followUpWall = []
  let warmHits = 0
  try {
    for (let i = 0; i < turns.length; i++) {
      const r = await runTurn(provider, {
        ...turns[i],
        resume: sid,
        coldStartMs,
        turnDelayMs,
        controlDelayMs,
        spawnLog: log
      })
      sid = r.sessionId
      if (i > 0) {
        followUpWall.push(r.wallMs)
        if (r.warmHit) warmHits++
      }
    }
  } finally {
    if (sid) provider.discard(sid)
  }
  const spawns = readSpawns(log).length
  return {
    warmHits: `${warmHits}/${turns.length - 1}`,
    spawns,
    followUpAvgMs: Number(mean(followUpWall).toFixed(1)),
    followUpMedianMs: Number(median(followUpWall).toFixed(1))
  }
}

async function benchSeqC({ coldStartMs = 1500, turnDelayMs = 15 } = {}) {
  const log = join(tmpDir, `spawns-c-${randomUUID()}.log`)
  const provider = await createProvider()
  const allSids = []
  try {
    const chat1 = await runTurn(provider, { prompt: 'chat1-t1', coldStartMs, turnDelayMs, spawnLog: log })
    const chat2 = await runTurn(provider, { prompt: 'chat2-t1', coldStartMs, turnDelayMs, spawnLog: log })
    allSids.push(chat1.sessionId, chat2.sessionId)

    // 3 schedules (default keepWarm as on main) + 2 reflections (harnessOnly: true)
    for (let i = 1; i <= 3; i++) {
      const s = await runTurn(provider, { prompt: `schedule-${i}`, coldStartMs: 20, turnDelayMs: 5, spawnLog: log })
      allSids.push(s.sessionId)
    }
    for (let i = 1; i <= 2; i++) {
      const r = await runTurn(provider, { prompt: `reflection-${i}`, harnessOnly: true, coldStartMs: 20, turnDelayMs: 5, spawnLog: log })
      allSids.push(r.sessionId)
    }

    const ret1 = await runTurn(provider, { prompt: 'chat1-t2', resume: chat1.sessionId, coldStartMs, turnDelayMs, spawnLog: log })
    const ret2 = await runTurn(provider, { prompt: 'chat2-t2', resume: chat2.sessionId, coldStartMs, turnDelayMs, spawnLog: log })
    const hits = (ret1.warmHit ? 1 : 0) + (ret2.warmHit ? 1 : 0)
    return {
      returnWarmHits: `${hits}/2`,
      returnAvgMs: Number(mean([ret1.wallMs, ret2.wallMs]).toFixed(1)),
      spawns: readSpawns(log).length
    }
  } finally {
    for (const sid of allSids) provider.discard(sid)
  }
}

async function benchSeqD({ coldStartMs = 1500, turnDelayMs = 15, controlDelayMs = 1 } = {}) {
  const log = join(tmpDir, `spawns-d-${randomUUID()}.log`)
  const provider = await createProvider()
  const turns = [
    { prompt: 't1', model: 'claude-sonnet-4-6', effort: 'high' },
    { prompt: 't2', model: 'claude-opus-4-6', effort: 'high' },
    { prompt: 't3', model: 'claude-opus-4-6', effort: 'low' },
    { prompt: 't4', model: 'claude-sonnet-4-6', effort: undefined },
    { prompt: 't5', model: 'claude-sonnet-4-6', effort: 'high' }
  ]
  let sid = null
  const followUpWall = []
  let warmHits = 0
  try {
    for (let i = 0; i < turns.length; i++) {
      const r = await runTurn(provider, {
        ...turns[i],
        resume: sid,
        coldStartMs,
        turnDelayMs,
        controlDelayMs,
        spawnLog: log
      })
      sid = r.sessionId
      if (i > 0) {
        followUpWall.push(r.wallMs)
        if (r.warmHit) warmHits++
      }
    }
  } finally {
    if (sid) provider.discard(sid)
  }
  return {
    warmHits: `${warmHits}/${turns.length - 1}`,
    spawns: readSpawns(log).length,
    followUpAvgMs: Number(mean(followUpWall).toFixed(1)),
    followUpMedianMs: Number(median(followUpWall).toFixed(1))
  }
}

async function benchDroppedChild() {
  const log = join(tmpDir, `spawns-drop-${randomUUID()}.log`)
  const provider = await createProvider()
  const r1 = await runTurn(provider, { prompt: 'before-kill', effort: 'high', coldStartMs: 50, turnDelayMs: 10, spawnLog: log })
  const pid = readSpawns(log).at(-1)
  try { process.kill(pid, 'SIGKILL') } catch {}
  await new Promise(r => setTimeout(r, 80))
  const r2 = await runTurn(provider, { prompt: 'after-kill', effort: 'low', resume: r1.sessionId, coldStartMs: 50, turnDelayMs: 10, spawnLog: log })
  provider.discard(r2.sessionId)
  return {
    recovered: r2.sessionId === r1.sessionId,
    warmHitAfterKill: r2.warmHit,
    spawns: readSpawns(log).length,
    recoveryMs: Number(r2.wallMs.toFixed(1))
  }
}

async function benchControlFallback() {
  const log = join(tmpDir, `spawns-fallback-${randomUUID()}.log`)
  const provider = await createProvider()
  const r1 = await runTurn(provider, { prompt: 't1', effort: 'high', coldStartMs: 50, turnDelayMs: 10, failControl: true, spawnLog: log })
  const r2 = await runTurn(provider, { prompt: 't2', effort: 'low', resume: r1.sessionId, coldStartMs: 50, turnDelayMs: 10, failControl: true, spawnLog: log })
  provider.discard(r2.sessionId)
  return {
    recovered: r2.sessionId === r1.sessionId,
    warmHit: r2.warmHit,
    spawns: readSpawns(log).length,
    fallbackMs: Number(r2.wallMs.toFixed(1))
  }
}

async function benchHugeAccount(chatCount = 24, reflectionCount = 12) {
  const log = join(tmpDir, `spawns-huge-${randomUUID()}.log`)
  const provider = await createProvider()
  const chatSids = []
  try {
    for (let i = 0; i < chatCount; i++) {
      const r = await runTurn(provider, { prompt: `chat-${i}`, effort: 'high', coldStartMs: 100, turnDelayMs: 5, spawnLog: log })
      chatSids.push(r.sessionId)
      if (i % 2 === 1 && reflectionCount > 0) {
        await runTurn(provider, { prompt: `refl-${i}`, harnessOnly: true, coldStartMs: 100, turnDelayMs: 5, spawnLog: log })
        reflectionCount--
      }
    }
    const isAlive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
    await new Promise(r => setTimeout(r, 80))
    const pids = readSpawns(log)
    const aliveAfterParking = pids.filter(isAlive).length
    let recentHits = 0
    const recentWall = []
    for (const sid of chatSids.slice(-6)) {
      const r = await runTurn(provider, { prompt: 'thanks', effort: 'low', resume: sid, coldStartMs: 100, turnDelayMs: 5, spawnLog: log })
      if (r.warmHit) recentHits++
      recentWall.push(r.wallMs)
    }
    return {
      chatsCreated: chatCount,
      aliveAfterParking,
      recent6CasualWarmHits: `${recentHits}/6`,
      recent6AvgMs: Number(mean(recentWall).toFixed(1))
    }
  } finally {
    for (const sid of chatSids) provider.discard(sid)
  }
}

try {
  const coldStartMs = Number(process.env.BENCH_COLD_START_MS || 1500)
  const results = {
    coldStartMs,
    seqB_alternating_casual: await benchSeqB({ coldStartMs }),
    seqC_background_interleave: await benchSeqC({ coldStartMs }),
    seqD_model_and_effort_switches: await benchSeqD({ coldStartMs }),
    bad_slow_control_150ms: await benchSeqB({ coldStartMs, controlDelayMs: 150 }),
    bad_dropped_child: await benchDroppedChild(),
    bad_control_error_fallback: await benchControlFallback(),
    bad_huge_account: await benchHugeAccount(24, 12)
  }
  console.log(JSON.stringify(results, null, 2))
} finally {
  // Let any closing children exit cleanly before removing tmpDir
  await new Promise(r => setTimeout(r, 150))
  rmSync(tmpDir, { recursive: true, force: true })
  process.exit(0)
}
