import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadModule } from './load-module.mjs'

// The migration 8 trigger, which recounted the whole conversation on every update: the reference for parity.
const LEGACY_TRIGGER = `
  DROP TRIGGER runs_au_conv_ends;
  DROP TRIGGER runs_au_conv;
  CREATE TRIGGER runs_au_conv AFTER UPDATE OF title, provider, status, trigger, created_at, conversation_key ON runs
  WHEN OLD.title IS NOT NEW.title OR OLD.provider IS NOT NEW.provider OR OLD.status IS NOT NEW.status
    OR OLD.trigger IS NOT NEW.trigger OR OLD.created_at IS NOT NEW.created_at OR OLD.conversation_key IS NOT NEW.conversation_key
  BEGIN
    DELETE FROM conversation_summaries WHERE key = OLD.conversation_key AND OLD.conversation_key IS NOT NULL;
    INSERT INTO conversation_summaries (key, started_at, updated_at, turns, title, provider, last_status, source)
    SELECT OLD.conversation_key, MIN(created_at), MAX(created_at), COUNT(*),
      (SELECT title FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at ASC LIMIT 1),
      (SELECT provider FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at DESC LIMIT 1),
      (SELECT status FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at DESC LIMIT 1),
      (SELECT trigger FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at ASC LIMIT 1)
    FROM runs WHERE OLD.conversation_key IS NOT NULL AND conversation_key = OLD.conversation_key
    HAVING COUNT(*) > 0;
    DELETE FROM conversation_summaries WHERE key = NEW.conversation_key AND NEW.conversation_key IS NOT NULL AND NEW.conversation_key IS NOT OLD.conversation_key;
    INSERT INTO conversation_summaries (key, started_at, updated_at, turns, title, provider, last_status, source)
    SELECT NEW.conversation_key, MIN(created_at), MAX(created_at), COUNT(*),
      (SELECT title FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at ASC LIMIT 1),
      (SELECT provider FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at DESC LIMIT 1),
      (SELECT status FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at DESC LIMIT 1),
      (SELECT trigger FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at ASC LIMIT 1)
    FROM runs WHERE NEW.conversation_key IS NOT NULL AND NEW.conversation_key IS NOT OLD.conversation_key AND conversation_key = NEW.conversation_key
    HAVING COUNT(*) > 0;
  END;`

async function open(path = ':memory:', sql = new DatabaseSync(path)) {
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
    './paths': { paths: { db: path, home: tmpdir() } },
    './bus': { bus: { emit() {} } }
  })
  db.openDb()
  return { db, sql }
}

const summaries = (sql) => sql.prepare('SELECT * FROM conversation_summaries ORDER BY key').all().map((row) => ({ ...row }))
const recomputed = (sql) => sql.prepare(`SELECT r.conversation_key key, MIN(r.created_at) started_at, MAX(r.created_at) updated_at, COUNT(*) turns,
    (SELECT title FROM runs f WHERE f.conversation_key = r.conversation_key ORDER BY created_at ASC LIMIT 1) title,
    (SELECT provider FROM runs l WHERE l.conversation_key = r.conversation_key ORDER BY created_at DESC LIMIT 1) provider,
    (SELECT status FROM runs l WHERE l.conversation_key = r.conversation_key ORDER BY created_at DESC LIMIT 1) last_status,
    (SELECT trigger FROM runs f WHERE f.conversation_key = r.conversation_key ORDER BY created_at ASC LIMIT 1) source
  FROM runs r WHERE r.conversation_key IS NOT NULL GROUP BY r.conversation_key ORDER BY r.conversation_key`).all().map((row) => ({ ...row }))

const INSERT = `INSERT INTO runs (id, title, provider, status, trigger, conversation_key, cwd, prompt, created_at)
  VALUES (?, ?, ?, ?, ?, ?, '/tmp', 'p', ?)`

function random(seed) {
  return (n) => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % n
  }
}

/** Random statements that cover every column the summary reads. `time` picks created_at values. */
function* statements(seed, count, time) {
  const next = random(seed)
  const pick = (list) => list[next(list.length)]
  const key = () => pick(['ui:a', 'ui:b', 'ui:c', null])
  const values = {
    title: () => `t${next(6)}`, provider: () => pick(['claude', 'codex']), trigger: () => pick(['ui', 'slack', 'imessage']),
    status: () => pick(['queued', 'running', 'succeeded', 'failed']), created_at: time, conversation_key: key
  }
  let rows = 0
  const id = () => `r${next(Math.max(rows, 1))}`
  for (let i = 0; i < count; i++) {
    const kind = next(20)
    if (kind < 6) yield [INSERT, `r${rows++}`, values.title(), values.provider(), values.status(), values.trigger(), key(), time()]
    else if (kind < 14) {
      const column = pick(['title', 'provider', 'status', 'trigger'])
      yield [`UPDATE runs SET ${column} = ? WHERE id = ?`, values[column](), id()]
    } else if (kind < 15) yield ['UPDATE runs SET status = ?, title = ?, created_at = ? WHERE id = ?', values.status(), values.title(), time(), id()]
    else if (kind < 16) yield ['UPDATE runs SET conversation_key = ?, provider = ? WHERE id = ?', key(), values.provider(), id()]
    else if (kind < 17) yield ["UPDATE runs SET status = 'failed' WHERE status IN ('queued', 'running')"]
    else if (kind < 18) yield ['UPDATE runs SET status = status, title = title, created_at = created_at WHERE id = ?', id()]
    else yield ['DELETE FROM runs WHERE id = ?', id()]
  }
}

test('random run changes leave the same summaries as the full-recount trigger, including tied timestamps', async () => {
  for (let seed = 1; seed <= 12; seed++) {
    const { sql } = await open()
    const { sql: legacy } = await open()
    legacy.exec(LEGACY_TRIGGER)
    try {
      // Eight distinct times across hundreds of rows, so most first and last turns are ties.
      const next = random(seed * 1000)
      let step = 0
      for (const [query, ...args] of statements(seed, 400, () => 100 + next(8))) {
        const rollback = step++ % 11 === 0
        for (const target of [sql, legacy]) {
          if (rollback) target.exec('BEGIN')
          target.prepare(query).run(...args)
        }
        assert.deepEqual(summaries(sql), summaries(legacy), `seed ${seed} step ${step}: ${query} ${JSON.stringify(args)}`)
        if (rollback) for (const target of [sql, legacy]) target.exec('ROLLBACK')
        assert.deepEqual(summaries(sql), summaries(legacy))
      }
    } finally { sql.close(); legacy.close() }
  }
})

test('random run changes always match a recompute from scratch', async () => {
  for (let seed = 101; seed <= 112; seed++) {
    const { sql } = await open()
    try {
      // Unique but out of order. Inserts break ties differently from a recompute, before and after this trigger change.
      let n = 0
      for (const [query, ...args] of statements(seed, 400, () => (++n * 7919) % 100_003)) {
        sql.prepare(query).run(...args)
        assert.deepEqual(summaries(sql), recomputed(sql), `seed ${seed}: ${query} ${JSON.stringify(args)}`)
      }
    } finally { sql.close() }
  }
})

test('a status update leaves the counted columns alone, and rebuilds a missing summary', async () => {
  const { db, sql } = await open()
  try {
    for (let i = 0; i < 5; i++) sql.prepare(INSERT).run(`r${i}`, `t${i}`, 'claude', 'running', 'ui', 'ui:a', i)
    // A deliberately wrong count shows whether the conversation was recounted.
    sql.exec('UPDATE conversation_summaries SET turns = 99')
    db.updateRun('r4', { status: 'succeeded' })
    assert.deepEqual(summaries(sql).map((s) => [s.turns, s.last_status]), [[99, 'succeeded']])

    sql.exec('DELETE FROM conversation_summaries')
    db.updateRun('r0', { title: 'renamed' })
    assert.deepEqual(summaries(sql), recomputed(sql))
    assert.equal(summaries(sql)[0].turns, 5)
  } finally { sql.close() }
})

test('an existing database gets the new triggers, and a failed upgrade keeps the old one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-summary-upgrade-'))
  const path = join(dir, 'jarvis.db')
  const triggers = (sql) => sql.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'runs_au_conv%' ORDER BY name").all().map((row) => ({ ...row }))
  try {
    let { sql } = await open(path)
    const current = triggers(sql)
    assert.deepEqual(current.map((t) => t.name), ['runs_au_conv', 'runs_au_conv_ends'])
    sql.exec(LEGACY_TRIGGER)
    const legacy = triggers(sql)
    for (let i = 0; i < 5; i++) sql.prepare(INSERT).run(`r${i}`, `t${i}`, 'claude', 'succeeded', 'ui', 'ui:a', i)
    const before = summaries(sql)
    sql.exec('PRAGMA user_version = 8')
    sql.close()

    // Stop after the old trigger is dropped and the first new one is created.
    const failing = new DatabaseSync(path)
    const exec = failing.exec.bind(failing)
    failing.exec = (query) => {
      const cut = query.indexOf('CREATE TRIGGER runs_au_conv AFTER')
      if (cut < 0) return exec(query)
      exec(query.slice(0, cut))
      assert.deepEqual(triggers(failing).map((t) => t.name), ['runs_au_conv_ends'])
      throw new Error('disk full')
    }
    await assert.rejects(open(path, failing), /disk full/)
    const reader = new DatabaseSync(path)
    assert.deepEqual(triggers(reader), legacy)
    assert.equal(reader.prepare('PRAGMA user_version').get().user_version, 8)
    reader.close()

    ;({ sql } = await open(path))
    assert.deepEqual(triggers(sql), current)
    assert.deepEqual(summaries(sql), before)
    sql.prepare("UPDATE runs SET status = 'failed' WHERE id = 'r4'").run()
    assert.deepEqual(summaries(sql), recomputed(sql))
    sql.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a process killed mid-turn leaves summaries that match its runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-summary-crash-'))
  const path = join(dir, 'jarvis.db')
  try {
    ;(await open(path)).sql.close()
    const child = spawn(process.execPath, ['--no-warnings', '-e', `
      const sql = new (require('node:sqlite').DatabaseSync)(${JSON.stringify(path)})
      const insert = sql.prepare(${JSON.stringify(INSERT)}), update = sql.prepare('UPDATE runs SET status = ? WHERE id = ?')
      for (let i = 0; ; i++) {
        insert.run('r' + i, 't' + i, 'claude', 'queued', 'ui', 'ui:' + (i % 3), i)
        update.run('running', 'r' + i)
        update.run('succeeded', 'r' + i)
        if (i === 100) console.log('writing')
      }`], { stdio: ['ignore', 'pipe', 'inherit'] })
    await once(child.stdout, 'data')
    child.kill('SIGKILL')
    await once(child, 'exit')

    // Opening also fails the run the crash interrupted, through the same trigger.
    const { sql } = await open(path)
    try {
      assert.equal(sql.pragma('integrity_check', { simple: true }), 'ok')
      assert.equal(sql.prepare("SELECT COUNT(*) n FROM runs WHERE status IN ('queued', 'running')").get().n, 0)
      assert.ok(summaries(sql).length === 3)
      assert.deepEqual(summaries(sql), recomputed(sql))
    } finally { sql.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
