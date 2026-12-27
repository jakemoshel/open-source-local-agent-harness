import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadModule } from './load-module.mjs'

async function openHarness(dbPath = ':memory:') {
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

const makeRun = (id, trigger, status, createdAt) => ({
  id, title: id, provider: 'claude', model: null, status, trigger, triggerRef: null,
  conversationKey: `conv:${id}`, cwd: '/tmp', prompt: 'p', sessionId: null, parentRunId: null,
  result: 'ok', error: null, usage: null, createdAt, startedAt: createdAt, finishedAt: createdAt + 1
})

test('migration creates hot-query indexes and is idempotent across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-hot-queries-mig-'))
  const dbPath = join(dir, 'jarvis.db')
  try {
    const h1 = await openHarness(dbPath)
    const names = h1.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name)
    assert.ok(names.includes('faults_due_eligible'))
    assert.ok(names.includes('events_transcript_ts'))
    assert.ok(names.includes('skill_activity_stats'))
    const version = h1.sql.pragma('user_version', { simple: true })
    assert.ok(version >= 4)
    // Simulate re-running the migration on a database that already has the indexes.
    h1.sql.pragma(`user_version = ${version - 1}`)
    h1.sql.close()

    const h2 = await openHarness(dbPath)
    assert.equal(h2.sql.pragma('user_version', { simple: true }), version)
    h2.sql.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('EXPLAIN QUERY PLAN uses the new indexes for all three hot queries', async () => {
  const { sql } = await openHarness()
  try {
    const faultPlan = sql.prepare(`EXPLAIN QUERY PLAN SELECT * FROM faults
      WHERE status = 'open' AND next_attempt_at <= @now
        AND (cls = 'code' OR (cls = 'unknown' AND window_count >= 3))
        AND (cls = 'code' OR @now - window_start <= @window)
        AND (@attempts = 0 OR attempts < @attempts)
      ORDER BY COALESCE(json_extract(assessment, '$.priority'), 50) + MIN(count, 20) + MIN((@now-first_seen)/3600000, 30) DESC, first_seen ASC
      LIMIT 1`).all({ now: 1000, attempts: 3, window: 86_400_000 }).map((r) => r.detail).join('\n')
    assert.match(faultPlan, /SEARCH faults USING INDEX faults_due_eligible/)

    const tsPlan = sql.prepare(`EXPLAIN QUERY PLAN SELECT e.id, e.ts, e.type, e.data, r.id AS run_id, r.conversation_key, r.trigger
      FROM events e JOIN runs r ON r.id = e.run_id
      WHERE +e.id >= ? AND +e.id <= ? AND e.ts >= ? AND e.type IN ('user','text') AND (? = 0 OR e.type = 'user')
        AND r.trigger IN ('ui','slack','imessage')
      ORDER BY +e.id LIMIT 100`).all(1, 1000, 500, 0).map((r) => r.detail).join('\n')
    assert.match(tsPlan, /SEARCH e USING INDEX events_transcript_ts/)

    const idPlan = sql.prepare(`EXPLAIN QUERY PLAN SELECT e.id, e.ts, e.type, e.data, r.id AS run_id, r.conversation_key, r.trigger
      FROM events e JOIN runs r ON r.id = e.run_id
      WHERE e.id >= ? AND e.id <= ? AND e.ts >= ? AND e.type IN ('user','text') AND (? = 0 OR e.type = 'user')
        AND r.trigger IN ('ui','slack','imessage')
      ORDER BY e.id LIMIT 100`).all(900, 1000, 0, 0).map((r) => r.detail).join('\n')
    assert.match(idPlan, /SEARCH e USING INTEGER PRIMARY KEY/)

    const skillPlan = sql.prepare(`EXPLAIN QUERY PLAN SELECT a.name,
      SUM(a.action = 'suggested') suggested, SUM(a.action = 'loaded') loaded,
      SUM(a.action = 'loaded' AND r.status = 'succeeded') succeeded,
      SUM(a.action = 'loaded' AND r.status = 'failed') failed,
      MAX(CASE WHEN a.action = 'loaded' THEN a.ts END) lastLoadedAt
      FROM skill_activity a JOIN runs r ON r.id = a.run_id WHERE a.ts >= ? GROUP BY +a.name ORDER BY loaded DESC, a.name`).all(500).map((r) => r.detail).join('\n')
    assert.match(skillPlan, /SEARCH a USING COVERING INDEX skill_activity_stats/)
  } finally {
    sql.close()
  }
})

test('nextDueFault eligibility and priority match faultDue across all fault classes and windows', async () => {
  const { sql, faultsMod } = await openHarness()
  try {
    const now = 100_000_000
    const day = faultsMod.FAULT_WINDOW_MS
    // Ineligible: env, one-off unknown, stale repeating unknown, future next_attempt_at, settled code
    faultsMod.recordFault({ source: 'crash', error: new Error('ENOSPC: disk full') }, now)
    faultsMod.recordFault({ source: 'op:a', error: new Error('one-off unknown') }, now)
    faultsMod.recordFault({ source: 'op:b', error: new Error('two-off unknown') }, now)
    faultsMod.recordFault({ source: 'op:b', error: new Error('two-off unknown') }, now + 1)
    for (let i = 0; i < 3; i++) faultsMod.recordFault({ source: 'op:stale', error: new Error('stale unknown') }, now - day - 10_000 + i)
    const future = faultsMod.recordFault({ source: 'crash', error: new TypeError('future code') }, now)
    faultsMod.updateFault(future.fingerprint, { nextAttemptAt: now + 60_000 })
    const shipped = faultsMod.recordFault({ source: 'crash', error: new TypeError('shipped code') }, now)
    faultsMod.updateFault(shipped.fingerprint, { status: 'shipped' })
    assert.equal(faultsMod.nextDueFault(3, now), null)

    // Eligible repeating unknown within window
    let rep
    for (let i = 0; i < 3; i++) rep = faultsMod.recordFault({ source: 'op:rep', error: new Error('repeating unknown') }, now - 1000 + i)
    assert.equal(faultsMod.nextDueFault(3, now)?.fingerprint, rep.fingerprint)

    // Higher-priority code fault beats repeating unknown
    const urgent = faultsMod.recordFault({
      source: 'crash',
      error: new TypeError('urgent code bug'),
      assessment: { size: 'small', reason: 'x', files: [], components: [], estimatedMinutes: 5, validation: 'test', priority: 90 }
    }, now)
    assert.equal(faultsMod.nextDueFault(3, now)?.fingerprint, urgent.fingerprint)

    // Exhausted attempts skips urgent when maxAttempts > 0, but still returns it when maxAttempts = 0
    faultsMod.updateFault(urgent.fingerprint, { attempts: 3 })
    assert.equal(faultsMod.nextDueFault(3, now)?.fingerprint, rep.fingerprint)
    assert.equal(faultsMod.nextDueFault(0, now)?.fingerprint, urgent.fingerprint)
  } finally {
    sql.close()
  }
})

test('transcriptPage returns identical ordered events for ts-window and incremental modes, including out-of-order ts', async () => {
  const { sql, dbMod, contextMod } = await openHarness()
  try {
    const now = Date.now()
    const oldTs = now - 48 * 3_600_000
    dbMod.insertRun(makeRun('r-ui', 'ui', 'succeeded', oldTs))
    dbMod.insertRun(makeRun('r-sched', 'schedule', 'succeeded', now))
    dbMod.insertRun(makeRun('r-slack', 'slack', 'succeeded', now))

    // Old events outside 26h window
    dbMod.appendEvent('r-ui', 'user', { text: 'old user' }, oldTs)
    dbMod.appendEvent('r-ui', 'text', { text: 'old assistant' }, oldTs + 10)
    // Recent events with out-of-order timestamps and non-transcript noise
    const e1 = dbMod.appendEvent('r-ui', 'user', { text: 'recent first' }, now - 1000)
    dbMod.appendEvent('r-ui', 'tool_call', { name: 'noop' }, now - 900)
    dbMod.appendEvent('r-sched', 'user', { text: 'schedule excluded' }, now - 800)
    const e2 = dbMod.appendEvent('r-slack', 'text', { text: 'recent second earlier ts' }, now - 5000)
    const e3 = dbMod.appendEvent('r-slack', 'user', { text: 'recent third' }, now - 200)

    const p26 = contextMod.transcriptPage(26, 5000)
    assert.deepEqual(p26.sources, [`event:${e1.id}`, `event:${e2.id}`, `event:${e3.id}`])

    const p26UserOnly = contextMod.transcriptPage(26, 5000, undefined, undefined, true)
    assert.deepEqual(p26UserOnly.sources, [`event:${e1.id}`, `event:${e3.id}`])

    // Multi-page pagination with small maxChars
    const collected = []
    let page = contextMod.transcriptPage(26, 120)
    collected.push(...page.sources)
    while (page.nextCursor) {
      page = contextMod.transcriptPage(26, 120, page.nextCursor)
      collected.push(...page.sources)
    }
    assert.deepEqual(collected, [`event:${e1.id}`, `event:${e2.id}`, `event:${e3.id}`])

    // Incremental mode (since = 0) after old events
    const pInc = contextMod.transcriptPage(26, 5000, undefined, e1.id - 1)
    assert.deepEqual(pInc.sources, [`event:${e1.id}`, `event:${e2.id}`, `event:${e3.id}`])
  } finally {
    sql.close()
  }
})

test('skillStats aggregates accurately across since windows and preserves numeric-looking names', async () => {
  const { sql, dbMod, skillMod } = await openHarness()
  try {
    const now = Date.now()
    dbMod.insertRun(makeRun('r1', 'ui', 'succeeded', now - 10_000))
    dbMod.insertRun(makeRun('r2', 'ui', 'failed', now - 5_000))
    const ins = sql.prepare('INSERT INTO skill_activity (name, run_id, action, ts) VALUES (?, ?, ?, ?)')
    ins.run('123', 'r1', 'suggested', now - 10_000)
    ins.run('123', 'r1', 'loaded', now - 9_000)
    ins.run('123', 'r2', 'loaded', now - 4_000)
    ins.run('old-skill', 'r1', 'loaded', now - 10 * 86_400_000)

    const recent = skillMod.skillStats(now - 60_000)
    assert.equal(recent.length, 1)
    assert.deepEqual({ ...recent[0] }, {
      name: '123', suggested: 1, loaded: 2, succeeded: 1, failed: 1, lastLoadedAt: now - 4_000
    })

    const all = skillMod.skillStats(0)
    assert.equal(all.length, 2)
    assert.equal(all[0].name, '123')
    assert.equal(all[1].name, 'old-skill')
  } finally {
    sql.close()
  }
})

test('concurrent WAL writer does not break hot queries or cached statements', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-hot-queries-wal-'))
  const dbPath = join(dir, 'jarvis.db')
  try {
    const h = await openHarness(dbPath)
    const writer = new DatabaseSync(dbPath)
    writer.exec('PRAGMA busy_timeout = 5000')
    try {
      const now = Date.now()
      h.dbMod.insertRun(makeRun('r-wal', 'ui', 'succeeded', now))
      // Second connection writes while primary connection queries repeatedly
      writer.prepare('INSERT INTO events (run_id, seq, ts, type, data) VALUES (?, ?, ?, ?, ?)').run('r-wal', 1, now, 'user', '{"text":"from writer"}')
      writer.prepare('INSERT INTO skill_activity (name, run_id, action, ts) VALUES (?, ?, ?, ?)').run('wal-skill', 'r-wal', 'loaded', now)
      writer.prepare(`INSERT INTO faults
        (fingerprint, source, cls, name, message, sample, count, window_count, window_start, first_seen, last_seen, status, attempts, next_attempt_at, assessment)
        VALUES ('fp-wal', 'crash', 'code', 'TypeError', 'wal', 'wal', 1, 1, ?, ?, ?, 'open', 0, 0, NULL)`).run(now, now, now)

      assert.equal(h.faultsMod.nextDueFault(3, now)?.fingerprint, 'fp-wal')
      assert.equal(h.contextMod.transcriptPage(26, 5000).sources.length, 1)
      assert.equal(h.skillMod.skillStats(now - 1000)[0]?.name, 'wal-skill')
    } finally {
      writer.close()
      h.sql.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
