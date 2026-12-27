// Cost of keeping conversation_summaries current while a turn runs, against conversation length.
//   node tests/conversation-summary.bench.mjs [--json] [--scales 100,1000] [--samples N] [--convs N] [--contend]
// It loads src/main/db.ts from the working directory, so run it from another checkout to compare the two.
// Old device: nice -n 19 taskset -c 0 node tests/conversation-summary.bench.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import Database from 'better-sqlite3'
import { loadModule } from './load-module.mjs'

const flag = (name) => process.argv.includes(`--${name}`)
const value = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]
}
const scales = value('scales', '100,1000,10000,50000,100000').split(',').map(Number)
const samples = Number(value('samples', 200))
const otherConversations = Number(value('convs', 1000))

const load = (path) => loadModule('src/main/db.ts', {
  'better-sqlite3': { default: Database },
  './paths': { paths: { db: path, home: tmpdir() } },
  './bus': { bus: { emit() {} } }
})

const run = (id, conversationKey, createdAt, status = 'succeeded') => ({
  id, title: `Turn ${id}`, provider: 'claude', model: null, status, trigger: 'ui', triggerRef: null, conversationKey,
  cwd: '/tmp', prompt: `Prompt for ${id}`, sessionId: null, parentRunId: null, result: null, error: null, usage: null,
  createdAt, startedAt: null, finishedAt: null
})

const stats = (times) => {
  times.sort((a, b) => a - b)
  const at = (q) => +times[Math.min(times.length - 1, Math.floor(times.length * q))].toFixed(4)
  return { p50: at(0.5), p95: at(0.95) }
}

/** Another process writing to an unrelated table, as the durable-job and event writers do. */
const contend = async (path) => {
  const child = spawn(process.execPath, ['-e', `
    const db = new (require('better-sqlite3'))(${JSON.stringify(path)}, { timeout: 5000 })
    const write = db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('bench', ?)")
    console.log('ready'); setInterval(() => write.run(String(Date.now())), 1)`], { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'inherit'] })
  await once(child.stdout, 'data')
  return child
}

const results = []
for (const turns of scales) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-conversation-summary-'))
  const path = join(dir, 'jarvis.db')
  let child
  try {
    const db = await load(path)
    db.openDb()
    const sql = db.getDb()
    sql.transaction(() => {
      for (let i = 0; i < turns; i++) db.insertRun(run(`long-${i}`, 'ui:long', 1_000_000 + i))
      for (let i = 0; i < otherConversations; i++) db.insertRun(run(`other-${i}`, `ui:other-${i}`, 1_000_000 + i))
    })()
    if (flag('contend')) child = await contend(path)

    const status = [], turn = []
    for (let i = 0; i < samples; i++) {
      const id = `new-${i}`
      const start = performance.now()
      db.insertRun(run(id, 'ui:long', 2_000_000 + i, 'queued'))
      const update = performance.now()
      db.updateRun(id, { status: 'running', startedAt: 1 })
      status.push(performance.now() - update)
      db.updateRun(id, { status: 'succeeded', result: 'ok', finishedAt: 2 })
      turn.push(performance.now() - start)
    }
    const summary = sql.prepare("SELECT turns, last_status FROM conversation_summaries WHERE key = 'ui:long'").get()
    assert.deepEqual(summary, { turns: turns + samples, last_status: 'succeeded' })
    child?.kill('SIGKILL')

    // Restart after a crash or lost connection left every sampled run in flight: opening fails them all at once.
    sql.exec("UPDATE runs SET status = 'running' WHERE id LIKE 'new-%'")
    sql.close()
    const reopened = await load(path)
    const restart = performance.now()
    reopened.openDb()
    const recovery = +(performance.now() - restart).toFixed(1)
    assert.equal(reopened.takeInterruptedRuns().length, samples)
    reopened.getDb().close()
    results.push({ turns, status: stats(status), turn: stats(turn), recovery })
  } finally {
    child?.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  }
}

if (flag('json')) console.log(JSON.stringify(results, null, 2))
else console.table(results.map(({ turns, status, turn, recovery }) => ({
  'turns in conversation': turns, 'status update p50 ms': status.p50, 'p95 ms': status.p95, 'whole turn p50 ms': turn.p50, 'whole turn p95 ms': turn.p95, 'restart ms': recovery
})))
