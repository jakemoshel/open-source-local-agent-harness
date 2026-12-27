// Benchmark memoryHints() hot path (warm cache + post-LIST_TTL expiry) across tree sizes.
// Usage:
//   node tests/memory-hints.bench.mjs [--huge] [--fs-latency=MS] [--counts=100,1000,3000,5000]
//   taskset -c 0 nice -n 19 node tests/memory-hints.bench.mjs
import assert from 'node:assert/strict'
import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { loadModule } from './load-module.mjs'

const flags = Object.fromEntries(
  process.argv.slice(2).filter(a => a.startsWith('--')).map(a => {
    const [k, v = 'true'] = a.slice(2).split('=')
    return [k, v]
  })
)

const defaultCounts = flags.huge === 'true'
  ? [100, 1_000, 3_000, 5_000, 10_000, 25_000]
  : [100, 1_000, 3_000, 5_000]
const counts = flags.counts ? flags.counts.split(',').map(Number) : defaultCounts
const fsLatencyMs = Number(flags['fs-latency'] ?? 0)

const FOLDERS = [
  ['entities/people', 'person'],
  ['entities/orgs', 'organization'],
  ['knowledge/facts', 'fact'],
  ['knowledge/preferences', 'preference'],
  ['knowledge/decisions', 'decision'],
  ['workstreams/active', 'workstream'],
  ['knowledge/topics', 'topic'],
  ['timeline/daily', 'recap']
]

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function makeRecord(i, total) {
  const [, type] = FOLDERS[i % FOLDERS.length]
  const id = `rec-${type}-${i}`
  const aliases = [
    `alias ${i}`,
    `project ${i}`,
    `topic ${i % 200} item ${i}`,
    ...(type === 'person' ? [`person ${i}`, `friend ${i}`] : [])
  ]
  const day = String((i % 28) + 1).padStart(2, '0')
  const linkA = `rec-${FOLDERS[(i + 1) % FOLDERS.length][1]}-${(i + 1) % total}`
  const linkB = `rec-${FOLDERS[(i + 3) % FOLDERS.length][1]}-${(i + 3) % total}`
  return `---\nid: ${id}\ntype: ${type}\naliases:\n${aliases.map(a => `  - ${a}`).join('\n')}\nstatus: current\nupdated: 2026-09-${day}\nsources:\n  - event:${i}\n---\n\n2026-09-${day} | Notes for ${id}. Related: [[${linkA}]] and [[${linkB}]].\n`
}

async function runScale(total) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-hints-bench-'))
  const root = join(dir, 'Context')
  for (const [folder] of FOLDERS) mkdirSync(join(root, folder), { recursive: true })
  for (let i = 0; i < total; i++) {
    const [folder, type] = FOLDERS[i % FOLDERS.length]
    writeFileSync(join(root, folder, `rec-${type}-${i}.md`), makeRecord(i, total))
  }

  const db = new DatabaseSync(':memory:')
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

  const pause = new Int32Array(new SharedArrayBuffer(4))
  const delaySync = (path) => {
    if (fsLatencyMs > 0 && String(path).startsWith(root)) Atomics.wait(pause, 0, 0, fsLatencyMs)
  }
  const delayAsync = async (path) => {
    if (fsLatencyMs > 0 && String(path).startsWith(root)) await new Promise(r => setTimeout(r, fsLatencyMs))
  }
  const fsMock = fsLatencyMs > 0 ? {
    ...fs,
    readdirSync: (p, ...rest) => { delaySync(p); return fs.readdirSync(p, ...rest) },
    statSync: (p, ...rest) => { delaySync(p); return fs.statSync(p, ...rest) },
    readFileSync: (p, ...rest) => { delaySync(p); return fs.readFileSync(p, ...rest) },
    promises: {
      ...fs.promises,
      readdir: async (p, ...rest) => { await delayAsync(p); return fs.promises.readdir(p, ...rest) },
      stat: async (p, ...rest) => { await delayAsync(p); return fs.promises.stat(p, ...rest) },
      readFile: async (p, ...rest) => { await delayAsync(p); return fs.promises.readFile(p, ...rest) }
    }
  } : undefined

  const mocks = {
    ...(fsMock ? { 'node:fs': fsMock } : {}),
    './rsi-metrics': { recordRsiMetric() {} },
    './config': { cfg: () => config },
    './paths': { paths: { home: dir }, expandHome: x => x },
    './db': { getDb: () => db, kvGet: () => undefined, kvSet() {}, listRuns: () => [] }
  }

  const realNow = Date.now
  let clockOffset = 0
  Date.now = () => realNow() + clockOffset

  try {
    const context = await loadModule('src/main/context.ts', mocks)
    // Cold load
    const loaded = context.records()
    assert.equal(loaded.length, total)

    const noHitPrompt = 'can you check the build status and run the test suite for tomorrow morning?'
    const oneHitPrompt = 'dinner with person 8 tonight at seven'
    const multiHitPrompt = 'compare project 1, project 2, and project 3 before the meeting'

    // Warm up index / JIT
    assert.deepEqual(context.memoryHints(noHitPrompt), [])
    const oneHit = context.memoryHints(oneHitPrompt)
    assert.ok(oneHit.length >= 1 && oneHit[0].id === 'rec-person-8', `unexpected oneHit: ${JSON.stringify(oneHit)}`)
    const multiHit = context.memoryHints(multiHitPrompt)
    assert.equal(multiHit.length, 3)

    const iters = total >= 10_000 ? 15 : 40
    const timeMany = (prompt) => {
      const samples = []
      for (let i = 0; i < iters; i++) {
        const t0 = performance.now()
        context.memoryHints(prompt)
        samples.push(performance.now() - t0)
      }
      return median(samples)
    }

    const warmNoHitMs = timeMany(noHitPrompt)
    const warmOneHitMs = timeMany(oneHitPrompt)
    const warmMultiHitMs = timeMany(multiHitPrompt)

    // Measure main-thread latency right after LIST_TTL (10s) expires between human messages
    const ttlSamples = []
    const ttlRounds = fsLatencyMs > 0 ? 3 : 7
    for (let r = 0; r < ttlRounds; r++) {
      clockOffset += 15_000
      const t0 = performance.now()
      const res = context.memoryHints(oneHitPrompt)
      ttlSamples.push(performance.now() - t0)
      assert.ok(res.length >= 1 && res[0].id === 'rec-person-8')
      // Give any background refresh a moment to settle between rounds when not simulating slow FS
      if (fsLatencyMs === 0) await new Promise(resolve => setTimeout(resolve, 25))
    }

    return {
      records: total,
      ...(fsLatencyMs > 0 ? { fsLatencyMs } : {}),
      warmNoHitMs: +warmNoHitMs.toFixed(4),
      warmOneHitMs: +warmOneHitMs.toFixed(4),
      warmMultiHitMs: +warmMultiHitMs.toFixed(4),
      ttlExpiredMs: +median(ttlSamples).toFixed(4)
    }
  } finally {
    Date.now = realNow
    // Wait briefly for any in-flight background refresh to finish before removing tempdir / closing db
    await new Promise(resolve => setTimeout(resolve, 50))
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

for (const count of counts) {
  const result = await runScale(count)
  console.log(JSON.stringify(result))
}
