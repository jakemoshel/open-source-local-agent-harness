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
const outOfOrder = hasFlag('out-of-order')
const scalesArg = flagValue('scales', '1000,10000,50000,100000')
const scales = scalesArg.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0)
const reps = Math.max(3, Number(flagValue('reps', 9)))

async function openHarnessDb(dbPath) {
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

function seedRuns(sql, totalRuns) {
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
  const triggers = ['ui', 'slack', 'imessage']
  const statuses = ['succeeded', 'succeeded', 'succeeded', 'failed', 'cancelled']
  const insert = sql.prepare(
    `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )
  const convCount = Math.floor(totalRuns / 2)
  const baseTs = 1_700_000_000_000
  let seq = 0
  sql.exec('BEGIN')
  try {
    for (let c = 0; c < convCount; c++) {
      const ck = `${triggers[c % 3]}:conv-${c}`
      const topic = topics[c % topics.length]
      for (let t = 0; t < 2; t++) {
        seq++
        // When --out-of-order is set, periodically insert backdated/imported rows with much earlier timestamps.
        const ts = outOfOrder && seq % 7 === 0
          ? baseTs - seq * 1000
          : baseTs + seq * 1000
        const isRare = c === Math.floor(convCount * 0.25) && t === 0
        const isOldCluster = c < Math.max(1, Math.floor(convCount * 0.02)) && t === 0
        const title = isRare
          ? 'Fix needle_rare_token regression in gateway'
          : isOldCluster
            ? `old_cluster_marker ${topic} #${c} turn ${t + 1}`
            : `${topic} #${c} turn ${t + 1}`
        const prompt = isRare
          ? 'Please investigate needle_rare_token crash when resuming thread after idle rotation.'
          : `Turn ${t + 1} for conversation ${c}: ${topic} with detailed context and follow-up instructions for the team.`
        insert.run(
          `run-${seq}`,
          title,
          providers[(c + t) % providers.length],
          null,
          statuses[(c + t) % statuses.length],
          triggers[c % 3],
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
  return { totalRuns: seq, convCount }
}

function measure(fn, iterations = reps) {
  fn()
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

const queries = [
  ['common_100', 'conversation'],
  ['common_10', 'quarterly'],
  ['old_cluster_2', 'old_cluster_marker'],
  ['rare_1', 'needle_rare_token'],
  ['zero_hit', 'zzz_no_such_term']
]

const results = []
for (const totalRuns of scales) {
  const dir = onDisk ? mkdtempSync(join(tmpdir(), 'jarvis-fts-bench-')) : null
  const dbPath = dir ? join(dir, 'jarvis.db') : ':memory:'
  const { db, sql } = await openHarnessDb(dbPath)
  try {
    const tSeed0 = performance.now()
    const { convCount } = seedRuns(sql, totalRuns)
    const seedMs = +(performance.now() - tSeed0).toFixed(1)

    // Sanity-check expected hit counts
    assert.equal(db.listRuns({ limit: 30, q: 'needle_rare_token' }).length, 1)
    assert.equal(db.listRuns({ limit: 30, q: 'zzz_no_such_term' }).length, 0)
    assert.equal(db.listConversations(100, 'needle_rare_token').length, 1)
    assert.equal(db.listConversations(100, 'zzz_no_such_term').length, 0)

    const row = { runs: totalRuns, convs: convCount, seedMs, listRuns: {}, listConversations: {} }
    for (const [label, q] of queries) {
      row.listRuns[label] = measure(() => db.listRuns({ limit: 30, q }))
      row.listConversations[label] = measure(() => db.listConversations(100, q))
    }
    results.push(row)
  } finally {
    sql.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}

console.log(JSON.stringify({ onDisk, outOfOrder, reps, results }, null, 2))
