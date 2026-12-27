import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { loadModule } from './load-module.mjs'

async function openDbHarness(dbPath = ':memory:') {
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
  return { sql, dbMod }
}

test('audit_kind_id index is created by migration, idempotent across restarts, and used by listAudit(kind)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-audit-idx-'))
  const dbPath = join(dir, 'jarvis.db')
  try {
    const h1 = await openDbHarness(dbPath)
    const names = h1.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name)
    assert.ok(names.includes('audit_kind_id'))

    const plan = h1.sql.prepare('EXPLAIN QUERY PLAN SELECT * FROM audit WHERE kind = ? ORDER BY id DESC LIMIT ?')
      .all('security', 100).map((r) => r.detail).join('\n')
    assert.match(plan, /SEARCH audit USING INDEX audit_kind_id/)

    h1.dbMod.audit('system', 'run', 'r1')
    h1.dbMod.audit('user', 'security', 's1', { a: 1 }, { b: 2 })
    h1.dbMod.audit('system', 'run', 'r2')
    h1.dbMod.audit('agent', 'security', 's2')

    const sec = h1.dbMod.listAudit('security', 10)
    assert.deepEqual(sec.map((r) => r.summary), ['s2', 's1'])
    assert.deepEqual(sec[1].before, { a: 1 })
    assert.deepEqual(sec[1].after, { b: 2 })

    const all = h1.dbMod.listAudit(undefined, 10)
    assert.deepEqual(all.map((r) => r.summary), ['s2', 'r2', 's1', 'r1'])

    // Simulate re-running the migration on a DB that already has the index.
    const version = h1.sql.pragma('user_version', { simple: true })
    h1.sql.pragma(`user_version = ${version - 1}`)
    h1.sql.close()

    const h2 = await openDbHarness(dbPath)
    assert.equal(h2.sql.pragma('user_version', { simple: true }), version)
    assert.deepEqual(h2.dbMod.listAudit('security', 10).map((r) => r.summary), ['s2', 's1'])

    // Concurrent WAL writer adds rows; primary connection sees them immediately via the index.
    const writer = new DatabaseSync(dbPath)
    writer.exec('PRAGMA busy_timeout = 5000')
    try {
      writer.prepare('INSERT INTO audit (ts, actor, kind, summary, before, after) VALUES (?,?,?,?,?,?)')
        .run(Date.now(), 'system', 'security', 's3-wal', null, null)
      assert.deepEqual(h2.dbMod.listAudit('security', 10).map((r) => r.summary), ['s3-wal', 's2', 's1'])
    } finally {
      writer.close()
      h2.sql.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('authStatus falls back and clears which cache on ENOENT from a stale cached binary path', async () => {
  let cleared = 0
  let claudePath = '/stale/claude'
  const spawned = []
  const execFile = () => { throw new Error('use promisify.custom') }
  execFile[promisify.custom] = async (bin, args) => {
    spawned.push([bin, args[0]])
    if (bin === '/stale/claude') throw Object.assign(new Error('spawn /stale/claude ENOENT'), { code: 'ENOENT' })
    if (args[0] === 'login') return { stdout: 'Logged in using ChatGPT', stderr: '' }
    return { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }), stderr: '' }
  }
  const m = await loadModule('src/main/auth.ts', {
    'node:child_process': { execFile },
    './config': { cfg: () => ({ providers: { claude: {}, codex: {} } }) },
    './env': { agentEnv: () => ({ CODEX_HOME: '/nonexistent/jarvis-auth-test' }) },
    './db': { kvGet: () => null, kvSet() {} },
    './paths': {
      expandHome: (p) => p,
      which: (bin) => (bin === 'claude' ? claudePath : '/good/codex'),
      clearWhichCache: () => { cleared++; claudePath = '/fresh/claude' }
    }
  })
  const status = await m.authStatus(true)
  assert.equal(cleared, 1)
  assert.equal(status.claude.ok, true)
  assert.deepEqual(spawned.filter(([, a]) => a === 'auth'), [['/stale/claude', 'auth'], ['/fresh/claude', 'auth']])
})

test('installMissingClis invalidates the which cache after npm install', async () => {
  let cleared = 0
  let installed = false
  const execFile = () => { throw new Error('use promisify.custom') }
  execFile[promisify.custom] = async (bin, args) => {
    if (bin === '/usr/bin/npm' && args[0] === 'install') { installed = true; return { stdout: '', stderr: '' } }
    if (args[0] === '--version' && bin === '/jarvis/cli/bin/claude') return { stdout: '1.0.0\n', stderr: '' }
    if (args[0] === '--version' && bin === '/jarvis/cli/bin/codex') return { stdout: '1.0.0\n', stderr: '' }
    throw new Error('not installed')
  }
  const m = await loadModule('src/main/cli-install.ts', {
    'node:child_process': { execFile },
    'node:fs': { mkdirSync() {}, readFileSync() { throw new Error('ENOENT') } },
    './auth': {
      claudeBinary: () => (installed ? '/jarvis/cli/bin/claude' : null),
      codexBinary: () => '/jarvis/cli/bin/codex'
    },
    './env': { agentEnv: () => ({}) },
    './paths': {
      HOME: '/jarvis',
      which: () => '/usr/bin/npm',
      clearWhichCache: () => { cleared++ }
    }
  })
  const res = await m.installMissingClis()
  assert.deepEqual(res, ['claude'])
  assert.ok(cleared >= 1, 'clearWhichCache was called after npm install')
})
