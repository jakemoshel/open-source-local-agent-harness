import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadModule } from './load-module.mjs'

async function openDb(dbPath = ':memory:') {
  const { DatabaseSync } = await import('node:sqlite')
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
    './paths': { paths: { db: dbPath, home: tmpdir() } },
    './bus': { bus: { emit() {} } }
  })
  db.openDb()
  return { db, sql }
}

/** Deterministic PRNG (mulberry32) so randomized parity failures are always reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const likeEsc = (q) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`

function refListRuns(sql, opts) {
  const where = []
  const params = []
  if (opts.status) (where.push('status = ?'), params.push(opts.status))
  if (opts.trigger) (where.push('trigger = ?'), params.push(opts.trigger))
  if (opts.since !== undefined) (where.push('created_at >= ?'), params.push(opts.since))
  if (opts.conversationKey) (where.push('conversation_key = ?'), params.push(opts.conversationKey))
  if (opts.parentRunId) (where.push('parent_run_id = ?'), params.push(opts.parentRunId))
  if (opts.before !== undefined) {
    if (opts.beforeId !== undefined) (where.push('(created_at, id) < (?, ?)'), params.push(opts.before, opts.beforeId))
    else (where.push('created_at < ?'), params.push(opts.before))
  }
  if (opts.q) {
    const p = likeEsc(opts.q)
    where.push("(title LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\')")
    params.push(p, p)
  }
  const limit = opts.limit ?? 100
  params.push(limit)
  return sql.prepare(
    `SELECT id, created_at FROM runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT ?`
  ).all(...params).map((r) => ({ id: r.id, created_at: r.created_at }))
}

function assertConvParity(sql, actual, limit, q) {
  const p = likeEsc(q)
  const allMatching = sql.prepare(
    `SELECT key, updated_at updatedAt FROM conversation_summaries
     WHERE key IN (
       SELECT conversation_key FROM runs
       WHERE conversation_key IS NOT NULL AND (title LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\')
     )
     ORDER BY updated_at DESC`
  ).all(p, p)
  const expectedLen = limit < 0 ? allMatching.length : Math.min(limit, allMatching.length)
  assert.equal(actual.length, expectedLen, `listConversations length mismatch for q=${q} limit=${limit}`)
  if (expectedLen === 0) return

  // Exact updatedAt sequence must match, and keys must be a valid tie-preserving selection from allMatching.
  const expectedTs = allMatching.slice(0, expectedLen).map((r) => r.updatedAt)
  const actualTs = actual.map((r) => r.updatedAt)
  assert.deepEqual(actualTs, expectedTs, `listConversations updatedAt order mismatch for q=${q} limit=${limit}`)

  const cutoffTs = expectedTs[expectedTs.length - 1]
  const strictlyAbove = new Set(allMatching.filter((r) => r.updatedAt > cutoffTs).map((r) => r.key))
  const atCutoff = new Set(allMatching.filter((r) => r.updatedAt === cutoffTs).map((r) => r.key))
  const seen = new Set()
  for (const row of actual) {
    assert.ok(!seen.has(row.key), `duplicate conversation key ${row.key}`)
    seen.add(row.key)
    if (row.updatedAt > cutoffTs) assert.ok(strictlyAbove.has(row.key))
    else assert.ok(atCutoff.has(row.key))
  }
  for (const key of strictlyAbove) assert.ok(seen.has(key), `missing conversation ${key} above cutoff`)
}

test('randomized parity with out-of-order created_at, ties, filters, pagination, and fallback paths', async () => {
  const { db, sql } = await openDb()
  try {
    const rand = mulberry32(0x10_10_10)
    const statuses = ['succeeded', 'failed', 'cancelled']
    const triggers = ['ui', 'slack', 'imessage', 'schedule']
    const insert = sql.prepare(
      `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )

    // 3,200 runs (> MAX_RUNS_WALK_BUDGET=2000 for small limits) so common, rare, old-cluster fallback, and zero-hit all trigger.
    const totalRuns = 3200
    const convCount = 900
    sql.exec('BEGIN')
    for (let i = 0; i < totalRuns; i++) {
      // Deliberately scramble created_at relative to rowid AND introduce frequent timestamp ties (quantized to buckets of 5).
      const rawTs = Math.floor(rand() * 800) * 5
      const ts = 1_700_000_000_000 + rawTs
      const convIdx = Math.floor(rand() * convCount)
      const ck = rand() < 0.08 ? null : `ui:c-${convIdx}`
      const parent = rand() < 0.1 ? `parent-${i % 15}` : null
      const tokens = ['common_everywhere']
      if (rand() < 0.2) tokens.push('medium_twenty')
      // Cluster > 129 matches strictly in the oldest timestamps (ts < base + 300) to force bounded-walk fallback.
      if (rawTs < 300 && i % 2 === 0) tokens.push('old_only_cluster')
      if (i % 60 === 7) tokens.push('rare_fifty')
      if (i === 1234) tokens.push('unique_needle_xyz')
      if (rand() < 0.15) tokens.push('50%_literal')
      const title = `Run ${i} ${tokens[0]} ${tokens[1] ?? ''}`
      const prompt = `Prompt body ${tokens.join(' ')} end`
      insert.run(
        `r-${String(i).padStart(4, '0')}`,
        title,
        i % 2 === 0 ? 'claude' : 'codex',
        null,
        statuses[i % statuses.length],
        triggers[i % triggers.length],
        null,
        ck,
        '/tmp',
        prompt,
        null,
        parent,
        'ok',
        null,
        null,
        ts,
        ts,
        ts + 10
      )
    }
    // Also backdate some late-rowid runs and forward-date some early-rowid runs via UPDATE.
    sql.prepare("UPDATE runs SET created_at = 1700000009999 WHERE id IN ('r-0001', 'r-0002')").run()
    sql.prepare("UPDATE runs SET created_at = 1699999990000 WHERE id IN ('r-3198', 'r-3199')").run()
    sql.exec('COMMIT')

    const queries = [
      'common_everywhere', // > 129 hits, bounded walk succeeds immediately
      'medium_twenty',     // > 129 hits, bounded walk succeeds within budget
      'old_only_cluster',  // > 129 hits, all at oldest timestamps -> forces bounded walk fallback to full FTS
      'rare_fifty',        // < 129 hits -> exact json_each path
      'unique_needle_xyz', // 1 hit -> exact json_each path
      '50%_literal',       // special LIKE wildcard escaping
      'zzz_zero_hits',     // 0 hits -> fast empty return
      '50'                 // < 3 codepoints -> non-FTS LIKE path
    ]

    for (const q of queries) {
      for (const limit of [0, 1, 7, 30, 100, -1]) {
        const actual = db.listRuns({ q, limit }).map((r) => ({ id: r.id, created_at: r.createdAt }))
        const expected = refListRuns(sql, { q, limit })
        assert.deepEqual(actual, expected, `listRuns parity failed for q=${q} limit=${limit}`)
      }
      for (const limit of [0, 1, 10, 50, 150, -1]) {
        const actual = db.listConversations(limit, q)
        assertConvParity(sql, actual, limit, q)
      }
    }

    // Randomized filter + cursor-pagination combinations
    for (let trial = 0; trial < 40; trial++) {
      const q = queries[Math.floor(rand() * queries.length)]
      const opts = {
        q,
        limit: [1, 5, 15, 40][Math.floor(rand() * 4)],
        status: rand() < 0.4 ? statuses[Math.floor(rand() * statuses.length)] : undefined,
        trigger: rand() < 0.4 ? triggers[Math.floor(rand() * triggers.length)] : undefined,
        since: rand() < 0.3 ? 1_700_000_000_000 + Math.floor(rand() * 2000) : undefined,
        before: rand() < 0.3 ? 1_700_000_000_000 + 2000 + Math.floor(rand() * 2000) : undefined,
        conversationKey: rand() < 0.15 ? `ui:c-${Math.floor(rand() * convCount)}` : undefined,
        parentRunId: rand() < 0.15 ? `parent-${Math.floor(rand() * 15)}` : undefined
      }
      const actual = db.listRuns(opts).map((r) => ({ id: r.id, created_at: r.createdAt }))
      const expected = refListRuns(sql, opts)
      assert.deepEqual(actual, expected, `filtered listRuns parity failed on trial ${trial}: ${JSON.stringify(opts)}`)
    }

    // Full page-by-page cursor pagination across ties & out-of-order rows
    for (const q of ['common_everywhere', 'old_only_cluster', 'rare_fifty']) {
      const expectedAll = refListRuns(sql, { q, limit: -1 }).map((r) => r.id)
      const paged = []
      let before
      let beforeId
      while (true) {
        const page = db.listRuns({ q, limit: 17, before, beforeId })
        if (!page.length) break
        for (const r of page) paged.push(r.id)
        const last = page[page.length - 1]
        before = last.createdAt
        beforeId = last.id
      }
      assert.deepEqual(paged, expectedAll, `cursor pagination mismatch for q=${q}`)
    }
  } finally {
    sql.close()
  }
})

test('listConversations ranks a conversation by its newest turn even when only an older turn matches q', async () => {
  const { db, sql } = await openDb()
  try {
    const mk = (id, ck, prompt, createdAt) => ({
      id, title: prompt, provider: 'claude', model: null, status: 'succeeded', trigger: 'ui',
      triggerRef: null, conversationKey: ck, cwd: '/tmp', prompt, sessionId: null, parentRunId: null,
      result: 'ok', error: null, usage: null, createdAt, startedAt: createdAt, finishedAt: createdAt + 1
    })
    // Seed > 129 matching runs in newer conversations so the bounded walk path is exercised.
    for (let i = 0; i < 150; i++) {
      db.insertRun(mk(`m-${i}`, `ui:mid-${i}`, 'shared_phrase here', 1000 + i))
    }
    // Conv A matched at t=10 (oldest rowid/timestamp!) but got an unrelated follow-up at t=99999 (newest updated_at!).
    db.insertRun(mk('a-1', 'ui:conv-a', 'shared_phrase origin', 10))
    db.insertRun(mk('a-2', 'ui:conv-a', 'unrelated follow-up', 99_999))

    const top1 = db.listConversations(1, 'shared_phrase')
    assert.equal(top1.length, 1)
    assert.equal(top1[0].key, 'ui:conv-a')
    assert.equal(top1[0].updatedAt, 99_999)
    assert.equal(top1[0].turns, 2)
  } finally {
    sql.close()
  }
})

test('bounded search survives restart and concurrent WAL reads/writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-fts-wal-'))
  const dbPath = join(dir, 'jarvis.db')
  try {
    const first = await openDb(dbPath)
    try {
      first.sql.exec('BEGIN')
      const ins = first.sql.prepare(
        `INSERT INTO runs (id,title,provider,status,trigger,conversation_key,cwd,prompt,created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`
      )
      for (let i = 0; i < 200; i++) {
        // Out-of-order timestamps
        const ts = i % 2 === 0 ? 10_000 + i : 5_000 - i
        ins.run(`wal-${i}`, `common_wal_token ${i}`, 'claude', 'succeeded', 'ui', `ui:w-${i % 100}`, '/tmp', `common_wal_token body ${i}`, ts)
      }
      first.sql.exec('COMMIT')
    } finally {
      first.sql.close()
    }

    // Reopen after simulated restart + concurrent WAL connection
    const second = await openDb(dbPath)
    const { DatabaseSync } = await import('node:sqlite')
    const concurrent = new DatabaseSync(dbPath)
    try {
      // Insert a backdated + a newest row from the concurrent connection
      concurrent.prepare(
        `INSERT INTO runs (id,title,provider,status,trigger,conversation_key,cwd,prompt,created_at)
         VALUES ('ext-new','common_wal_token newest','claude','succeeded','ui','ui:ext','/tmp','common_wal_token ext',999999),
                ('ext-old','common_wal_token oldest','claude','succeeded','ui','ui:ext-old','/tmp','common_wal_token ext',1)`
      ).run()

      const runs = second.db.listRuns({ q: 'common_wal_token', limit: 5 })
      assert.equal(runs[0].id, 'ext-new')
      assert.equal(runs.length, 5)
      for (let i = 1; i < runs.length; i++) {
        assert.ok(runs[i - 1].createdAt >= runs[i].createdAt)
      }

      const convs = second.db.listConversations(5, 'common_wal_token')
      assert.equal(convs[0].key, 'ui:ext')
      assert.equal(convs.length, 5)
    } finally {
      concurrent.close()
      second.sql.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('source-filtered search bounds index scan before falling back to FTS when trigger is rare', async () => {
  const { db, sql } = await openDb()
  try {
    const ins = sql.prepare(
      `INSERT INTO runs (id,title,provider,status,trigger,trigger_ref,conversation_key,cwd,prompt,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    )
    sql.exec('BEGIN')
    // 2 old runs with trigger='agent' matching a common term
    ins.run('ag-1', 'common_src_token a', 'claude', 'succeeded', 'agent', 'ref-1', 'agent:1', '/tmp', 'common_src_token body', 100)
    ins.run('ag-2', 'common_src_token b', 'claude', 'succeeded', 'agent', 'ref-2', 'agent:2', '/tmp', 'common_src_token body', 200)
    // 3,000 newer runs with trigger='ui' also matching the same common term
    for (let i = 0; i < 3000; i++) {
      ins.run(`ui-${i}`, 'common_src_token ui', 'claude', 'succeeded', 'ui', null, `ui:${i}`, '/tmp', 'common_src_token body', 10_000 + i)
    }
    sql.exec('COMMIT')

    const hits = db.listRuns({ trigger: 'agent', q: 'common_src_token', limit: 10 })
    assert.deepEqual(hits.map((r) => r.id), ['ag-2', 'ag-1'])
    const byRef = db.listRuns({ trigger: 'agent', triggerRef: 'ref-1', q: 'common_src_token', limit: 10 })
    assert.deepEqual(byRef.map((r) => r.id), ['ag-1'])
  } finally {
    sql.close()
  }
})

test('listConversations caps cumulative turns scanned when many FTS hits live in one chat', async () => {
  const { db, sql } = await openDb()
  try {
    const ins = sql.prepare(
      `INSERT INTO runs (id,title,provider,status,trigger,conversation_key,cwd,prompt,created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    )
    sql.exec('BEGIN')
    // 1 old chat with 150 matching turns (> FTS_PROBE_LIMIT)
    for (let t = 0; t < 150; t++) {
      ins.run(`hit-${t}`, 'single_chat_burst', 'claude', 'succeeded', 'ui', 'ui:old-hit', '/tmp', `single_chat_burst ${t}`, 100 + t)
    }
    // 200 newer chats with 30 non-matching turns each (6,000 turns total > turnBudget)
    for (let c = 0; c < 200; c++) {
      for (let t = 0; t < 30; t++) {
        ins.run(`miss-${c}-${t}`, 'unrelated', 'claude', 'succeeded', 'ui', `ui:recent-${c}`, '/tmp', 'unrelated turn', 10_000 + c * 100 + t)
      }
    }
    sql.exec('COMMIT')

    const hits = db.listConversations(10, 'single_chat_burst')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].key, 'ui:old-hit')
    assert.equal(hits[0].turns, 150)
  } finally {
    sql.close()
  }
})
