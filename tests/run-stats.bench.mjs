import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import Database from 'better-sqlite3'
import { loadModule } from './load-module.mjs'

const argv = process.argv.slice(2)
const hasFlag = (name) => argv.includes(`--${name}`)
const flagValue = (name, dflt) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}

const scales = flagValue('scales', '1000,10000,100000')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0)
const reps = Math.max(3, Number(flagValue('reps', 11)))
const contend = hasFlag('contend')
const measureMigration = hasFlag('migration')

const DAY_MS = 86_400_000

function median(xs) {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function p95(xs) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
}

function time(fn, warmup = 2, iters = reps) {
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
  const dbMod = await loadModule('src/main/db.ts', {
    'better-sqlite3': { default: Database },
    './paths': { paths: { db: dbPath, home: tmpdir() } },
    './bus': { bus: { emit() {} } },
    './action-log': { recordAction() {} }
  })
  const sql = dbMod.openDb()
  return { db: dbMod, sql }
}

/** Seed `count` realistic runs spread over `spanDays` ending at `nowMs` (mid-day). */
function seedRuns(sql, count, nowMs, spanDays = 90) {
  const statuses = ['succeeded', 'succeeded', 'succeeded', 'failed', 'cancelled']
  const triggers = ['ui', 'slack', 'imessage', 'schedule', 'agent', 'imported']
  const providers = ['claude', 'codex']
  const insert = sql.prepare(
    `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )
  const startMs = nowMs - spanDays * DAY_MS
  const stepMs = (spanDays * DAY_MS) / Math.max(1, count)
  sql.transaction(() => {
    for (let i = 0; i < count; i++) {
      const ts = Math.floor(startMs + i * stepMs)
      const trigger = i % 10 === 0 ? 'imported' : triggers[i % 5]
      const status = statuses[i % statuses.length]
      const usage = i % 12 === 0
        ? null
        : JSON.stringify({
            inputTokens: 500 + ((i * 37) % 12000),
            outputTokens: 120 + ((i * 19) % 4000),
            cacheReadTokens: (i * 13) % 5000,
            runPath: 'warm'
          })
      insert.run(
        `run-${i}`,
        `Task #${i}`,
        providers[i % 2],
        'claude-sonnet-4-6',
        status,
        trigger,
        trigger === 'imported' ? `imp-${i}` : null,
        `ui:conv-${i % Math.max(1, Math.floor(count / 10))}`,
        '/tmp',
        `Prompt for run ${i}`,
        null,
        null,
        status === 'succeeded' ? 'ok' : null,
        status === 'failed' ? 'boom' : null,
        usage,
        ts,
        ts + 50,
        ts + 500
      )
    }
  })()
}

function rawRunStats(sql, sinceMs) {
  const rows = sql.prepare('SELECT status, COUNT(*) c FROM runs WHERE created_at >= ? GROUP BY status').all(sinceMs)
  const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.c]))
  const byDay = sql.prepare(
    `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', 'localtime') day, COUNT(*) count,
       COALESCE(SUM(json_extract(usage,'$.inputTokens') + json_extract(usage,'$.outputTokens')),0) tokens
     FROM runs WHERE created_at >= ? AND trigger != 'imported' GROUP BY day ORDER BY day`
  ).all(sinceMs)
  return { total: rows.reduce((a, r) => a + r.c, 0), byStatus, byDay }
}

function fmt(ms) {
  return ms >= 10 ? `${ms.toFixed(1)} ms` : `${ms.toFixed(3)} ms`
}

async function benchScale(count) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-runstats-bench-'))
  const dbPath = join(dir, 'jarvis.db')
  const nowMs = Date.UTC(2026, 11, 25, 19, 32, 17, 456) // mid-day timestamp
  let contender = null
  let contenderTimer = null
  try {
    const { db, sql } = await openHarnessDb(dbPath)
    seedRuns(sql, count, nowMs, 90)
    if (typeof db.backfillRunStatsChunked === 'function') {
      await db.backfillRunStatsChunked()
    }

    if (contend) {
      contender = new Database(dbPath)
      contender.pragma('busy_timeout = 5000')
      const ins = contender.prepare(
        `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      let cSeq = 0
      contenderTimer = setInterval(() => {
        try {
          cSeq++
          const ts = nowMs + cSeq * 10
          ins.run(`contend-${cSeq}`, 'contend', 'claude', null, 'succeeded', 'ui', null, 'ui:contend', '/tmp', 'p', null, null, 'ok', null, '{"inputTokens":10,"outputTokens":5}', ts, ts, ts + 1)
        } catch { /* ignore transient busy during teardown */ }
      }, 2)
    }

    const r14 = time(() => db.runStats(nowMs - 14 * DAY_MS))
    const r90 = time(() => db.runStats(nowMs - 90 * DAY_MS))
    const r365 = time(() => db.runStats(nowMs - 365 * DAY_MS))

    // Parity verification against raw SQL (when not contending so counts are stationary)
    if (!contend) {
      for (const days of [14, 90, 365]) {
        const since = nowMs - days * DAY_MS
        assert.deepEqual(db.runStats(since), rawRunStats(sql, since), `parity mismatch at ${count} runs, ${days}d`)
      }
    }

    // Write-path overhead (insertRun + updateRun status/usage)
    let wSeq = 0
    const write = time(() => {
      wSeq++
      const id = `bench-write-${wSeq}`
      const ts = nowMs + 100_000 + wSeq * 1000
      db.insertRun({
        id,
        title: 'bench write',
        provider: 'claude',
        model: 'claude-sonnet-4-6',
        status: 'running',
        trigger: 'ui',
        triggerRef: null,
        conversationKey: `ui:bench-w-${wSeq % 20}`,
        cwd: '/tmp',
        prompt: 'hello',
        sessionId: null,
        parentRunId: null,
        result: null,
        error: null,
        usage: null,
        createdAt: ts,
        startedAt: ts,
        finishedAt: null
      })
      db.updateRun(id, {
        status: 'succeeded',
        finishedAt: ts + 200,
        usage: { inputTokens: 1200, outputTokens: 350 }
      })
    }, 5, 50)

    console.log(
      `runs=${String(count).padStart(7)} | 14d: p50=${fmt(r14.medianMs).padStart(10)} p95=${fmt(r14.p95Ms).padStart(10)}` +
      ` | 90d: p50=${fmt(r90.medianMs).padStart(10)} p95=${fmt(r90.p95Ms).padStart(10)}` +
      ` | 365d: p50=${fmt(r365.medianMs).padStart(10)}` +
      ` | write(ins+upd): p50=${fmt(write.medianMs).padStart(9)}` +
      (contend ? ' [contend]' : '')
    )

    if (contenderTimer) clearInterval(contenderTimer)
    if (contender) contender.close()
    sql.close()
  } finally {
    if (contenderTimer) clearInterval(contenderTimer)
    rmSync(dir, { recursive: true, force: true })
  }
}

async function benchMigration(count) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-runstats-mig-'))
  const dbPath = join(dir, 'jarvis.db')
  const nowMs = Date.UTC(2026, 11, 25, 19, 32, 17, 456)
  try {
    // Build a v8 DB first by opening, seeding, then downgrading to v8 if already > 8
    const { sql: sql1 } = await openHarnessDb(dbPath)
    seedRuns(sql1, count, nowMs, 90)
    const ver = sql1.pragma('user_version', { simple: true })
    if (ver > 8) {
      sql1.exec(`
        DROP TRIGGER IF EXISTS runs_ai_hourly_stats;
        DROP TRIGGER IF EXISTS runs_au_hourly_stats;
        DROP TRIGGER IF EXISTS runs_ad_hourly_stats;
        DROP TABLE IF EXISTS run_hourly_stats;
        DELETE FROM kv WHERE key = 'run_hourly_stats:cursor';
        PRAGMA user_version = 8;
      `)
    }
    sql1.close()

    // Measure openDb() migration boot time + post-boot chunked backfill
    const t0 = performance.now()
    const { db, sql } = await openHarnessDb(dbPath)
    const bootMs = performance.now() - t0
    const chunkMs = []
    let backfillMs = 0
    if (typeof db.backfillRunStatsChunked === 'function') {
      const tb0 = performance.now()
      let last = tb0
      await db.backfillRunStatsChunked({
        onChunk() {
          const now = performance.now()
          chunkMs.push(now - last)
          last = now
        }
      })
      backfillMs = performance.now() - tb0
    }
    assert.deepEqual(db.runStats(nowMs - 90 * DAY_MS), rawRunStats(sql, nowMs - 90 * DAY_MS))
    console.log(
      `migration runs=${String(count).padStart(7)} | openDb boot=${fmt(bootMs)}` +
      (chunkMs.length
        ? ` | backfill=${fmt(backfillMs)} (${chunkMs.length} chunks, p50=${fmt(median(chunkMs))}, p95=${fmt(p95(chunkMs))})`
        : ' | (no backfill)')
    )
    sql.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log(`runStats benchmark (better-sqlite3, TZ=${process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone}, reps=${reps})`)
for (const n of scales) {
  await benchScale(n)
  if (measureMigration) await benchMigration(n)
}
