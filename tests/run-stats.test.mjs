import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadModule } from './load-module.mjs'

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

async function openTestDb(dbPath, dir) {
  const sql = new DatabaseSync(dbPath)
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
    './paths': { paths: { db: dbPath, home: dir } },
    './bus': { bus: { emit() {} } },
    './action-log': { recordAction() {} }
  })
  db.openDb()
  return { db, sql }
}

function normalizeStats(res) {
  return {
    total: res.total,
    byStatus: { ...res.byStatus },
    byDay: res.byDay.map((r) => ({ day: r.day, count: r.count, tokens: r.tokens }))
  }
}

function rawRunStats(sql, sinceMs) {
  const rows = sql.prepare('SELECT status, COUNT(*) c FROM runs WHERE created_at >= ? GROUP BY status').all(sinceMs)
  const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.c]))
  const byDay = sql.prepare(
    `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', 'localtime') day, COUNT(*) count,
       COALESCE(SUM(json_extract(usage,'$.inputTokens') + json_extract(usage,'$.outputTokens')),0) tokens
     FROM runs WHERE created_at >= ? AND trigger != 'imported' GROUP BY day ORDER BY day`
  ).all(sinceMs).map((r) => ({ day: r.day, count: r.count, tokens: r.tokens }))
  return { total: rows.reduce((a, r) => a + r.c, 0), byStatus, byDay }
}

function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

test('fresh install marks run_hourly_stats ready immediately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-runstats-fresh-'))
  try {
    const { db, sql } = await openTestDb(join(dir, 'jarvis.db'), dir)
    try {
      assert.equal(db.isRunStatsRollupReady(), true)
      assert.equal(db.kvGet('run_hourly_stats:cursor'), null)
      const res = await db.backfillRunStatsChunked()
      assert.deepEqual(res, { processed: 0, chunks: 0, done: true })
      assert.deepEqual(db.runStats(0), { total: 0, byStatus: {}, byDay: [] })
    } finally { sql.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('randomized parity: inserts, status/usage/trigger/created_at updates, deletes, imported runs, rollbacks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-runstats-fuzz-'))
  try {
    const { db, sql } = await openTestDb(join(dir, 'jarvis.db'), dir)
    try {
      const rand = makeRng(0x5eed1234)
      const statuses = ['queued', 'running', 'succeeded', 'failed', 'cancelled']
      const triggers = ['ui', 'slack', 'imessage', 'schedule', 'agent', 'imported']
      // Cover DST spring-forward (Mar 2026) and fall-back (Nov 2026) plus year boundary
      const anchors = [
        Date.UTC(2026, 2, 7, 12, 0, 0),   // around US spring-forward
        Date.UTC(2026, 10, 1, 5, 0, 0),   // around US fall-back
        Date.UTC(2026, 11, 31, 23, 0, 0)  // year boundary
      ]
      const pick = (arr) => arr[Math.floor(rand() * arr.length)]
      const randomUsage = () => {
        const r = rand()
        if (r < 0.2) return null
        if (r < 0.3) return {} // missing both
        if (r < 0.4) return { inputTokens: Math.floor(rand() * 5000) } // missing outputTokens -> NULL sum
        if (r < 0.5) return { outputTokens: Math.floor(rand() * 2000) } // missing inputTokens -> NULL sum
        if (r < 0.6) return { inputTokens: 0, outputTokens: 0 }
        return {
          inputTokens: Math.floor(rand() * 10000),
          outputTokens: Math.floor(rand() * 4000),
          deliveredMs: Math.floor(rand() * 500)
        }
      }
      const randomTs = () => {
        const base = pick(anchors)
        // Spread +/- 3 days, sometimes landing right on exact UTC hour boundaries
        const offset = rand() < 0.15
          ? Math.floor((rand() * 144) - 72) * HOUR_MS
          : Math.floor((rand() * 6 - 3) * DAY_MS)
        return base + offset
      }

      const ids = []
      let seq = 0
      const checkParity = (stepLabel) => {
        const probes = [
          -1000,
          0,
          anchors[0] - 2 * DAY_MS,
          anchors[0] - HOUR_MS,
          anchors[0],
          anchors[0] + 1,
          anchors[0] + 12345.5,
          anchors[1] - 3 * HOUR_MS + 777,
          anchors[1],
          anchors[2] - 500,
          anchors[2] + 5 * DAY_MS
        ]
        for (const since of probes) {
          assert.deepEqual(
            normalizeStats(db.runStats(since)),
            rawRunStats(sql, since),
            `parity mismatch at ${stepLabel}, since=${since}`
          )
        }
      }

      for (let step = 0; step < 300; step++) {
        const op = rand()
        if (ids.length === 0 || op < 0.45) {
          seq++
          const id = `r-${seq}`
          const ts = randomTs()
          const trigger = pick(triggers)
          db.insertRun({
            id,
            title: `t-${seq}`,
            provider: 'claude',
            model: null,
            status: pick(statuses),
            trigger,
            triggerRef: trigger === 'imported' ? `ref-${seq}` : null,
            conversationKey: `ui:c-${seq % 10}`,
            cwd: '/tmp',
            prompt: 'p',
            sessionId: null,
            parentRunId: null,
            result: null,
            error: null,
            usage: randomUsage(),
            createdAt: ts,
            startedAt: ts,
            finishedAt: null
          })
          ids.push(id)
        } else if (op < 0.72) {
          const id = pick(ids)
          const patch = {}
          if (rand() < 0.7) patch.status = pick(statuses)
          if (rand() < 0.7) patch.usage = randomUsage()
          db.updateRun(id, patch)
        } else if (op < 0.84) {
          // Direct SQL update of trigger and/or created_at
          const id = pick(ids)
          const newTrigger = pick(triggers)
          const newTs = randomTs()
          sql.prepare('UPDATE runs SET trigger = ?, trigger_ref = ?, created_at = ? WHERE id = ?')
            .run(newTrigger, newTrigger === 'imported' ? `ref-u-${step}` : null, newTs, id)
        } else if (op < 0.94) {
          // Delete a run (tests decrement + cleanup of 0-count buckets)
          const idx = Math.floor(rand() * ids.length)
          const [id] = ids.splice(idx, 1)
          sql.prepare('DELETE FROM runs WHERE id = ?').run(id)
        } else {
          // Rolled-back transaction must leave rollup untouched
          const id = pick(ids)
          sql.exec('BEGIN')
          sql.prepare("UPDATE runs SET status = 'failed', usage = '{\"inputTokens\":99999,\"outputTokens\":1}' WHERE id = ?").run(id)
          sql.exec('ROLLBACK')
        }

        if (step % 25 === 0 || step === 299) checkParity(`step ${step}`)
      }

      // Delete ALL remaining runs and verify rollup empties completely
      sql.prepare('DELETE FROM runs').run()
      assert.equal(sql.prepare('SELECT COUNT(*) c FROM run_hourly_stats').get().c, 0)
      checkParity('after delete all')
    } finally { sql.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('chunked backfill: fallback until complete, abort/resume across restart with live mutations below and above cursor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-runstats-backfill-'))
  const dbPath = join(dir, 'jarvis.db')
  try {
    // 1. Seed a v8 database with 500 runs (including active 'running' runs that openDb marks failed)
    const { sql: seedSql } = await openTestDb(dbPath, dir)
    const baseMs = Date.UTC(2026, 11, 1, 10, 15, 0)
    const ins = seedSql.prepare(
      `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    seedSql.exec('BEGIN')
    for (let i = 1; i <= 500; i++) {
      const ts = baseMs + i * 1_800_000
      const status = i === 10 || i === 400 ? 'running' : (i % 5 === 0 ? 'failed' : 'succeeded')
      const trigger = i % 9 === 0 ? 'imported' : 'ui'
      const usage = i % 7 === 0 ? null : JSON.stringify({ inputTokens: i * 10, outputTokens: i * 3 })
      ins.run(`pre-${i}`, `t-${i}`, 'claude', null, status, trigger, trigger === 'imported' ? `imp-${i}` : null, `ui:c-${i % 20}`, '/tmp', 'p', null, null, null, null, usage, ts, ts, null)
    }
    seedSql.exec('COMMIT')
    // Downgrade to v8 to simulate upgrading an existing database
    seedSql.exec(`
      DROP TRIGGER IF EXISTS runs_ai_hourly_stats;
      DROP TRIGGER IF EXISTS runs_au_hourly_stats;
      DROP TRIGGER IF EXISTS runs_ad_hourly_stats;
      DROP TABLE IF EXISTS run_hourly_stats;
      DELETE FROM kv WHERE key = 'run_hourly_stats:cursor';
      PRAGMA user_version = 8;
    `)
    seedSql.close()

    // 2. Boot 1: migration runs without blocking; rollup is NOT ready yet, fallback gives exact parity
    const boot1 = await openTestDb(dbPath, dir)
    try {
      assert.equal(boot1.db.isRunStatsRollupReady(), false)
      assert.equal(boot1.db.kvGet('run_hourly_stats:cursor'), 0)
      for (const since of [0, baseMs + 50 * 1_800_000 + 123, baseMs + 300 * 1_800_000]) {
        assert.deepEqual(normalizeStats(boot1.db.runStats(since)), rawRunStats(boot1.sql, since))
      }

      // Run 3 chunks of 50 rows, then abort mid-backfill
      const ac = new AbortController()
      let chunksSeen = 0
      const partial = await boot1.db.backfillRunStatsChunked({
        batchSize: 50,
        signal: ac.signal,
        onChunk() {
          chunksSeen++
          if (chunksSeen >= 3) ac.abort()
        }
      })
      assert.equal(partial.done, false)
      assert.equal(boot1.db.isRunStatsRollupReady(), false)
      const cursor = boot1.db.kvGet('run_hourly_stats:cursor')
      assert.ok(typeof cursor === 'number' && cursor >= 150 && cursor < 500)

      // Live mutations BOTH below cursor (pre-20, pre-25) and above cursor (pre-420, pre-425) + new insert
      boot1.db.updateRun('pre-20', { status: 'cancelled', usage: { inputTokens: 7777, outputTokens: 222 } })
      boot1.sql.prepare('DELETE FROM runs WHERE id = ?').run('pre-25')
      boot1.db.updateRun('pre-420', { status: 'cancelled', usage: { inputTokens: 8888, outputTokens: 333 } })
      boot1.sql.prepare('DELETE FROM runs WHERE id = ?').run('pre-425')
      boot1.db.insertRun({
        id: 'live-after-abort',
        title: 'live',
        provider: 'codex',
        model: null,
        status: 'succeeded',
        trigger: 'slack',
        triggerRef: null,
        conversationKey: 'slack:live',
        cwd: '/tmp',
        prompt: 'p',
        sessionId: null,
        parentRunId: null,
        result: 'ok',
        error: null,
        usage: { inputTokens: 1234, outputTokens: 567 },
        createdAt: baseMs + 505 * 1_800_000,
        startedAt: baseMs + 505 * 1_800_000,
        finishedAt: baseMs + 505 * 1_800_000 + 10
      })

      // Still exact via fallback before restart
      assert.deepEqual(normalizeStats(boot1.db.runStats(0)), rawRunStats(boot1.sql, 0))
    } finally { boot1.sql.close() }

    // 3. Boot 2 (after restart): resume chunked backfill to completion
    const boot2 = await openTestDb(dbPath, dir)
    try {
      assert.equal(boot2.db.isRunStatsRollupReady(), false)
      const finished = await boot2.db.backfillRunStatsChunked({ batchSize: 50 })
      assert.equal(finished.done, true)
      assert.equal(boot2.db.isRunStatsRollupReady(), true)
      assert.equal(boot2.db.kvGet('run_hourly_stats:cursor'), null)

      // Now runStats uses run_hourly_stats and must match raw SQL 100%
      for (const since of [
        0,
        baseMs,
        baseMs + 20 * 1_800_000 + 500,
        baseMs + 150 * 1_800_000 + 999,
        baseMs + 420 * 1_800_000 - 1,
        baseMs + 505 * 1_800_000
      ]) {
        assert.deepEqual(normalizeStats(boot2.db.runStats(since)), rawRunStats(boot2.sql, since), `mismatch at since=${since}`)
      }
    } finally { boot2.sql.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('exact parity across timezones, DST transitions, non-whole-hour offsets, and TZ change without re-backfill', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-runstats-tz-'))
  const dbPath = join(dir, 'jarvis.db')
  try {
    // Inline script run in separate child processes so both Node Date and SQLite localtime initialize with TZ
    const script = `
      import assert from 'node:assert/strict'
      import { DatabaseSync } from 'node:sqlite'
      import { loadModule } from './tests/load-module.mjs'

      const dbPath = process.env.TEST_DB_PATH
      const doSeed = process.env.TEST_SEED === '1'
      const sql = new DatabaseSync(dbPath)
      class Adapter { constructor() { return sql } }
      sql.pragma = (p, o) => o?.simple ? Object.values(sql.prepare('PRAGMA ' + p).get())[0] : sql.exec('PRAGMA ' + p)
      sql.transaction = (fn) => () => { sql.exec('BEGIN'); try { const r = fn(); sql.exec('COMMIT'); return r } catch (e) { sql.exec('ROLLBACK'); throw e } }
      const db = await loadModule('src/main/db.ts', {
        'better-sqlite3': { default: Adapter },
        './paths': { paths: { db: dbPath, home: ${JSON.stringify(dir)} } },
        './bus': { bus: { emit() {} } },
        './action-log': { recordAction() {} }
      })
      db.openDb()
      if (doSeed) {
        // Cover every 15 minutes around US spring-forward (2026-03-08), US fall-back (2026-11-01), and Chatham DST (2026-04-05)
        const windows = [
          Date.UTC(2026, 2, 7, 18, 0, 0),
          Date.UTC(2026, 3, 4, 10, 0, 0),
          Date.UTC(2026, 9, 31, 18, 0, 0)
        ]
        let seq = 0
        for (const start of windows) {
          for (let step = 0; step < 192; step++) {
            seq++
            const ts = start + step * 900_000 + (step % 7) * 1000
            const trigger = step % 11 === 0 ? 'imported' : 'ui'
            db.insertRun({
              id: 'tz-' + seq,
              title: 'tz',
              provider: 'claude',
              model: null,
              status: step % 4 === 0 ? 'failed' : 'succeeded',
              trigger,
              triggerRef: trigger === 'imported' ? 'imp-' + seq : null,
              conversationKey: 'ui:tz',
              cwd: '/tmp',
              prompt: 'p',
              sessionId: null,
              parentRunId: null,
              result: null,
              error: null,
              usage: step % 5 === 0 ? null : { inputTokens: 100 + step, outputTokens: 25 + (step % 13) },
              createdAt: ts,
              startedAt: ts,
              finishedAt: ts + 10
            })
          }
        }
      }
      assert.equal(db.isRunStatsRollupReady(), true)
      const raw = (sinceMs) => {
        const rows = sql.prepare('SELECT status, COUNT(*) c FROM runs WHERE created_at >= ? GROUP BY status').all(sinceMs)
        const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.c]))
        const byDay = sql.prepare(
          "SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', 'localtime') day, COUNT(*) count, COALESCE(SUM(json_extract(usage,'$.inputTokens') + json_extract(usage,'$.outputTokens')),0) tokens FROM runs WHERE created_at >= ? AND trigger != 'imported' GROUP BY day ORDER BY day"
        ).all(sinceMs).map((r) => ({ day: r.day, count: r.count, tokens: r.tokens }))
        return { total: rows.reduce((a, r) => a + r.c, 0), byStatus, byDay }
      }
      for (const since of [0, Date.UTC(2026, 2, 8, 6, 30, 0), Date.UTC(2026, 3, 4, 15, 45, 0), Date.UTC(2026, 10, 1, 5, 15, 0)]) {
        assert.deepEqual(db.runStats(since), raw(since), 'TZ=' + process.env.TZ + ' since=' + since)
      }
      sql.close()
    `
    // Seed under America/New_York, then reopen the SAME DB file under other timezones with ZERO re-backfill!
    const tzs = ['America/New_York', 'UTC', 'Asia/Tokyo', 'Asia/Kolkata', 'Asia/Kathmandu', 'Pacific/Chatham']
    for (let i = 0; i < tzs.length; i++) {
      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: process.cwd(),
        env: { ...process.env, TZ: tzs[i], TEST_DB_PATH: dbPath, TEST_SEED: i === 0 ? '1' : '0' },
        stdio: 'pipe'
      })
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
