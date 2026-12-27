// Benchmark for listMeetings() and countMeetings() (meetings_status) in src/main/meetings.ts.
//   node tests/meetings-list.bench.mjs
//   node tests/meetings-list.bench.mjs --counts 50,200,500,2000,5000
//   node tests/meetings-list.bench.mjs --slow-disk 500
//   taskset -c 0 nice -n 19 node tests/meetings-list.bench.mjs --counts 500,2000 --slow-disk 0
import * as realFs from 'node:fs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

const args = process.argv.slice(2)
const argVal = (flag, fallback) => {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const counts = argVal('--counts', '50,200,500,2000').split(',').map(Number).filter(Boolean)
const slowDiskCount = Number(argVal('--slow-disk', '500'))
const slowDelayMs = Number(argVal('--slow-delay-ms', '1'))

const round = (n) => Math.round(n * 1000) / 1000
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  return round(s[Math.floor(s.length / 2)])
}

function busyWait(ms) {
  const end = performance.now() + ms
  while (performance.now() < end) { /* simulate synchronous disk I/O stall */ }
}

const TOPICS = [
  'quarterly roadmap', 'billing migration', 'security audit', 'customer onboarding',
  'infrastructure scaling', 'design review', 'mobile release', 'data pipeline',
  'pricing experiment', 'incident postmortem'
]
const ATTENDEES = ['Ada', 'Alex', 'Jordan', 'Quinn', 'Maya', 'Liam', 'Sora', 'Devon']
const SOURCES = ['granola', 'wispr-flow', 'inperson']

async function runScenario(count, { slowDiskMs = 0, iterations = 15 } = {}) {
  const root = mkdtempSync(join(tmpdir(), `jarvis-meetings-list-bench-${count}-`))
  const dbPath = join(root, 'jarvis.db')
  let dbMod
  try {
    dbMod = await loadModule('src/main/db.ts', {
      './paths': { paths: { db: dbPath, home: root } },
      './bus': { bus: { emit() {} } },
      './meeting-privacy': { persistedMeetingEvent: (_t, d) => d }
    })
    dbMod.openDb()

    let readCalls = 0
    let statCalls = 0
    let readdirCalls = 0
    let delayMs = 0
    const trackedFs = {
      ...realFs,
      statSync(...a) {
        statCalls++
        return realFs.statSync(...a)
      },
      readdirSync(...a) {
        readdirCalls++
        return realFs.readdirSync(...a)
      },
      readFileSync(...a) {
        readCalls++
        if (delayMs > 0) busyWait(delayMs)
        return realFs.readFileSync(...a)
      }
    }

    const loadMeetings = () => loadModule('src/main/meetings.ts', {
      'node:fs': trackedFs,
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null },
      './db': dbMod
    })

    // Seed archive on disk + DB using a separate instance (simulating pre-existing archive)
    const seeder = await loadMeetings()
    const start = Date.UTC(2025, 0, 1)
    const days = Math.min(365, Math.max(10, Math.ceil(count / 5)))
    for (let i = 0; i < count; i++) {
      seeder.archiveMeeting({
        id: `mtg-${String(i).padStart(5, '0')}`,
        title: `Call ${i} ${TOPICS[i % TOPICS.length]}`,
        date: new Date(start + (i % days) * 86_400_000 + i * 1000).toISOString(),
        attendees: [ATTENDEES[i % ATTENDEES.length], ATTENDEES[(i + 3) % ATTENDEES.length]],
        summary: `# Call ${i}: ${TOPICS[i % TOPICS.length]}\nShort summary.\n`,
        transcript: null,
        source: SOURCES[i % SOURCES.length]
      }, null)
    }

    const statusCount = (mod) => (typeof mod.countMeetings === 'function' ? mod.countMeetings() : mod.listMeetings(10_000).length)

    // 1. Cold process boot over existing DB + disk archive: first listMeetings(50)
    const booted = await loadMeetings()
    readCalls = 0; statCalls = 0; readdirCalls = 0
    delayMs = slowDiskMs
    const coldT0 = performance.now()
    const coldPage = booted.listMeetings(50)
    const coldListMs = round(performance.now() - coldT0)
    const coldListReads = readCalls
    const coldListStats = statCalls

    // 2. Warm listMeetings(50)
    const warmListTimes = []
    let warmListReadsTotal = 0
    let warmListStatsTotal = 0
    let warmListReaddirTotal = 0
    const iters = slowDiskMs > 0 ? 5 : iterations
    for (let k = 0; k < iters; k++) {
      readCalls = 0; statCalls = 0; readdirCalls = 0
      const t0 = performance.now()
      booted.listMeetings(50)
      warmListTimes.push(performance.now() - t0)
      warmListReadsTotal += readCalls
      warmListStatsTotal += statCalls
      warmListReaddirTotal += readdirCalls
    }
    const warmListMs = median(warmListTimes)

    // 3. Warm source-filtered listMeetings(50, 0, 'granola')
    const warmSourceTimes = []
    for (let k = 0; k < iters; k++) {
      const t0 = performance.now()
      booted.listMeetings(50, 0, 'granola')
      warmSourceTimes.push(performance.now() - t0)
    }
    const warmSourceListMs = median(warmSourceTimes)

    // 4. Warm meetings_status count
    const warmStatusTimes = []
    let warmStatusReadsTotal = 0
    let warmStatusStatsTotal = 0
    let gotCount = 0
    for (let k = 0; k < iters; k++) {
      readCalls = 0; statCalls = 0; readdirCalls = 0
      const t0 = performance.now()
      gotCount = statusCount(booted)
      warmStatusTimes.push(performance.now() - t0)
      warmStatusReadsTotal += readCalls
      warmStatusStatsTotal += statCalls
    }
    const warmStatusMs = median(warmStatusTimes)

    // 5. Cold process boot: first meetings_status count
    const booted2 = await loadMeetings()
    readCalls = 0; statCalls = 0; readdirCalls = 0
    delayMs = slowDiskMs
    const coldStatusT0 = performance.now()
    const coldGotCount = statusCount(booted2)
    const coldStatusMs = round(performance.now() - coldStatusT0)
    const coldStatusReads = readCalls

    return {
      meetings: count,
      slowDiskMs,
      coldListMs,
      coldListReads,
      coldListStats,
      warmListMs,
      warmListReads: round(warmListReadsTotal / iters),
      warmListStats: round(warmListStatsTotal / iters),
      warmListReaddirs: round(warmListReaddirTotal / iters),
      warmSourceListMs,
      coldStatusMs,
      coldStatusReads,
      warmStatusMs,
      warmStatusReads: round(warmStatusReadsTotal / iters),
      warmStatusStats: round(warmStatusStatsTotal / iters),
      sanity: { pageLen: coldPage.length, count: gotCount, coldCount: coldGotCount }
    }
  } finally {
    try { dbMod?.getDb()?.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true })
  }
}

const results = []
for (const c of counts) {
  results.push(await runScenario(c, { iterations: c >= 2000 ? 10 : 15 }))
}
if (slowDiskCount > 0) {
  results.push(await runScenario(slowDiskCount, { slowDiskMs: slowDelayMs }))
}
console.log(JSON.stringify(results, null, 2))
