// Sequential writeContextRecord() benchmark (reconcile / import / bulk update workload).
// node tests/context-write.bench.mjs [--huge] [--fsync-ms=5] [--fs-latency=1] [--writes=50]
import assert from 'node:assert/strict'
import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import Database from 'better-sqlite3'
import { loadModule } from './load-module.mjs'

const flags = Object.fromEntries(
  process.argv.slice(2).filter(a => a.startsWith('--')).map(a => {
    const [k, v] = a.slice(2).split('=')
    return [k, v ?? 'true']
  })
)
const includeHuge = 'huge' in flags
const fsyncMs = Number(flags['fsync-ms'] ?? 0)
const fsLatencyMs = Number(flags['fs-latency'] ?? 0)
const defaultWrites = Number(flags.writes ?? 50)

const FOLDERS = [
  'entities/people',
  'entities/orgs',
  'knowledge/facts',
  'knowledge/decisions',
  'knowledge/preferences',
  'knowledge/topics',
  'workstreams/active',
  'workstreams/completed',
  'comms/phone',
  'timeline/daily'
]

function makeFile(i, rev = 0) {
  return `---\nid: rec-${i}\ntype: fact\naliases:\n  - alias-${i}\n  - topic-${i % 50}\ncreated: 2026-01-01\nupdated: 2026-12-24\nstatus: current\nsources:\n  - event:${i}\n---\n\n2026-12-24 | Record ${i} rev ${rev} about alpha-${i % 200} and [[rec-${(i + 1) % 100}]]. | source: event:${i} | confidence: high\n`
}

async function runScenario({ total, writes, mode = 'update', rounds = 3 }) {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-write-bench-'))
  const memories = join(home, 'memories')
  const root = join(memories, 'Context')
  for (const f of FOLDERS) mkdirSync(join(root, f), { recursive: true })
  for (let i = 0; i < total; i++) {
    const folder = mode === 'move' && i < writes ? 'workstreams/active' : FOLDERS[i % FOLDERS.length]
    const type = mode === 'move' && i < writes ? 'workstream' : 'fact'
    const text = makeFile(i, 0).replace('type: fact', `type: ${type}`)
    writeFileSync(join(root, folder, `rec-${i}.md`), text)
  }

  const db = new Database(join(home, 'jarvis.db'))
  db.pragma('busy_timeout = 5000')
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.exec('CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT)')
  const kvGetStmt = db.prepare('SELECT value FROM kv WHERE key = ?')
  const kvSetStmt = db.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)')
  const kvGet = key => {
    const row = kvGetStmt.get(key)
    return row ? JSON.parse(row.value) ?? undefined : undefined
  }
  const kvSet = (key, value) => { kvSetStmt.run(key, JSON.stringify(value ?? null)) }

  const pause = new Int32Array(new SharedArrayBuffer(4))
  let statCount = 0
  let readdirCount = 0
  let fsyncCount = 0
  let counting = false

  const wrappedFs = {
    ...fs,
    statSync(path, ...rest) {
      if (counting && String(path).startsWith(root)) {
        statCount++
        if (fsLatencyMs) Atomics.wait(pause, 0, 0, fsLatencyMs)
      }
      return fs.statSync(path, ...rest)
    },
    readdirSync(path, ...rest) {
      if (counting && String(path).startsWith(root)) {
        readdirCount++
        if (fsLatencyMs) Atomics.wait(pause, 0, 0, fsLatencyMs)
      }
      return fs.readdirSync(path, ...rest)
    },
    fsyncSync(fd) {
      if (counting) {
        fsyncCount++
        if (fsyncMs) Atomics.wait(pause, 0, 0, fsyncMs)
      }
      return fs.fsyncSync(fd)
    }
  }

  const config = {
    memory: {
      memoriesDir: memories,
      contextRoots: [],
      soulFile: join(home, 'SOUL.md'),
      limits: {},
      inject: [],
      durableMaxChars: 3600
    }
  }
  const baseMocks = {
    'node:fs': wrappedFs,
    './rsi-metrics': { recordRsiMetric() {} },
    './skills': { skillsIndex() {} },
    './config': { cfg: () => config },
    './paths': { paths: { home }, expandHome: x => x },
    './db': { getDb: () => db, kvGet, kvSet, listRuns: () => [] }
  }

  try {
    const context = await loadModule('src/main/context.ts', baseMocks)
    const store = await loadModule('src/main/context-store.ts', { ...baseMocks, './context': context })

    // Prime initial cache + SQLite FTS/stamps index (steady-state daemon)
    const initial = context.records()
    assert.equal(initial.length, total)

    const samples = []
    let lastStats = 0
    let lastReaddirs = 0
    let lastFsyncs = 0

    for (let r = 1; r <= rounds; r++) {
      statCount = 0
      readdirCount = 0
      fsyncCount = 0
      counting = true
      const start = performance.now()
      for (let w = 0; w < writes; w++) {
        if (mode === 'move') {
          const status = r % 2 === 1 ? 'historical' : 'current'
          store.writeContextRecord({
            id: `rec-${w}`,
            type: 'workstream',
            aliases: [`alias-${w}`, `moved-${r}`],
            body: `2026-12-25 | Workstream ${w} round ${r} status ${status}. | source: event:${r * 1000 + w} | confidence: high`,
            sources: [`event:${r * 1000 + w}`],
            status
          })
        } else {
          const idx = w % total
          store.writeContextRecord({
            id: `rec-${idx}`,
            type: 'fact',
            aliases: [`alias-${idx}`, `rev-${r}`],
            body: `2026-12-25 | Updated record ${idx} round ${r} token uniq_${r}_${w}. | source: event:${r * 1000 + w} | confidence: high`,
            sources: [`event:${r * 1000 + w}`]
          })
        }
      }
      const elapsed = performance.now() - start
      counting = false
      samples.push(elapsed)
      lastStats = statCount
      lastReaddirs = readdirCount
      lastFsyncs = fsyncCount
    }

    // Verify correctness: search finds latest token, FTS count matches records()
    const recs = context.records()
    assert.equal(recs.length, total, 'record count unchanged')
    const ftsCount = Number(db.prepare('SELECT count(*) AS n FROM context_fts').get().n)
    assert.equal(ftsCount, total, 'FTS row count matches')
    if (mode === 'update') {
      const hits = context.contextSearch(`uniq_${rounds}_${writes - 1}`, 5)
      assert.ok(hits.some(h => h.id === `rec-${(writes - 1) % total}`), 'latest write searchable')
    }

    samples.sort((a, b) => a - b)
    const medianMs = samples[Math.floor(samples.length / 2)]
    return {
      total,
      writes,
      mode,
      fsyncMs,
      fsLatencyMs,
      medianMs: Number(medianMs.toFixed(2)),
      minMs: Number(samples[0].toFixed(2)),
      maxMs: Number(samples[samples.length - 1].toFixed(2)),
      statSync: lastStats,
      readdirSync: lastReaddirs,
      fsyncSync: lastFsyncs
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

const scenarios = [
  { total: 100, writes: defaultWrites, mode: 'update', rounds: 3 },
  { total: 500, writes: defaultWrites, mode: 'update', rounds: 3 },
  { total: 2_000, writes: defaultWrites, mode: 'update', rounds: 3 },
  { total: 2_000, writes: defaultWrites, mode: 'move', rounds: 3 },
  ...(includeHuge ? [
    { total: 5_000, writes: defaultWrites, mode: 'update', rounds: 3 },
    { total: 10_000, writes: defaultWrites, mode: 'update', rounds: 3 }
  ] : [])
]

for (const s of scenarios) {
  const res = await runScenario(s)
  console.log(JSON.stringify(res))
}
