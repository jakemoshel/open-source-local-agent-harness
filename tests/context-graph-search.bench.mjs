// Benchmark for contextTrace() and contextSearch() on realistic restored SavedRecord trees.
// Usage:
//   node --expose-gc tests/context-graph-search.bench.mjs
//   node --expose-gc tests/context-graph-search.bench.mjs --sizes=100,1000,3000,5000
//   node --expose-gc tests/context-graph-search.bench.mjs --sizes=10000,25000 --skip-slow-trace
//   node --expose-gc tests/context-graph-search.bench.mjs --no-db --sizes=1000,3000
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import Database from 'better-sqlite3'
import { loadModule } from './load-module.mjs'

const flags = Object.fromEntries(
  process.argv.slice(2).filter(a => a.startsWith('--')).map(a => {
    const eq = a.indexOf('=')
    return eq < 0 ? [a.slice(2), 'true'] : [a.slice(2, eq), a.slice(eq + 1)]
  })
)

const sizes = (flags.sizes ?? '100,1000,3000,5000').split(',').map(Number)
const noDb = 'no-db' in flags
const skipSlowTrace = 'skip-slow-trace' in flags
const folders = ['entities/people', 'entities/orgs', 'knowledge/facts', 'knowledge/decisions', 'comms/phone']

function median(values) {
  const s = [...values].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

function makeRecord(i, total) {
  const a = (i + 1) % total
  const b = (i * 7 + 3) % total
  const c = (i * 13 + 5) % total
  const type = i % 5 === 0 ? 'person' : i % 5 === 1 ? 'organization' : i % 5 === 2 ? 'fact' : i % 5 === 3 ? 'decision' : 'topic'
  return `---
id: record-${i}
type: ${type}
aliases:
  - project ${i}
  - nickname ${i}
  - alpha group ${i % 40}
created: 2026-01-01
updated: 2026-09-${String((i % 28) + 1).padStart(2, '0')}
status: current
sources:
  - event:${i}
---

2026-09-20 | Detail about project ${i} and its roadmap milestone for alpha group ${i % 40}. | source: event:${i} | confidence: high
${'Supporting context notes for this subject and ongoing workstream discussion. '.repeat(14)}
Related: [[record-${a}]] and [[project ${b}]] and [[record-${c}]].
`
}

function buildMocks(dir, root, db) {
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
  return {
    './rsi-metrics': { recordRsiMetric() {} },
    './config': { cfg: () => config },
    './paths': { paths: { home: dir }, expandHome: x => x },
    './db': {
      getDb: () => {
        if (!db) throw new Error('db unavailable')
        return db
      },
      kvGet: () => undefined,
      kvSet() {},
      listRuns: () => []
    }
  }
}

async function runSize(total) {
  const dir = mkdtempSync(join(tmpdir(), `jarvis-graph-bench-${total}-`))
  const root = join(dir, 'Context')
  for (const f of folders) mkdirSync(join(root, f), { recursive: true })

  for (let i = 0; i < total; i++) {
    const p = join(root, folders[i % folders.length], `record-${i}.md`)
    writeFileSync(p, makeRecord(i, total))
  }
  // Wait past SETTLED_MS (2000ms) on ctime so context_stamps persists meta and post-restart loads lazy SavedRecords.
  if (!noDb) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100)

  const dbPath = join(dir, 'jarvis.db')
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')

  try {
    // Seed context_stamps + context_fts in a scoped block so the seeder can be GC'd before measuring heap.
    {
      const seeder = await loadModule('src/main/context.ts', buildMocks(dir, root, db))
      assert.equal(seeder.records().length, total)
    }

    // Fresh module instance simulating post-restart runtime with lazy SavedRecords (or no-db fallback).
    const ctx = await loadModule('src/main/context.ts', buildMocks(dir, root, noDb ? null : db))
    const recs = ctx.records()
    assert.equal(recs.length, total)
    if (!noDb) assert.equal(recs[0].constructor.name, 'SavedRecord')

    // Measure cold contextTrace + retained heap delta.
    let traceColdMs = null
    let traceWarmMs = null
    let traceHeapDeltaMb = null
    if (!skipSlowTrace) {
      if (global.gc) { global.gc(); global.gc() }
      const heapBefore = process.memoryUsage().heapUsed
      const t0 = performance.now()
      const tr = ctx.contextTrace('record-7', 2, 8)
      traceColdMs = performance.now() - t0
      assert.ok(tr.records.length > 1)
      assert.ok(tr.connections.length > 0)
      if (global.gc) { global.gc(); global.gc() }
      const heapAfter = process.memoryUsage().heapUsed
      traceHeapDeltaMb = (heapAfter - heapBefore) / (1024 * 1024)

      const warmSamples = []
      const warmIters = total >= 5000 ? 3 : 7
      for (let k = 0; k < warmIters; k++) {
        const startId = `record-${(k * 17 + 7) % total}`
        const s = performance.now()
        const res = ctx.contextTrace(startId, 2, 8)
        warmSamples.push(performance.now() - s)
        assert.ok(res.records.length >= 1)
      }
      traceWarmMs = median(warmSamples)
    }

    // Fresh module again for clean contextSearch measurement (unhydrated SavedRecords).
    const ctxSearch = await loadModule('src/main/context.ts', buildMocks(dir, root, noDb ? null : db))
    assert.equal(ctxSearch.records().length, total)

    const s0 = performance.now()
    const firstCommonHits = ctxSearch.contextSearch('project roadmap', 12)
    const searchCommonColdMs = performance.now() - s0
    assert.equal(firstCommonHits.length, Math.min(12, total))

    const commonSamples = []
    for (let k = 0; k < 5; k++) {
      const s = performance.now()
      const hits = ctxSearch.contextSearch('project roadmap', 12)
      commonSamples.push(performance.now() - s)
      assert.equal(hits.length, Math.min(12, total))
    }

    const rareSamples = []
    for (let k = 0; k < 5; k++) {
      const target = (k * 19 + 11) % total
      const s = performance.now()
      const hits = ctxSearch.contextSearch(`project ${target}`, 12)
      rareSamples.push(performance.now() - s)
      assert.ok(hits.some(h => h.id === `record-${target}`))
    }

    const row = {
      records: total,
      mode: noDb ? 'no-db' : 'fts',
      traceColdMs: traceColdMs === null ? null : +traceColdMs.toFixed(2),
      traceWarmMs: traceWarmMs === null ? null : +traceWarmMs.toFixed(3),
      traceHeapDeltaMb: traceHeapDeltaMb === null ? null : +traceHeapDeltaMb.toFixed(2),
      searchCommonColdMs: +searchCommonColdMs.toFixed(2),
      searchCommonMs: +median(commonSamples).toFixed(2),
      searchRareMs: +median(rareSamples).toFixed(2)
    }
    console.log(JSON.stringify(row))
    return row
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

for (const n of sizes) {
  await runSize(n)
}
