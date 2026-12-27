import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

async function database(emit = () => {}) {
  const { DatabaseSync } = await import('node:sqlite')
  const sql = new DatabaseSync(':memory:')
  class Adapter { constructor() { return sql } }
  sql.pragma = (pragma, options) => options?.simple
    ? Object.values(sql.prepare(`PRAGMA ${pragma}`).get())[0]
    : sql.exec(`PRAGMA ${pragma}`)
  sql.transaction = (fn) => () => {
    sql.exec('BEGIN')
    try { fn(); sql.exec('COMMIT') } catch (err) { sql.exec('ROLLBACK'); throw err }
  }
  const db = await loadModule('src/main/db.ts', {
    'better-sqlite3': { default: Adapter },
    './paths': { paths: { db: ':memory:' } },
    './bus': { bus: { emit } }
  })
  db.openDb()
  return { db, sql }
}

const run = (id, conversationKey, prompt, createdAt) => ({ id, title: prompt, provider: 'claude', model: null, status: 'succeeded', trigger: 'ui', triggerRef: null, conversationKey, cwd: '/tmp', prompt, sessionId: null, parentRunId: null, result: 'ok', error: null, usage: null, createdAt, startedAt: createdAt, finishedAt: createdAt + 1 })

test('launch keys are scoped by parent and return an existing finished run', async () => {
  const { db, sql } = await database()
  try {
    const original = run('r1', null, 'first', 100)
    assert.deepEqual(db.insertRun(original, 'key'), original)
    assert.deepEqual(db.insertRun(run('r2', null, 'retry', 200), 'key'), original)
    assert.equal(db.insertRun({ ...run('r3', null, 'child', 300), parentRunId: 'parent' }, 'key').id, 'r3')
    assert.equal(db.insertRun(run('r4', null, 'different', 400), 'other').id, 'r4')
    db.insertRun(run('r5', null, 'unkeyed', 500))
    db.insertRun(run('r6', null, 'unkeyed', 600))
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM runs').get().n, 5)
  } finally { sql.close() }
})

test('clearing a kv key deletes its row instead of storing null, and undefined cannot throw', async () => {
  const { db, sql } = await database()
  try {
    db.kvSet('a', 1)
    db.kvSet('a', null)
    db.kvSet('b', undefined)
    assert.equal(db.kvGet('a'), null)
    assert.equal(db.kvGet('b'), null)
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM kv').get().n, 0)
    db.kvSet('c', false)
    assert.equal(db.kvGet('c'), false)
  } finally { sql.close() }
})

test('a chat search lists whole conversations, not just the turns that matched', async () => {
  const { db, sql } = await database()
  try {
    db.insertRun(run('r1', 'ui:a', 'plan the trip', 100))
    db.insertRun(run('r2', 'ui:a', 'book hotels', 200))
    db.insertRun(run('r3', 'ui:b', 'unrelated', 300))
    const [hit, ...rest] = db.listConversations(10, 'trip')
    assert.equal(rest.length, 0)
    assert.equal(hit.key, 'ui:a')
    assert.equal(hit.turns, 2)
    assert.equal(hit.updatedAt, 200)
  } finally { sql.close() }
})

test('a tool result without content stringifies to empty text instead of crashing the run', async () => {
  const { stringifyOutput } = await loadModule('src/main/providers/types.ts')
  assert.equal(stringifyOutput(undefined), '')
  assert.equal(stringifyOutput(undefined).slice(0, 10), '')
  assert.equal(stringifyOutput([{ type: 'text', text: 'hi' }]), 'hi')
})


test('timing report groups recent samples and omits missing phases', async () => {
  const { db, sql } = await database()
  try {
    const now = 800_000_000
    const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, runPath: 'casual', warmHit: true }
    db.insertRun({ ...run('a', null, 'a', now), usage: { ...usage, prepMs: 0, totalMs: 10 } })
    db.insertRun({ ...run('b', null, 'b', now), usage: { ...usage, totalMs: 50 } })
    db.insertRun({ ...run('old', null, 'old', now - 8 * 86_400_000), usage: { ...usage, totalMs: 100 } })
    assert.deepEqual(db.runTimings(now), { 'ui:casual:warm': {
      prepMs: { n: 1, p50: 0, p95: 0 }, totalMs: { n: 2, p50: 10, p95: 50 }
    } })
  } finally { sql.close() }
})

test('startup recovery, learning, approval, and prune queries use their indexes', async () => {
  const { sql } = await database()
  try {
    const plan = (query, ...params) => sql.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params).map(r => r.detail).join(' | ')
    assert.match(plan("SELECT * FROM runs WHERE status IN ('queued','running','awaiting_approval')"), /USING INDEX runs_status/)
    assert.match(plan('SELECT * FROM runs WHERE status = ? ORDER BY created_at DESC LIMIT ?', 'running', 50), /USING INDEX runs_status/)
    assert.doesNotMatch(plan('SELECT * FROM runs WHERE status = ? ORDER BY created_at DESC LIMIT ?', 'running', 50), /TEMP B-TREE/)
    assert.match(plan('SELECT * FROM runs WHERE parent_run_id = ? ORDER BY created_at DESC LIMIT ?', 'p1', 50), /USING INDEX runs_parent/)
    assert.doesNotMatch(plan('SELECT * FROM runs WHERE parent_run_id = ? ORDER BY created_at DESC LIMIT ?', 'p1', 50), /TEMP B-TREE/)
    assert.match(plan("SELECT 1 FROM runs WHERE title LIKE '↻ %' AND status IN ('queued','running','awaiting_approval') LIMIT 1"), /USING INDEX runs_status/)
    assert.match(plan("SELECT id FROM runs WHERE title = '↻ Curate memory & skills' AND status IN ('queued','running','awaiting_approval') LIMIT 1"), /USING INDEX runs_status/)
    assert.match(plan("SELECT * FROM approvals WHERE status = 'pending'"), /USING INDEX approvals_status/)
    assert.match(plan('SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?', 'pending', 50), /USING INDEX approvals_status/)
    assert.doesNotMatch(plan('SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?', 'pending', 50), /TEMP B-TREE/)
    assert.match(plan(`SELECT runs.*, d.target, d.state FROM reply_delivery d JOIN runs ON runs.id = d.run_id
      WHERE d.state IN ('pending','sending','queued','uncertain') AND (d.state != 'uncertain' OR d.noted = 0)
        AND runs.finished_at BETWEEN ? AND ? AND (runs.error IS NULL OR runs.error != ?) ORDER BY runs.finished_at`, 0, 100, 'err'),
      /USING INDEX reply_delivery_active/)
    assert.match(plan(`SELECT rowid, id, finished_at FROM runs
      WHERE finished_at IS NOT NULL AND trigger != 'imported' AND finished_at >= ? AND finished_at < ?
      ORDER BY finished_at, rowid LIMIT ?`, 0, 100, 200), /USING INDEX runs_prune_finished/)
    assert.match(plan(`SELECT rowid, id, finished_at FROM runs
      WHERE finished_at IS NOT NULL AND trigger != 'imported' AND (finished_at, rowid) > (?, ?) AND finished_at < ?
      ORDER BY finished_at, rowid LIMIT ?`, 0, 1, 100, 200), /USING INDEX runs_prune_finished/)
  } finally { sql.close() }
})

test('interruptedReplies returns active and unnoted uncertain replies and skips sent or noted ones', async () => {
  const { db, sql } = await database()
  try {
    const now = 1_000_000_000
    for (const [id, state, noted] of [
      ['r-pending', 'pending', 0],
      ['r-sending', 'sending', 0],
      ['r-queued', 'queued', 0],
      ['r-uncertain-open', 'uncertain', 0],
      ['r-uncertain-noted', 'uncertain', 1],
      ['r-sent', 'sent', 0]
    ]) {
      db.insertRun(run(id, null, id, now - 10_000))
      sql.prepare('INSERT INTO reply_delivery (run_id, target, state, noted) VALUES (?, ?, ?, ?)').run(id, 'imessage:owner', state, noted)
    }
    const ids = db.interruptedReplies(now).map(r => r.run.id).sort()
    assert.deepEqual(ids, ['r-pending', 'r-queued', 'r-sending', 'r-uncertain-open'])
  } finally { sql.close() }
})

test('chunked prune handles tied timestamps, watermark steady-state, retention decrease, and mid-run abort/resume', async () => {
  let invalidations = 0
  const { db, sql } = await database(event => { if (event === 'events:pruned') invalidations++ })
  const realNow = Date.now
  const now = 2_000_000_000_000
  const day = 86_400_000
  Date.now = () => now
  try {
    // 7 old runs sharing the exact same finished_at timestamp (tests tie keyset pagination across chunks)
    const oldTs = now - 40 * day
    for (let i = 0; i < 7; i++) {
      const id = `old-${i}`
      db.insertRun({ ...run(id, null, id, oldTs - 100), finishedAt: oldTs })
      db.appendEvent(id, 'user', { text: 'hi' }, oldTs)
      db.appendEvent(id, 'tool_call', { name: 'bash' }, oldTs + 1)
      db.appendEvent(id, 'tool_result', { output: 'ok' }, oldTs + 2)
      db.appendEvent(id, 'text', { text: 'done' }, oldTs + 3)
    }
    // An imported old run must never be pruned
    db.insertRun({ ...run('imp', null, 'imp', oldTs - 100), trigger: 'imported', finishedAt: oldTs })
    db.appendEvent('imp', 'tool_call', { name: 'bash' }, oldTs + 1)
    // A 20-day-old run (not expired at 30d retention, expired when retention drops to 10d)
    const midTs = now - 20 * day
    db.insertRun({ ...run('mid', null, 'mid', midTs - 100), finishedAt: midTs })
    db.appendEvent('mid', 'thinking', { text: 'hmm' }, midTs + 1)
    // A recent run
    db.insertRun({ ...run('new', null, 'new', now - 1000), finishedAt: now - 500 })
    db.appendEvent('new', 'tool_call', { name: 'bash' }, now - 400)

    // Abort after the first chunk (simulating crash/quit mid-prune), then resume
    const ac = new AbortController()
    let chunks = 0
    const partial = await db.pruneEventsChunked(30, {
      batchRuns: 3,
      batchEvents: 100,
      signal: ac.signal,
      onChunk: () => { chunks++; assert.equal(invalidations, 1); ac.abort() }
    })
    assert.equal(chunks, 1)
    assert.equal(partial, 6) // 3 runs * 2 prunable events
    assert.equal(db.kvGet('events:pruned_before'), oldTs)

    // Resume to completion
    const rest = await db.pruneEventsChunked(30, { batchRuns: 3, batchEvents: 100 })
    assert.equal(rest, 8) // remaining 4 old runs * 2 prunable events
    assert.equal(db.kvGet('events:pruned_before'), now - 30 * day)

    // Steady-state repeat is a no-op
    const afterResume = invalidations
    assert.equal(await db.pruneEventsChunked(30), 0)
    assert.equal(db.pruneEvents(30), 0)
    assert.equal(invalidations, afterResume)

    // Preserved events: 7*2 (user+text) + 1 (imported) + 1 (mid) + 1 (new) = 17
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM events').get().n, 17)

    // Decreasing retentionDays from 30 to 10 prunes the 20-day-old run
    assert.equal(await db.pruneEventsChunked(10), 1)
    assert.equal(db.kvGet('events:pruned_before'), now - 10 * day)
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM events').get().n, 16)
  } finally {
    Date.now = realNow
    sql.close()
  }
})

test('chunked prune strictly caps deleted events per chunk even for large single runs', async () => {
  const { db, sql } = await database()
  const realNow = Date.now
  const now = 2_000_000_000_000
  const day = 86_400_000
  Date.now = () => now
  try {
    const oldTs = now - 40 * day
    // Two runs with 9 eligible events each and batchEvents = 10 -> no chunk may delete > 10
    for (const id of ['big-1', 'big-2']) {
      db.insertRun({ ...run(id, null, id, oldTs - 100), finishedAt: oldTs })
      db.appendEvent(id, 'user', { text: 'keep' }, oldTs)
      for (let i = 0; i < 9; i++) db.appendEvent(id, 'tool_call', { i }, oldTs + i + 1)
    }
    // Single run with 25 eligible events -> splits cleanly across multiple chunks
    db.insertRun({ ...run('huge', null, 'huge', oldTs - 50), finishedAt: oldTs + 10 })
    for (let i = 0; i < 25; i++) db.appendEvent('huge', 'thinking', { i }, oldTs + i + 1)

    const chunkCounts = []
    const total = await db.pruneEventsChunked(30, {
      batchRuns: 50,
      batchEvents: 10,
      onChunk: ({ deleted }) => chunkCounts.push(deleted)
    })
    assert.equal(total, 43)
    assert.ok(chunkCounts.length >= 5, `expected >= 5 chunks, got ${chunkCounts}`)
    assert.ok(chunkCounts.every(c => c <= 10), `chunk exceeded batchEvents=10: ${chunkCounts}`)
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM events').get().n, 2)
  } finally {
    Date.now = realNow
    sql.close()
  }
})

test('FTS-backed run and chat search preserves exact LIKE substring semantics', async () => {
  const { db, sql } = await database()
  try {
    const rows = [
      { ...run('r1', 'ui:c1', '50% faster a_b path\\to\\file', 100), title: 'Reduce latency by 50%' },
      { ...run('r2', 'ui:c2', 'say """hello""" with   spaces', 200), title: 'Quotes and spacing' },
      { ...run('r3', 'ui:c3', 'a*b:c NOT AND OR (foo-bar+baz^qux)', 300), title: 'Operators test' },
      { ...run('r4', 'ui:c4', '日本語テスト prompt', 400), title: '中文测试标题' },
      { ...run('r5', 'ui:c5', 'two 😀a chars and 😀😀😀 triple', 500), title: 'Emoji test' },
      { ...run('r6', 'ui:c6', 'details for curation', 600), title: '↻ Curate memory & skills' },
      { ...run('r7', 'ui:c7', 'Quarterly Review notes', 700), title: 'CaseMixedTitle' },
      { ...run('r8', null, 'standalone run without conversation', 800), title: 'Standalone' }
    ]
    for (const r of rows) db.insertRun(r)

    const likeEsc = (q) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    const queries = [
      '50%', 'a_b', 'path\\to', '"""', '   ', 'a*b:c', 'NOT AND', '(foo-bar+baz^qux)',
      '中文测', '日本語', '😀😀😀', '😀a', '↻ Curate', 'arterly', 'casemixed',
      '50', '中', 'a', 'standalone', 'nonexistent_xyz'
    ]
    for (const q of queries) {
      const expectedRunIds = sql.prepare(
        `SELECT id FROM runs WHERE title LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\' ORDER BY created_at DESC`
      ).all(likeEsc(q), likeEsc(q)).map((r) => r.id)
      const actualRunIds = db.listRuns({ q, limit: 100 }).map((r) => r.id)
      assert.deepEqual(actualRunIds, expectedRunIds, `listRuns mismatch for q=${JSON.stringify(q)}`)

      const expectedConvKeys = sql.prepare(
        `SELECT conversation_key key FROM runs WHERE conversation_key IS NOT NULL
         AND conversation_key IN (SELECT conversation_key FROM runs WHERE title LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\')
         GROUP BY conversation_key ORDER BY MAX(created_at) DESC`
      ).all(likeEsc(q), likeEsc(q)).map((r) => r.key)
      const actualConvKeys = db.listConversations(100, q).map((c) => c.key)
      assert.deepEqual(actualConvKeys, expectedConvKeys, `listConversations mismatch for q=${JSON.stringify(q)}`)
    }
  } finally { sql.close() }
})

test('FTS-backed run search preserves pagination across tied timestamps', async () => {
  const { db, sql } = await database()
  try {
    db.insertRun(run('r1', 'ui:c1', 'matching phrase', 100))
    db.insertRun(run('r2', 'ui:c1', 'matching phrase', 100))
    db.insertRun(run('r3', 'ui:c1', 'unrelated text', 100))
    const q = 'matching phrase'
    assert.deepEqual(db.listRuns({ q, limit: 1 }).map(r => r.id), ['r2'])
    assert.deepEqual(db.listRuns({ q, before: 100, beforeId: 'r2' }).map(r => r.id), ['r1'])
    assert.deepEqual(db.listRuns({ q, before: 100, beforeId: 'r1' }), [])
  } finally { sql.close() }
})

test('conversation_summaries stays consistent across insert, out-of-order, update, delete and duplicate requestKey', async () => {
  const { db, sql } = await database()
  try {
    db.insertRun({ ...run('r1', 'ui:a', 'second turn', 200), title: 'Turn 2', provider: 'claude', status: 'running', trigger: 'ui' }, 'k1')
    // Duplicate requestKey should not increment turns
    db.insertRun({ ...run('r1-dup', 'ui:a', 'dup turn', 250), title: 'Dup', provider: 'codex', status: 'failed', trigger: 'ui' }, 'k1')
    // Out-of-order earlier turn (e.g. imported history) updates startedAt/title/source without clobbering updatedAt/lastStatus
    db.insertRun({ ...run('r0', 'ui:a', 'first turn', 100), title: 'Origin', provider: 'codex', status: 'succeeded', trigger: 'slack' })
    // Later turn updates updatedAt/provider/lastStatus
    db.insertRun({ ...run('r2', 'ui:a', 'third turn', 300), title: 'Turn 3', provider: 'codex', status: 'queued', trigger: 'ui' })
    // Null conversationKey never enters conversation_summaries
    db.insertRun(run('r-null', null, 'no conv', 400))

    let [conv] = db.listConversations(10)
    assert.deepEqual({ ...conv }, {
      key: 'ui:a', startedAt: 100, updatedAt: 300, turns: 3,
      title: 'Origin', provider: 'codex', lastStatus: 'queued', source: 'slack'
    })

    // Updating latest run status & provider propagates
    db.updateRun('r2', { status: 'succeeded', provider: 'claude', result: 'all good' })
    ;[conv] = db.listConversations(10)
    assert.equal(conv.lastStatus, 'succeeded')
    assert.equal(conv.provider, 'claude')
    assert.equal(conv.turns, 3)

    // Updating first run title propagates to both summary and FTS index
    db.updateRun('r0', { title: 'Renamed Origin Title' })
    ;[conv] = db.listConversations(10)
    assert.equal(conv.title, 'Renamed Origin Title')
    assert.deepEqual(db.listRuns({ q: 'Renamed Origin' }).map((r) => r.id), ['r0'])
    assert.deepEqual(db.listRuns({ q: 'Origin' }).map((r) => r.id), ['r0'])

    // Deleting latest turn recomputes updatedAt/lastStatus/provider/turns
    sql.prepare('DELETE FROM runs WHERE id = ?').run('r2')
    ;[conv] = db.listConversations(10)
    assert.equal(conv.turns, 2)
    assert.equal(conv.updatedAt, 200)
    assert.equal(conv.lastStatus, 'running')
    assert.equal(conv.provider, 'claude')

    // Deleting all remaining turns removes the conversation summary and FTS entries
    sql.prepare('DELETE FROM runs WHERE conversation_key = ?').run('ui:a')
    assert.deepEqual(db.listConversations(10), [])
    assert.deepEqual(db.listRuns({ q: 'Renamed Origin' }), [])
  } finally { sql.close() }
})

test('migration 8 backfills pre-existing runs and startup stale-run recovery updates summaries', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-mig8-'))
  const dbPath = join(dir, 'jarvis.db')
  try {
    // Create a pre-migration v3 database with existing runs (including an active run)
    const pre = new DatabaseSync(dbPath)
    pre.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, status TEXT NOT NULL,
        trigger TEXT NOT NULL, trigger_ref TEXT, conversation_key TEXT, cwd TEXT NOT NULL, prompt TEXT NOT NULL,
        session_id TEXT, parent_run_id TEXT, result TEXT, error TEXT, usage TEXT,
        created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, request_key TEXT
      );
      CREATE UNIQUE INDEX runs_request_key ON runs(COALESCE(parent_run_id, ''), request_key) WHERE request_key IS NOT NULL;
      CREATE TABLE conversations (key TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT, cwd TEXT, updated_at INTEGER NOT NULL, context TEXT);
      CREATE TABLE faults (fingerprint TEXT PRIMARY KEY, source TEXT NOT NULL, cls TEXT NOT NULL, name TEXT NOT NULL, message TEXT NOT NULL, sample TEXT NOT NULL, count INTEGER NOT NULL, window_count INTEGER NOT NULL, window_start INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL, repair_run_id TEXT, commit_sha TEXT, note TEXT, assessment TEXT);
      CREATE TABLE jobs (id TEXT PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL, run_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_error TEXT, output TEXT, run_id TEXT UNIQUE);
      INSERT INTO runs (id,title,provider,status,trigger,conversation_key,cwd,prompt,created_at) VALUES
        ('old-1','Backfill alpha','claude','succeeded','ui','ui:legacy','/tmp','search_needle_legacy',100),
        ('old-2','Backfill beta','codex','running','ui','ui:legacy','/tmp','in flight before crash',200);
      PRAGMA user_version = 3;
    `)
    pre.close()

    const openFile = async () => {
      const sql = new DatabaseSync(dbPath)
      class Adapter { constructor() { return sql } }
      sql.pragma = (pragma, options) => options?.simple
        ? Object.values(sql.prepare(`PRAGMA ${pragma}`).get())[0]
        : sql.exec(`PRAGMA ${pragma}`)
      sql.transaction = (fn) => () => {
        sql.exec('BEGIN')
        try { const res = fn(); sql.exec('COMMIT'); return res } catch (err) { sql.exec('ROLLBACK'); throw err }
      }
      const mod = await loadModule('src/main/db.ts', {
        'better-sqlite3': { default: Adapter },
        './paths': { paths: { db: dbPath, home: dir } },
        './bus': { bus: { emit() {} } }
      })
      mod.openDb()
      return { db: mod, sql }
    }

    const first = await openFile()
    try {
      assert.ok(first.sql.pragma('user_version', { simple: true }) >= 8)
      // Startup stale-run recovery marks old-2 as failed; trigger must reflect failed in conversation_summaries
      const [conv] = first.db.listConversations(10, 'search_needle_legacy')
      assert.deepEqual({ ...conv }, {
        key: 'ui:legacy', startedAt: 100, updatedAt: 200, turns: 2,
        title: 'Backfill alpha', provider: 'codex', lastStatus: 'failed', source: 'ui'
      })
      assert.deepEqual(first.db.listRuns({ q: 'search_needle_legacy' }).map((r) => r.id), ['old-1'])
      // Insert a new run before restart
      first.db.insertRun(run('new-3', 'ui:legacy', 'post_migration_term', 300))
    } finally { first.sql.close() }

    // Reopen (restart) and verify persistence + concurrent reader on WAL
    const second = await openFile()
    const reader = new DatabaseSync(dbPath)
    try {
      assert.ok(second.sql.pragma('user_version', { simple: true }) >= 8)
      assert.equal(second.db.isRunsFtsReady(), false)
      // Fallback LIKE search works before chunked backfill finishes
      assert.deepEqual(second.db.listRuns({ q: 'post_migration_term' }).map((r) => r.id), ['new-3'])
      // Complete chunked backfill and verify FTS5 path + integrity
      await second.db.backfillRunsFtsChunked({ batchSize: 1 })
      assert.equal(second.db.isRunsFtsReady(), true)
      second.sql.exec("INSERT INTO runs_fts(runs_fts) VALUES('integrity-check')")
      assert.deepEqual(second.db.listRuns({ q: 'post_migration_term' }).map((r) => r.id), ['new-3'])
      const [conv] = second.db.listConversations(10)
      assert.equal(conv.turns, 3)
      assert.equal(conv.lastStatus, 'succeeded')
      // Concurrent read via separate WAL connection while writer inserts
      second.db.insertRun(run('new-4', 'ui:concurrent', 'concurrent_wal_check', 400))
      const row = reader.prepare('SELECT key, turns FROM conversation_summaries WHERE key = ?').get('ui:concurrent')
      assert.equal(row.key, 'ui:concurrent')
      assert.equal(row.turns, 1)
    } finally {
      reader.close()
      second.sql.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('randomized fuzz test: FTS5 search matches old LIKE query across 250+ random queries', async () => {
  const { db, sql } = await database()
  try {
    // Deterministic Mulberry32 PRNG so failures are 100% reproducible
    let seed = 0x10_ff_38_42
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const pick = (arr) => arr[Math.floor(rand() * arr.length)]

    const fragments = [
      'alpha', 'Beta', 'GAMMA', 'quarterly', 'roadmap', '50%', '100%done', 'a_b_c',
      'path\\to\\file', '"quoted"', '"""triple"""', "it's", '   ', 'AND', 'OR', 'NOT',
      'foo*bar:baz', '(x+y-z^2)', '中文测试', '日本語テスト', '한국어', 'café', 'naïve',
      'über', '😀', '🚀✨', '😀a', '↻ Curate', '↳ Prepare', 'needle_42', 'x', 'ab'
    ]
    const corpus = []
    for (let i = 0; i < 150; i++) {
      const ck = i % 10 === 0 ? null : `ui:fuzz-${i % 35}`
      const title = Array.from({ length: 3 + Math.floor(rand() * 3) }, () => pick(fragments)).join(pick([' ', '_', '-', '']))
      const prompt = Array.from({ length: 4 + Math.floor(rand() * 5) }, () => pick(fragments)).join(pick([' ', '  ', '\n', '/']))
      const createdAt = 1_700_000_000_000 + Math.floor(i / 2) * 1000 // include tied timestamps
      const r = { ...run(`fz-${String(i).padStart(3, '0')}`, ck, prompt, createdAt), title }
      db.insertRun(r)
      corpus.push(r)
    }

    assert.equal(db.isRunsFtsReady(), true)
    sql.exec("INSERT INTO runs_fts(runs_fts) VALUES('integrity-check')")

    const likeEsc = (q) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    const queries = new Set([
      '%', '_', '\\', '%%', '__', '50%', 'a_b', '"""', '   ', 'AND', 'NOT', 'OR',
      '中', '中文', '中文测', '😀', '😀a', '😀😀', 'caf', 'CAFÉ', '↻', '↻ C', 'no_such_match_999'
    ])
    // 180 random substrings of length 1..10 sampled from actual corpus titles & prompts (with random case flips)
    for (let i = 0; i < 180; i++) {
      const r = pick(corpus)
      const chars = Array.from(rand() < 0.5 ? r.title : r.prompt)
      if (!chars.length) continue
      const len = 1 + Math.floor(rand() * Math.min(10, chars.length))
      const start = Math.floor(rand() * (chars.length - len + 1))
      let q = chars.slice(start, start + len).join('')
      if (rand() < 0.35) q = rand() < 0.5 ? q.toUpperCase() : q.toLowerCase()
      if (q) queries.add(q)
    }
    // 70 synthetic queries combining wildcards, quotes, operators, unicode, and short fragments
    for (let i = 0; i < 70; i++) {
      const q = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(fragments)).join(pick(['', ' ', '%', '_', '"']))
      if (q) queries.add(q.slice(0, 16))
    }

    assert.ok(queries.size >= 200, `expected >= 200 unique fuzz queries, got ${queries.size}`)
    for (const q of queries) {
      const expectedRuns = sql.prepare(
        `SELECT id FROM runs WHERE title LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\' ORDER BY created_at DESC, id DESC LIMIT 200`
      ).all(likeEsc(q), likeEsc(q)).map((r) => r.id)
      const actualRuns = db.listRuns({ q, limit: 200 }).map((r) => r.id)
      assert.deepEqual(actualRuns, expectedRuns, `fuzz listRuns mismatch for q=${JSON.stringify(q)}`)

      const expectedConvs = sql.prepare(
        `SELECT conversation_key key FROM runs WHERE conversation_key IS NOT NULL
         AND conversation_key IN (SELECT conversation_key FROM runs WHERE title LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\')
         GROUP BY conversation_key ORDER BY MAX(created_at) DESC LIMIT 200`
      ).all(likeEsc(q), likeEsc(q)).map((r) => r.key)
      const actualConvs = db.listConversations(200, q).map((c) => c.key)
      // Compare sets + updatedAt ordering (ties in MAX(created_at) may order differently)
      assert.deepEqual([...actualConvs].sort(), [...expectedConvs].sort(), `fuzz listConversations set mismatch for q=${JSON.stringify(q)}`)
    }
  } finally { sql.close() }
})

test('chunked FTS backfill falls back to LIKE, stays consistent under live mutations and crash/resume, and survives mid-migration rollback', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-fts-chunk-'))
  const dbPath = join(dir, 'jarvis.db')
  try {
    // Build a pre-migration v7 DB with 50 runs across 25 conversations
    const pre = new DatabaseSync(dbPath)
    pre.exec(`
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
    const ins = pre.prepare(
      `INSERT INTO runs (id,title,provider,status,trigger,conversation_key,cwd,prompt,created_at) VALUES (?,?,?,?,?,?,?,?,?)`
    )
    for (let i = 1; i <= 50; i++) {
      const tag = String(i).padStart(2, '0')
      ins.run(`pre-${i}`, `PreRun title_${tag}`, 'claude', 'succeeded', 'ui', `ui:c-${i % 25}`, '/tmp', `prompt token_${tag}`, 1000 + i * 10)
    }
    // Simulate a crash mid-migration: begin a transaction that partially creates schema and rolls back
    pre.exec('BEGIN')
    pre.exec('CREATE TABLE conversation_summaries (key TEXT PRIMARY KEY)')
    pre.exec('ROLLBACK')
    assert.equal(pre.prepare('PRAGMA user_version').get().user_version, 7)
    pre.close()

    const openFile = async () => {
      const sql = new DatabaseSync(dbPath)
      class Adapter { constructor() { return sql } }
      sql.pragma = (pragma, options) => options?.simple
        ? Object.values(sql.prepare(`PRAGMA ${pragma}`).get())[0]
        : sql.exec(`PRAGMA ${pragma}`)
      sql.transaction = (fn) => () => {
        sql.exec('BEGIN')
        try { const res = fn(); sql.exec('COMMIT'); return res } catch (err) { sql.exec('ROLLBACK'); throw err }
      }
      const mod = await loadModule('src/main/db.ts', {
        'better-sqlite3': { default: Adapter },
        './paths': { paths: { db: dbPath, home: dir } },
        './bus': { bus: { emit() {} } }
      })
      mod.openDb()
      return { db: mod, sql }
    }

    // Boot 1: migration 8 succeeds cleanly after prior rollback, defers FTS backfill
    const boot1 = await openFile()
    try {
      assert.ok(boot1.sql.pragma('user_version', { simple: true }) >= 8)
      assert.equal(boot1.db.isRunsFtsReady(), false)
      // LIKE fallback finds pre-existing rows immediately
      assert.deepEqual(boot1.db.listRuns({ q: 'token_45' }).map((r) => r.id), ['pre-45'])
      assert.deepEqual(boot1.db.listConversations(10, 'token_45').map((c) => c.key), ['ui:c-20'])

      // Run 2 chunks of 10 rows (cursor advances to 20), then abort to simulate crash mid-backfill
      const abort = new AbortController()
      let chunks = 0
      const indexed = await boot1.db.backfillRunsFtsChunked({
        batchSize: 10,
        signal: abort.signal,
        onChunk: () => { if (++chunks >= 2) abort.abort() }
      })
      assert.equal(indexed, 20)
      assert.equal(boot1.db.isRunsFtsReady(), false)

      // Live mutations while paused mid-backfill (cursor = 20):
      // 1. Update already-indexed row (rowid <= 20)
      boot1.db.updateRun('pre-5', { title: 'UpdatedIndexedRow_5', status: 'failed' })
      // 2. Update NOT-yet-indexed row (rowid > 20)
      boot1.db.updateRun('pre-40', { title: 'UpdatedPendingRow_40', status: 'failed' })
      // 3. Delete already-indexed row (rowid <= 20)
      boot1.sql.prepare('DELETE FROM runs WHERE id = ?').run('pre-6')
      // 4. Delete NOT-yet-indexed row (rowid > 20)
      boot1.sql.prepare('DELETE FROM runs WHERE id = ?').run('pre-41')
      // 5. Insert brand-new row (rowid > 50)
      boot1.db.insertRun(run('live-51', 'ui:live', 'brand_new_live_run', 5000))

      // LIKE fallback sees all live mutations immediately
      assert.deepEqual(boot1.db.listRuns({ q: 'UpdatedIndexedRow_5' }).map((r) => r.id), ['pre-5'])
      assert.deepEqual(boot1.db.listRuns({ q: 'UpdatedPendingRow_40' }).map((r) => r.id), ['pre-40'])
      assert.deepEqual(boot1.db.listRuns({ q: 'token_06' }), [])
      assert.deepEqual(boot1.db.listRuns({ q: 'token_41' }), [])
      assert.deepEqual(boot1.db.listRuns({ q: 'brand_new_live_run' }).map((r) => r.id), ['live-51'])
    } finally { boot1.sql.close() }

    // Boot 2: restart after mid-backfill abort; resume to completion
    const boot2 = await openFile()
    try {
      assert.equal(boot2.db.isRunsFtsReady(), false)
      const remaining = await boot2.db.backfillRunsFtsChunked({ batchSize: 10 })
      assert.ok(remaining > 0)
      assert.equal(boot2.db.isRunsFtsReady(), true)
      // FTS5 built-in integrity-check proves zero duplicate/missing/corrupt entries
      boot2.sql.exec("INSERT INTO runs_fts(runs_fts) VALUES('integrity-check')")

      // Verify FTS5-backed queries return exact post-mutation results
      assert.deepEqual(boot2.db.listRuns({ q: 'UpdatedIndexedRow_5' }).map((r) => r.id), ['pre-5'])
      assert.deepEqual(boot2.db.listRuns({ q: 'title_05' }), []) // old title removed from FTS
      assert.deepEqual(boot2.db.listRuns({ q: 'UpdatedPendingRow_40' }).map((r) => r.id), ['pre-40'])
      assert.deepEqual(boot2.db.listRuns({ q: 'title_40' }), [])
      assert.deepEqual(boot2.db.listRuns({ q: 'token_06' }), [])
      assert.deepEqual(boot2.db.listRuns({ q: 'token_41' }), [])
      assert.deepEqual(boot2.db.listRuns({ q: 'brand_new_live_run' }).map((r) => r.id), ['live-51'])
      assert.deepEqual(boot2.db.listConversations(10, 'brand_new_live_run').map((c) => c.key), ['ui:live'])

      // Steady-state repeat is a no-op
      assert.equal(await boot2.db.backfillRunsFtsChunked({ batchSize: 10 }), 0)
    } finally { boot2.sql.close() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('failed final backfill commit keeps runsFtsReady false so LIKE fallback and retry still work', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const sql = new DatabaseSync(':memory:')
  try {
    class Adapter { constructor() { return sql } }
    let failCommitOnce = false
    sql.pragma = (pragma, options) => options?.simple
      ? Object.values(sql.prepare(`PRAGMA ${pragma}`).get())[0]
      : sql.exec(`PRAGMA ${pragma}`)
    sql.transaction = (fn) => () => {
      sql.exec('BEGIN')
      try {
        const res = fn()
        if (failCommitOnce) {
          failCommitOnce = false
          throw new Error('simulated COMMIT failure')
        }
        sql.exec('COMMIT')
        return res
      } catch (err) {
        sql.exec('ROLLBACK')
        throw err
      }
    }
    const load = () => loadModule('src/main/db.ts', {
      'better-sqlite3': { default: Adapter },
      './paths': { paths: { db: ':memory:' } },
      './bus': { bus: { emit() {} } }
    })
    const db1 = await load()
    db1.openDb()
    // Seed a run, then reset FTS + cursor to simulate a pending final backfill batch
    db1.insertRun(run('r-commit', 'ui:c', 'commit_failure_needle', 100))
    sql.exec("INSERT INTO runs_fts(runs_fts) VALUES('delete-all')")
    sql.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('runs_fts:cursor', '0')").run()
    const db = await load()
    db.openDb()
    assert.equal(db.isRunsFtsReady(), false)

    // First attempt fails at COMMIT: runsFtsReady must remain false and LIKE must still find the row
    failCommitOnce = true
    await assert.rejects(() => db.backfillRunsFtsChunked({ batchSize: 10 }), /simulated COMMIT failure/)
    assert.equal(db.isRunsFtsReady(), false)
    assert.deepEqual(db.listRuns({ q: 'commit_failure_needle' }).map((r) => r.id), ['r-commit'])

    // Retry succeeds and marks FTS ready
    assert.equal(await db.backfillRunsFtsChunked({ batchSize: 10 }), 1)
    assert.equal(db.isRunsFtsReady(), true)
    sql.exec("INSERT INTO runs_fts(runs_fts) VALUES('integrity-check')")
    assert.deepEqual(db.listRuns({ q: 'commit_failure_needle' }).map((r) => r.id), ['r-commit'])
  } finally { sql.close() }
})
