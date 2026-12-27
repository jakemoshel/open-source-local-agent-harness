import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { loadModule } from './load-module.mjs'

const argv = new Set(process.argv.slice(2))
const QUICK = argv.has('--quick')
const JSON_OUT = argv.has('--json')

function median(xs) {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function p95(xs) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
}

function time(fn, warmup = 3, iters = 15) {
  let last
  for (let i = 0; i < warmup; i++) last = fn()
  const samples = []
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now()
    last = fn()
    samples.push(performance.now() - t0)
  }
  return { medianMs: median(samples), p95Ms: p95(samples), minMs: Math.min(...samples), last }
}

async function openHarnessDb(dbPath) {
  const sql = new DatabaseSync(dbPath)
  class Adapter { constructor() { return sql } }
  sql.pragma = (pragma, options) => options?.simple
    ? Object.values(sql.prepare(`PRAGMA ${pragma}`).get())[0]
    : sql.exec(`PRAGMA ${pragma}`)
  sql.transaction = (fn) => () => {
    sql.exec('BEGIN')
    try { fn(); sql.exec('COMMIT') } catch (err) { sql.exec('ROLLBACK'); throw err }
  }
  const bus = new EventEmitter()
  const dbMod = await loadModule('src/main/db.ts', {
    'better-sqlite3': { default: Adapter },
    './paths': { paths: { db: dbPath, home: dbPath } },
    './bus': { bus }
  })
  dbMod.openDb()
  const faultsMod = await loadModule('src/main/faults.ts', {
    './db': { getDb: dbMod.getDb },
    './bus': { bus }
  })
  const contextMod = await loadModule('src/main/context.ts', {
    './db': { getDb: dbMod.getDb, kvGet: dbMod.kvGet, kvSet: dbMod.kvSet, listRuns: dbMod.listRuns },
    './config': { cfg: () => ({ memory: { contextRoots: [], memoriesDir: '/tmp', inject: [], recap: { enabled: false, maxTurns: 0, maxChars: 0 } } }) },
    './rsi-metrics': { recordRsiMetric() {} },
    './paths': { expandHome: (x) => x }
  })
  const skillMod = await loadModule('src/main/skill-usage.ts', {
    './db': { getDb: dbMod.getDb }
  })
  return { sql, dbMod, faultsMod, contextMod, skillMod }
}

function seedFaults(sql, total, now) {
  sql.exec('DELETE FROM faults')
  const ins = sql.prepare(`INSERT INTO faults
    (fingerprint, source, cls, name, message, sample, count, window_count, window_start, first_seen, last_seen, status, attempts, next_attempt_at, assessment)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  sql.exec('BEGIN')
  for (let i = 0; i < total; i++) {
    // Realistic steady-state mix: ~70% one-off open unknown faults (window_count=1..2), ~15% env, ~15% settled,
    // plus a handful (3) of due eligible faults (code or repeating unknown).
    let cls = 'unknown', status = 'open', windowCount = (i % 2) + 1, nextAttempt = 0
    if (i === 0 || i === Math.floor(total / 2)) { cls = 'code'; status = 'open'; windowCount = 1; nextAttempt = now - 1000 }
    else if (i === total - 1) { cls = 'unknown'; status = 'open'; windowCount = 4; nextAttempt = now - 500 }
    else if (i % 100 < 15) { cls = 'env'; status = 'open' }
    else if (i % 100 < 30) { cls = 'code'; status = i % 2 ? 'shipped' : 'ignored' }
    const ts = now - (total - i) * 1000
    ins.run(`fp-${i}`, 'op:test', cls, 'Error', `err ${i}`, `stack ${i}`, windowCount, windowCount, now - 3600_000, ts, ts, status, 0, nextAttempt, null)
  }
  sql.exec('COMMIT')
}

function seedEvents(sql, total, now) {
  sql.exec('DELETE FROM events; DELETE FROM runs;')
  const runCount = Math.max(100, Math.floor(total / 20))
  const spanMs = 180 * 86_400_000
  const insRun = sql.prepare(`INSERT INTO runs
    (id, title, provider, model, status, trigger, trigger_ref, conversation_key, cwd, prompt, session_id, parent_run_id, result, error, usage, created_at, started_at, finished_at)
    VALUES (?, ?, 'claude', NULL, 'succeeded', ?, NULL, ?, '/tmp', 'p', NULL, NULL, 'ok', NULL, NULL, ?, ?, ?)`)
  const insEv = sql.prepare(`INSERT INTO events (run_id, seq, ts, type, data) VALUES (?, ?, ?, ?, ?)`)
  const triggers = ['ui', 'slack', 'imessage', 'schedule', 'agent']
  const types = ['user', 'text', 'tool_call', 'tool_result', 'thinking', 'usage', 'tool_call', 'tool_result', 'tool_call', 'tool_result']
  sql.exec('BEGIN')
  for (let r = 0; r < runCount; r++) {
    const ts = now - Math.floor(((runCount - 1 - r) / runCount) * spanMs)
    insRun.run(`run-${r}`, `Run ${r}`, triggers[r % triggers.length], `conv-${r % 50}`, ts, ts, ts + 100)
  }
  for (let i = 0; i < total; i++) {
    const r = Math.floor((i / total) * runCount)
    const ts = now - Math.floor(((total - 1 - i) / total) * spanMs)
    const type = types[i % types.length]
    const data = type === 'user' || type === 'text' ? `{"text":"message payload ${i}"}` : `{"name":"op"}`
    insEv.run(`run-${r}`, (i % 20) + 1, ts, type, data)
  }
  sql.exec('COMMIT')
}

function seedSkillActivity(sql, total, now) {
  sql.exec('DELETE FROM skill_activity; DELETE FROM runs;')
  const runCount = Math.max(100, Math.floor(total / 4))
  const spanMs = 180 * 86_400_000
  const insRun = sql.prepare(`INSERT INTO runs
    (id, title, provider, model, status, trigger, trigger_ref, conversation_key, cwd, prompt, session_id, parent_run_id, result, error, usage, created_at, started_at, finished_at)
    VALUES (?, 't', 'claude', NULL, ?, 'ui', NULL, NULL, '/tmp', 'p', NULL, NULL, 'ok', NULL, NULL, ?, ?, ?)`)
  const insAct = sql.prepare(`INSERT OR IGNORE INTO skill_activity (name, run_id, action, ts) VALUES (?, ?, ?, ?)`)
  const actions = ['suggested', 'loaded', 'saved']
  sql.exec('BEGIN')
  for (let r = 0; r < runCount; r++) {
    const ts = now - Math.floor(((runCount - 1 - r) / runCount) * spanMs)
    insRun.run(`srun-${r}`, r % 5 === 0 ? 'failed' : 'succeeded', ts, ts, ts + 10)
  }
  for (let i = 0; i < total; i++) {
    const r = Math.floor((i / total) * runCount)
    const ts = now - Math.floor(((total - 1 - i) / total) * spanMs)
    insAct.run(`skill-${i % 40}`, `srun-${r}`, actions[i % actions.length], ts)
  }
  sql.exec('COMMIT')
}

const dir = mkdtempSync(join(tmpdir(), 'jarvis-hot-queries-bench-'))
const dbPath = join(dir, 'jarvis.db')
const now = Date.now()
const results = {}

try {
  const { sql, faultsMod, contextMod, skillMod } = await openHarnessDb(dbPath)

  // (a) nextDueFault
  results.nextDueFault = {}
  const faultScales = QUICK ? [1_000, 10_000] : [1_000, 10_000, 50_000]
  for (const n of faultScales) {
    seedFaults(sql, n, now)
    const r = time(() => faultsMod.nextDueFault(3, now), 5, 30)
    assert.ok(r.last && r.last.status === 'open')
    results.nextDueFault[n] = { medianMs: +r.medianMs.toFixed(4), p95Ms: +r.p95Ms.toFixed(4), fp: r.last.fingerprint }
  }

  // (b) transcriptPage
  results.transcriptPage_26h = {}
  results.transcriptPage_incremental = {}
  const eventScales = QUICK ? [10_000, 100_000] : [10_000, 100_000, 1_000_000]
  for (const n of eventScales) {
    seedEvents(sql, n, now)
    const iters = n >= 1_000_000 ? 7 : 15
    const r26 = time(() => contextMod.transcriptPage(26, 5000), 2, iters)
    assert.ok(r26.last.sources.length > 0)
    results.transcriptPage_26h[n] = { medianMs: +r26.medianMs.toFixed(4), p95Ms: +r26.p95Ms.toFixed(4), events: r26.last.sources.length }

    const maxId = sql.prepare('SELECT MAX(id) id FROM events').get().id
    const rInc = time(() => contextMod.transcriptPage(26, 5000, undefined, maxId - 200, true), 2, iters)
    results.transcriptPage_incremental[n] = { medianMs: +rInc.medianMs.toFixed(4), p95Ms: +rInc.p95Ms.toFixed(4), events: rInc.last.sources.length }
  }

  // (c) skillStats
  results.skillStats_7d = {}
  results.skillStats_all = {}
  const skillScales = QUICK ? [1_000, 10_000] : [1_000, 10_000, 100_000]
  const sevenDaysAgo = now - 7 * 86_400_000
  for (const n of skillScales) {
    seedSkillActivity(sql, n, now)
    const r7 = time(() => skillMod.skillStats(sevenDaysAgo), 3, 15)
    assert.ok(r7.last.length > 0)
    results.skillStats_7d[n] = { medianMs: +r7.medianMs.toFixed(4), p95Ms: +r7.p95Ms.toFixed(4), skills: r7.last.length }

    const rAll = time(() => skillMod.skillStats(0), 2, 10)
    results.skillStats_all[n] = { medianMs: +rAll.medianMs.toFixed(4), p95Ms: +rAll.p95Ms.toFixed(4), skills: rAll.last.length }
  }

  // Record indexes present
  results.indexes = sql.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY tbl_name, name").all()

  sql.close()
  if (JSON_OUT) {
    console.log(JSON.stringify(results, null, 2))
  } else {
    console.log('=== Hot Queries Benchmark ===')
    for (const [key, val] of Object.entries(results)) {
      if (key === 'indexes') continue
      console.log(`\n[${key}]`)
      for (const [scale, m] of Object.entries(val)) {
        console.log(`  n=${scale.padStart(7)}: median=${m.medianMs.toFixed(3)} ms  p95=${m.p95Ms.toFixed(3)} ms`)
      }
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
