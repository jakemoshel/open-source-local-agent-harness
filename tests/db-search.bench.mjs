import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

const argv = process.argv.slice(2)
const hasFlag = (name) => argv.includes(`--${name}`)
const flagValue = (name, dflt) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}

const onDisk = hasFlag('disk')
const measureMigration = hasFlag('migration')
const scalesArg = flagValue('scales', '200,2000,20000,50000')
const scales = scalesArg.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0)
const reps = Math.max(3, Number(flagValue('reps', 11)))

async function openHarnessDb(dbPath) {
  const { DatabaseSync } = await import('node:sqlite')
  const sql = new DatabaseSync(dbPath)
  const origPrepare = sql.prepare.bind(sql)
  sql.prepare = (query) => {
    const st = origPrepare(query)
    st.setAllowUnknownNamedParameters(true)
    return st
  }
  class Adapter { constructor() { return sql } }
  sql.pragma = (pragma, options) => options?.simple
    ? Object.values(sql.prepare(`PRAGMA ${pragma}`).get())[0]
    : sql.exec(`PRAGMA ${pragma}`)
  sql.transaction = (fn) => () => {
    sql.exec('BEGIN')
    try { const res = fn(); sql.exec('COMMIT'); return res } catch (err) { sql.exec('ROLLBACK'); throw err }
  }
  const db = await loadModule('src/main/db.ts', {
    'better-sqlite3': { default: Adapter },
    './paths': { paths: { db: dbPath, home: tmpdir() } },
    './bus': { bus: { emit() {} } }
  })
  db.openDb()
  return { db, sql }
}

function seedRuns(sql, convCount, runsPerConv = 2) {
  const topics = [
    'deploy staging pipeline',
    'review quarterly roadmap',
    'debug websocket timeout',
    'prepare investor deck',
    'triage customer tickets',
    'optimize sqlite queries',
    'update calendar invites',
    'refactor auth middleware',
    'summarize weekly standup',
    'investigate memory leak'
  ]
  const providers = ['claude', 'codex']
  const triggers = ['ui', 'slack', 'imessage', 'schedule', 'agent']
  const statuses = ['succeeded', 'succeeded', 'succeeded', 'failed', 'cancelled']
  const insert = sql.prepare(
    `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )
  const baseTs = 1_700_000_000_000
  let seq = 0
  sql.exec('BEGIN')
  try {
    for (let c = 0; c < convCount; c++) {
      const ck = `${triggers[c % 3]}:conv-${c}`
      const topic = topics[c % topics.length]
      for (let t = 0; t < runsPerConv; t++) {
        seq++
        const ts = baseTs + seq * 1000
        const isRare = c === Math.floor(convCount * 0.25) && t === 0
        const isCuration = c % 2500 === 0 && t === 1
        const isPercent = c % 1000 === 5 && t === 0
        const title = isRare
          ? 'Fix needle_rare_token regression in gateway'
          : isCuration
            ? '↻ Curate memory & skills'
            : isPercent
              ? 'Reduce latency by 50% on dashboard'
              : `${topic} #${c} turn ${t + 1}`
        const prompt = isRare
          ? 'Please investigate needle_rare_token crash when resuming thread after idle rotation.'
          : `Turn ${t + 1} for conversation ${c}: ${topic} with detailed context and follow-up instructions.`
        const trigger = isCuration ? 'agent' : triggers[c % 3]
        insert.run(
          `run-${seq}`,
          title,
          providers[(c + t) % providers.length],
          null,
          statuses[(c + t) % statuses.length],
          trigger,
          null,
          ck,
          '/tmp',
          prompt,
          null,
          null,
          'ok',
          null,
          null,
          ts,
          ts + 10,
          ts + 500
        )
      }
    }
    sql.exec('COMMIT')
  } catch (err) {
    sql.exec('ROLLBACK')
    throw err
  }
  return { totalRuns: seq, latestTs: baseTs + seq * 1000 }
}

function measure(fn, iterations = reps) {
  fn() // warmup
  const samples = []
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now()
    fn()
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  const p50 = samples[Math.floor(samples.length / 2)]
  const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))]
  return { p50: +p50.toFixed(3), p95: +p95.toFixed(3), min: +samples[0].toFixed(3) }
}

const results = []
for (const convs of scales) {
  const dir = onDisk || measureMigration ? mkdtempSync(join(tmpdir(), 'jarvis-bench-')) : null
  const dbPath = dir ? join(dir, 'jarvis.db') : ':memory:'
  if (measureMigration) {
    const { DatabaseSync } = await import('node:sqlite')
    const pre = new DatabaseSync(dbPath)
    pre.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE runs (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, status TEXT NOT NULL,
        trigger TEXT NOT NULL, trigger_ref TEXT, conversation_key TEXT, cwd TEXT NOT NULL, prompt TEXT NOT NULL,
        session_id TEXT, parent_run_id TEXT, result TEXT, error TEXT, usage TEXT,
        created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, request_key TEXT
      );
      CREATE INDEX runs_created ON runs(created_at DESC);
      CREATE INDEX runs_conv ON runs(conversation_key, created_at DESC);
      CREATE UNIQUE INDEX runs_request_key ON runs(COALESCE(parent_run_id, ''), request_key) WHERE request_key IS NOT NULL;
      CREATE TABLE conversations (key TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT, cwd TEXT, updated_at INTEGER NOT NULL, context TEXT);
      CREATE TABLE faults (fingerprint TEXT PRIMARY KEY, source TEXT NOT NULL, cls TEXT NOT NULL, name TEXT NOT NULL, message TEXT NOT NULL, sample TEXT NOT NULL, count INTEGER NOT NULL, window_count INTEGER NOT NULL, window_start INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL, repair_run_id TEXT, commit_sha TEXT, note TEXT, assessment TEXT);
      CREATE TABLE jobs (id TEXT PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL, run_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_error TEXT, output TEXT, run_id TEXT UNIQUE);
      PRAGMA user_version = 7;
    `)
    const { totalRuns } = seedRuns(pre, convs, 2)
    pre.close()
    const tMig0 = performance.now()
    const { db, sql } = await openHarnessDb(dbPath)
    const migrationBootMs = +(performance.now() - tMig0).toFixed(1)
    try {
      assert.ok(sql.pragma('user_version', { simple: true }) >= 8)
      assert.equal(db.isRunsFtsReady(), false)
      // LIKE fallback returns accurate hits before backfill finishes
      assert.equal(db.listConversations(150, 'needle_rare_token').length, 1)
      assert.equal(db.listRuns({ limit: 100, q: 'needle_rare_token' }).length, 1)
      const chunkSamples = []
      let lastTick = performance.now()
      const tBf0 = performance.now()
      const indexed = await db.backfillRunsFtsChunked({
        onChunk: () => {
          const now = performance.now()
          chunkSamples.push(now - lastTick)
          lastTick = now
        }
      })
      const ftsBackfillTotalMs = +(performance.now() - tBf0).toFixed(1)
      assert.equal(indexed, totalRuns)
      assert.equal(db.isRunsFtsReady(), true)
      assert.equal(db.listConversations(150, 'needle_rare_token').length, 1)
      assert.equal(db.listRuns({ limit: 100, q: 'needle_rare_token' }).length, 1)
      chunkSamples.sort((a, b) => a - b)
      const chunkP50Ms = +(chunkSamples[Math.floor(chunkSamples.length / 2)] ?? 0).toFixed(2)
      const chunkP95Ms = +(chunkSamples[Math.min(chunkSamples.length - 1, Math.floor(chunkSamples.length * 0.95))] ?? 0).toFixed(2)
      const chunkMaxMs = +(chunkSamples[chunkSamples.length - 1] ?? 0).toFixed(2)
      results.push({ convs, runs: totalRuns, migrationBootMs, ftsBackfillTotalMs, chunks: chunkSamples.length, chunkP50Ms, chunkP95Ms, chunkMaxMs })
    } finally {
      sql.close()
      rmSync(dir, { recursive: true, force: true })
    }
    continue
  }
  const { db, sql } = await openHarnessDb(dbPath)
  try {
    const tSeed0 = performance.now()
    const { totalRuns, latestTs } = seedRuns(sql, convs, 2)
    const seedMs = +(performance.now() - tSeed0).toFixed(1)

    // Verify expected hits
    const convAll = db.listConversations(100)
    assert.equal(convAll.length, Math.min(100, convs))
    const convRare = db.listConversations(150, 'needle_rare_token')
    assert.equal(convRare.length, 1)
    assert.equal(convRare[0].turns, 2)
    const runsRare = db.listRuns({ limit: 100, q: 'needle_rare_token' })
    assert.equal(runsRare.length, 1)

    const row = {
      convs,
      runs: totalRuns,
      seedMs,
      listConversations_100: measure(() => db.listConversations(100)),
      listConversations_300: measure(() => db.listConversations(300)),
      listConversations_q_rare: measure(() => db.listConversations(150, 'needle_rare_token')),
      listConversations_q_common: measure(() => db.listConversations(300, 'quarterly')),
      listRuns_q_rare: measure(() => db.listRuns({ limit: 100, q: 'needle_rare_token' })),
      listRuns_q_common: measure(() => db.listRuns({ limit: 30, q: 'quarterly' })),
      listRuns_q_curation: measure(() => db.listRuns({ trigger: 'agent', q: '↻ Curate memory & skills', since: latestTs - 26 * 3600_000, limit: 20 })),
      listRuns_q_percent: measure(() => db.listRuns({ limit: 100, q: '50%' }))
    }

    // Measure hot write path (insertRun + updateRun)
    let w = 0
    row.insertRun = measure(() => {
      w++
      const ts = latestTs + w * 1000
      db.insertRun({
        id: `bench-write-${w}`, title: `Write bench ${w}`, provider: 'claude', model: null,
        status: 'running', trigger: 'ui', triggerRef: null, conversationKey: `ui:bench-${w % 10}`,
        cwd: '/tmp', prompt: `Benchmark prompt ${w}`, sessionId: null, parentRunId: null,
        result: null, error: null, usage: null, createdAt: ts, startedAt: ts, finishedAt: null
      })
    }, 25)
    row.updateRun = measure(() => {
      db.updateRun(`bench-write-${w}`, { status: 'succeeded', result: 'done', finishedAt: latestTs + w * 1000 + 50 })
    }, 25)

    results.push(row)
  } finally {
    sql.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}

console.log(JSON.stringify({ onDisk, reps, results }, null, 2))
