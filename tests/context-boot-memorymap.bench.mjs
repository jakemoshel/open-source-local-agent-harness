// Benchmark for initializeContextStore() warm boot and memoryMap() memoization.
// Usage:
//   node tests/context-boot-memorymap.bench.mjs [records=10000] [samples=5]
//     --edited=N         edit N existing files while Jarvis is off before each warm boot
//     --added=N          add N new files while Jarvis is off before each warm boot
//     --dirty=1          simulate uncommitted dirty paths left from a crash before each warm boot
//     --fs-latency=MS    delay every stat/read/readdir of the Context tree (simulates slow/network FS)
//     --map-iters=N      iterations of memoryMap(1000) per sample (default 25)
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { loadModule } from './load-module.mjs'

const flags = Object.fromEntries(process.argv.slice(2).filter(a => a.startsWith('--')).map(a => a.slice(2).split('=')))
const args = process.argv.slice(2).filter(a => !a.startsWith('--'))
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

const TYPES = [
  ['person', 'entities/people'],
  ['organization', 'entities/orgs'],
  ['workstream', 'workstreams/active'],
  ['topic', 'knowledge/topics'],
  ['preference', 'knowledge/preferences'],
  ['decision', 'knowledge/decisions'],
  ['fact', 'knowledge/facts']
]

if (flags.start) await start(flags.start, Number(flags['fs-latency'] ?? 0), Number(flags['map-iters'] ?? 25), Number(flags.dirty ?? 0))
else run(Number(args[0] ?? 10000), Number(args[1] ?? 5))

async function start(home, latency, mapIters, injectDirty) {
  const memories = join(home, 'memories'), root = join(memories, 'Context')
  const db = new Database(join(home, 'jarvis.db'))
  db.pragma('busy_timeout = 5000'); db.pragma('journal_mode = WAL'); db.pragma('synchronous = NORMAL')
  db.exec('CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT)')
  const kvGet = key => JSON.parse(db.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value ?? 'null') ?? undefined
  const kvSet = (key, value) => db.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').run(key, JSON.stringify(value ?? null))
  if (injectDirty) kvSet(`context:${root}:dirty`, ['knowledge/facts/record-6.md'])

  const pause = new Int32Array(new SharedArrayBuffer(4))
  let fsOps = 0
  const wrap = name => (path, ...rest) => {
    if (String(path).startsWith(root)) {
      fsOps++
      if (latency) Atomics.wait(pause, 0, 0, latency)
    }
    return fs[name](path, ...rest)
  }
  const mocks = {
    'node:fs': { ...fs, statSync: wrap('statSync'), readFileSync: wrap('readFileSync'), readdirSync: wrap('readdirSync') },
    './rsi-metrics': { recordRsiMetric() {} },
    './skills': { skillsIndex() {} },
    './config': { cfg: () => ({ memory: { memoriesDir: memories, contextRoots: [], limits: {}, inject: [] } }) },
    './paths': { paths: { home }, expandHome: x => x },
    './db': { getDb: () => db, kvGet, kvSet, listRuns: () => [] }
  }
  const store = await loadModule('src/main/context-store.ts', mocks)
  const context = await loadModule('src/main/context.ts', mocks)

  fsOps = 0
  const bootStart = performance.now()
  store.initializeContextStore()
  const bootMs = performance.now() - bootStart
  const bootFsOps = fsOps

  // Warm context.records() once so memoryMap() measures pure memoryMap cost (not initial scan).
  const loaded = context.records()
  assert.ok(loaded.length > 0)

  const mapFirstStart = performance.now()
  const firstMap = context.memoryMap(1000)
  const mapFirstMs = performance.now() - mapFirstStart
  assert.ok(firstMap.length > 0)

  const mapRepeatSamples = []
  for (let i = 0; i < mapIters; i++) {
    const t0 = performance.now()
    const out = context.memoryMap(1000)
    mapRepeatSamples.push(performance.now() - t0)
    assert.equal(out, firstMap)
  }

  db.close()
  console.log(JSON.stringify({
    bootMs,
    bootFsOps,
    mapFirstMs,
    mapRepeatMs: median(mapRepeatSamples),
    records: loaded.length
  }))
}

function run(count, samples) {
  const home = fs.mkdtempSync(join(tmpdir(), 'jarvis-ctx-boot-map-'))
  const root = join(home, 'memories/Context')
  const file = i => {
    const [, folder] = TYPES[i % TYPES.length]
    return join(root, folder, `record-${i}.md`)
  }
  const write = (i, note = '') => {
    const [type] = TYPES[i % TYPES.length]
    const day = String((i % 28) + 1).padStart(2, '0')
    const month = String((i % 9) + 1).padStart(2, '0')
    fs.writeFileSync(file(i), `---\nid: record-${i}\ntype: ${type}\naliases:\n  - alias ${i}\ncreated: 2026-01-01\nupdated: 2026-${month}-${day}\nstatus: current\nsources:\n  - event:${i}\n---\n\n2026-${month}-${day} | ${note}Detail about record ${i}. | source: event:${i} | confidence: high\n`)
  }
  const launch = (extra = []) => JSON.parse(
    execFileSync(process.execPath, [
      fileURLToPath(import.meta.url),
      `--start=${home}`,
      `--fs-latency=${flags['fs-latency'] ?? 0}`,
      `--map-iters=${flags['map-iters'] ?? 25}`,
      ...extra
    ], { encoding: 'utf8' }).trim().split('\n').at(-1)
  )
  try {
    for (const [, folder] of TYPES) fs.mkdirSync(join(root, folder), { recursive: true })
    for (let i = 0; i < count; i++) write(i)
    const first = launch()
    // Settling wait so SQLite context_stamps metadata is persisted on the second boot.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2200)
    launch()

    const results = []
    let nextId = count
    for (let n = 0; n < samples; n++) {
      for (let i = 0; i < Number(flags.edited ?? 0); i++) write(i, `Edit ${n}. `)
      for (let i = 0; i < Number(flags.added ?? 0); i++) write(nextId++, `Added ${n}. `)
      results.push(launch(flags.dirty ? ['--dirty=1'] : []))
    }
    const mid = key => +median(results.map(r => r[key])).toFixed(3)
    console.log(JSON.stringify({
      records: count,
      ...flags,
      firstBootMs: +first.bootMs.toFixed(2),
      warmBootMs: mid('bootMs'),
      warmBootFsOps: Math.round(median(results.map(r => r.bootFsOps))),
      mapFirstMs: mid('mapFirstMs'),
      mapRepeatMs: mid('mapRepeatMs')
    }))
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}
