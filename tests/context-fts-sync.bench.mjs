import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { loadModule } from './load-module.mjs'

const args = new Set(process.argv.slice(2))
const includeHuge = args.has('--huge')

function makeRecord(i, version) {
  return `---\nid: rec-${i}\ntype: fact\naliases:\n  - alias-${i}\n  - topic-${i % 50}\nstatus: current\nupdated: 2026-12-24\nsources:\n  - event:${i}\n---\n\n2026-12-24 | Record ${i} revision ${version} discusses project alpha-${i % 200} and owner person-${i % 100}. | source: event:${i} | confidence: high\n`
}

async function runScenario({ total, updates, mode = 'disk', rounds = 3 }) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-fts-bench-'))
  const root = join(dir, 'Context')
  const factsDir = join(root, 'knowledge', 'facts')
  mkdirSync(factsDir, { recursive: true })

  const paths = []
  for (let i = 0; i < total; i++) {
    const p = join(factsDir, `rec-${i}.md`)
    writeFileSync(p, makeRecord(i, 0))
    paths.push(p)
  }

  const dbPath = mode === 'memory' ? ':memory:' : join(dir, 'jarvis.db')
  const db = new DatabaseSync(dbPath)
  if (mode === 'disk') {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -8000;')
  }

  let txStart = 0
  let lastTxMs = 0
  const timedDb = {
    exec(sql) {
      if (sql === 'BEGIN') txStart = performance.now()
      const res = db.exec(sql)
      if (sql === 'COMMIT') lastTxMs = performance.now() - txStart
      return res
    },
    prepare: sql => db.prepare(sql)
  }

  const config = {
    memory: {
      memoriesDir: dir,
      contextRoots: [root],
      soulFile: join(dir, 'SOUL.md'),
      limits: {},
      inject: [],
      durableMaxChars: 3600
    }
  }
  const mocks = {
    './rsi-metrics': { recordRsiMetric() {} },
    './config': { cfg: () => config },
    './paths': { paths: { home: dir }, expandHome: x => x },
    './db': { getDb: () => timedDb, kvGet: () => undefined, kvSet() {}, listRuns: () => [] }
  }

  try {
    const context = await loadModule('src/main/context.ts', mocks)
    // Initial full index build
    const initialStart = performance.now()
    const initialRecords = context.records()
    const initialMs = performance.now() - initialStart
    assert.equal(initialRecords.length, total)

    const samples = []
    const txSamples = []
    for (let r = 1; r <= rounds; r++) {
      // Rewrite `updates` files with bumped mtime so stamp changes deterministically
      const t = (Date.now() / 1000) + r * 10
      for (let i = 0; i < updates; i++) {
        const idx = (r * updates + i) % total
        writeFileSync(paths[idx], makeRecord(idx, r))
        utimesSync(paths[idx], t, t)
      }
      context.invalidateContext()
      lastTxMs = 0
      const start = performance.now()
      const recs = context.records()
      const elapsed = performance.now() - start
      assert.equal(recs.length, total)
      samples.push(elapsed)
      txSamples.push(lastTxMs)
    }

    // Verify FTS search still finds the latest revision and has no duplicate rows
    const ftsCount = db.prepare('SELECT count(*) AS n FROM context_fts').get().n
    assert.equal(Number(ftsCount), total, `expected ${total} FTS rows, got ${ftsCount}`)
    const sampleIdx = (rounds * updates) % total
    const hits = context.contextSearch(`rec-${sampleIdx}`, 5)
    assert.ok(hits.some(h => h.id === `rec-${sampleIdx}`), 'updated record must be searchable')

    samples.sort((a, b) => a - b)
    txSamples.sort((a, b) => a - b)
    const median = samples[Math.floor(samples.length / 2)]
    const txMedian = txSamples[Math.floor(txSamples.length / 2)]
    return {
      total,
      updates,
      mode,
      initialMs: Number(initialMs.toFixed(2)),
      medianMs: Number(median.toFixed(2)),
      ftsTxMedianMs: Number(txMedian.toFixed(2)),
      minMs: Number(samples[0].toFixed(2)),
      maxMs: Number(samples[samples.length - 1].toFixed(2))
    }
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const scenarios = [
  { total: 1_000, updates: 50, mode: 'memory', rounds: 5 },
  { total: 5_000, updates: 50, mode: 'memory', rounds: 5 },
  { total: 10_000, updates: 50, mode: 'memory', rounds: 5 },
  { total: 10_000, updates: 50, mode: 'disk', rounds: 5 },
  { total: 10_000, updates: 500, mode: 'disk', rounds: 3 },
  ...(includeHuge ? [
    { total: 25_000, updates: 500, mode: 'disk', rounds: 3 },
    { total: 50_000, updates: 500, mode: 'disk', rounds: 3 }
  ] : [])
]

const results = []
for (const s of scenarios) {
  const res = await runScenario(s)
  results.push(res)
  console.log(JSON.stringify(res))
}
