// Linked-memory startup cost: initializeContextStore() in a fresh process, as on every app launch.
// node tests/context-boot.bench.mjs [records=1000] [samples=5]
//   --edited=N      rewrite N records before each start
//   --fs-latency=MS delay every stat/read/readdir of the tree, like a network volume
//   --cold-cache    drop the Linux page cache before each start (needs passwordless sudo)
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
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]

/** Resident memory as the OS sees it, garbage included; and live JavaScript memory after a collection. */
const rss = () => process.memoryUsage().rss / 1048576
const heap = () => { globalThis.gc(); return process.memoryUsage().heapUsed / 1048576 }

if (flags.start) await start(flags.start, Number(flags['fs-latency'] ?? 0))
else run(Number(args[0] ?? 1000), Number(args[1] ?? 5))

async function start(home, latency) {
  const memories = join(home, 'memories'), root = join(memories, 'Context')
  const db = new Database(join(home, 'jarvis.db'))
  db.pragma('busy_timeout = 5000'); db.pragma('journal_mode = WAL'); db.pragma('synchronous = NORMAL')
  db.exec('CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT)')
  const kvGet = key => JSON.parse(db.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value ?? 'null') ?? undefined
  const kvSet = (key, value) => db.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').run(key, JSON.stringify(value ?? null))
  const pause = new Int32Array(new SharedArrayBuffer(4))
  const slow = name => (path, ...rest) => {
    if (latency && String(path).startsWith(root)) Atomics.wait(pause, 0, 0, latency)
    return fs[name](path, ...rest)
  }
  const mocks = {
    ...(latency ? { 'node:fs': { ...fs, statSync: slow('statSync'), readFileSync: slow('readFileSync'), readdirSync: slow('readdirSync') } } : {}),
    './rsi-metrics': { recordRsiMetric() {} }, './skills': { skillsIndex() {} },
    './config': { cfg: () => ({ memory: { memoriesDir: memories, contextRoots: [], limits: {}, inject: [] } }) },
    './paths': { paths: { home }, expandHome: x => x },
    './db': { getDb: () => db, kvGet, kvSet, listRuns: () => [] }
  }
  const store = await loadModule('src/main/context-store.ts', mocks)
  // A separate bundle with its own cache: its first search pays for the scan too, like a query right after launch.
  const context = await loadModule('src/main/context.ts', mocks)
  const time = async fn => { const at = performance.now(); const value = await fn(); return [performance.now() - at, value] }
  const [boot] = await time(() => store.initializeContextStore())
  const bootRssMb = rss(), bootHeapMb = heap()
  const [search, hits] = await time(() => context.contextSearch('project 7'))
  const [repeat] = await time(() => context.contextSearch('project 7'))
  // Tracing resolves every link against every record, so a huge tree would only measure that.
  const [trace] = context.records().length > 20_000 ? [0] : await time(() => context.contextTrace('record-7'))
  assert.ok(hits.length)
  const rssMb = rss(), heapMb = heap()
  db.close()
  console.log(JSON.stringify({ boot, search, repeat, trace, bootRssMb, bootHeapMb, rssMb, heapMb }))
}

function run(count, samples) {
  const home = fs.mkdtempSync(join(tmpdir(), 'jarvis-context-bench-'))
  const folders = ['entities/people', 'entities/orgs', 'knowledge/facts', 'knowledge/decisions', 'comms/phone']
  const root = join(home, 'memories/Context')
  const file = i => join(root, folders[i % folders.length], `record-${i}.md`)
  const write = (i, note = '') => fs.writeFileSync(file(i), `---\nid: record-${i}\ntype: fact\naliases:\n  - project ${i}\n  - nickname ${i}\ncreated: 2026-01-01\nupdated: 2026-09-20\nstatus: current\nsources:\n  - event:${i}\n---\n\n2026-09-20 | ${note}Detail about project ${i} and its schedule. | source: event:${i} | confidence: high\n${'More supporting context for this record. '.repeat(12)}\nRelated: [[record-${(i + 1) % count}]] and [[record-${(i * 7) % count}]]\n`)
  const launch = () => JSON.parse(execFileSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), `--start=${home}`, `--fs-latency=${flags['fs-latency'] ?? 0}`], { encoding: 'utf8' }).trim().split('\n').at(-1))
  try {
    for (const folder of folders) fs.mkdirSync(join(root, folder), { recursive: true })
    for (let i = 0; i < count; i++) write(i)
    const first = launch()
    // Two settling starts: files written moments before a scan are deliberately re-read on the following one.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500)
    launch()
    const results = []
    for (let n = 0; n < samples; n++) {
      for (let i = 0; i < Number(flags.edited ?? 0); i++) write(i, `Edit ${n}. `)
      if ('cold-cache' in flags) execFileSync('sudo', ['-n', 'sh', '-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'])
      results.push(launch())
    }
    const mid = key => +median(results.map(r => r[key])).toFixed(1)
    console.log(JSON.stringify({ value: mid('boot'), lowerIsBetter: true, records: count, ...flags, firstBoot: +first.boot.toFixed(1), firstSearch: mid('search'), repeatSearch: mid('repeat'), firstTrace: mid('trace'), bootRssMb: mid('bootRssMb'), bootHeapMb: mid('bootHeapMb'), rssMb: mid('rssMb'), heapMb: mid('heapMb') }))
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
}
