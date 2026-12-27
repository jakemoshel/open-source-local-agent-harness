// Benchmark for searchMeetings() in src/main/meetings.ts.
//   node tests/meetings-search.bench.mjs
//   node tests/meetings-search.bench.mjs --counts 50,200,500,2000
//   node tests/meetings-search.bench.mjs --slow-disk 500
//   taskset -c 0 nice -n 19 node tests/meetings-search.bench.mjs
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

function makeSummary(i) {
  const topic = TOPICS[i % TOPICS.length]
  const base = `# Call ${i}: ${topic}\n\nDiscussed ${topic} milestones, owners, and open risks.\n`
  const filler = `Action item ${i}: follow up on ${topic} metrics and timeline updates with stakeholders.\n`.repeat(45)
  const rare = i === 17 ? '\nSpecial keyword: zephyrus-protocol calibration.\n' : ''
  return base + filler + rare // ~4 KB
}

function makeTranscript(i) {
  const topic = TOPICS[i % TOPICS.length]
  const speaker = ATTENDEES[i % ATTENDEES.length]
  const line = `[00:${String(i % 60).padStart(2, '0')}] ${speaker}: Reviewing ${topic} details and verifying rollout checkpoints across teams.\n`
  const rare = i === 33 ? '\n[12:34] Speaker: Confirmed hyperion-fallback activation sequence.\n' : ''
  return line.repeat(420) + rare // ~44 KB
}

const QUERIES = [
  'zephyrus-protocol',
  'hyperion-fallback',
  'Quinn billing migration',
  'Ada roadmap checkpoints',
  'nonexistent-needle-xyz',
  'inperson postmortem'
]

async function runScenario(count, { slowDiskMs = 0, iterations = 10 } = {}) {
  const root = mkdtempSync(join(tmpdir(), `jarvis-meetings-search-bench-${count}-`))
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
    let bytesRead = 0
    let delayMs = 0
    const trackedFs = {
      ...realFs,
      statSync(...a) {
        statCalls++
        return realFs.statSync(...a)
      },
      readFileSync(...a) {
        readCalls++
        if (delayMs > 0) busyWait(delayMs)
        const out = realFs.readFileSync(...a)
        bytesRead += typeof out === 'string' ? Buffer.byteLength(out) : out.length
        return out
      }
    }

    const loadMeetings = () => loadModule('src/main/meetings.ts', {
      'node:fs': trackedFs,
      './config': { cfg: () => ({ timezone: 'America/New_York' }) },
      './memory': { memoriesDir: () => root, writeAtomic: (p, c) => writeFileSync(p, c, { mode: 0o600 }) },
      './meeting-locations': { legacyMeetingsRoot: () => null },
      './db': dbMod
    })

    // Seed archive on disk using a separate instance (simulating pre-existing meetings)
    const seeder = await loadMeetings()
    const start = Date.UTC(2025, 0, 1)
    const days = Math.min(365, Math.max(10, Math.ceil(count / 5)))
    for (let i = 0; i < count; i++) {
      seeder.archiveMeeting({
        id: `mtg-${String(i).padStart(5, '0')}`,
        title: `Call ${i} ${TOPICS[i % TOPICS.length]}`,
        date: new Date(start + (i % days) * 86_400_000 + i * 1000).toISOString(),
        attendees: [ATTENDEES[i % ATTENDEES.length], ATTENDEES[(i + 3) % ATTENDEES.length]],
        summary: makeSummary(i),
        transcript: makeTranscript(i),
        source: SOURCES[i % SOURCES.length]
      }, null)
    }

    // 1. Fresh process boot over existing DB + disk archive (restart)
    const booted = await loadMeetings()
    readCalls = 0
    bytesRead = 0
    delayMs = slowDiskMs
    const restartStart = performance.now()
    const restartHits = booted.searchMeetings(QUERIES[0])
    const restartSearchMs = round(performance.now() - restartStart)
    const restartReads = readCalls
    const restartBytes = bytesRead

    // 2. Warm searches (median across iterations x queries)
    const warmTimes = []
    let warmReadsTotal = 0
    let warmBytesTotal = 0
    const iters = slowDiskMs > 0 ? 3 : iterations
    for (let iter = 0; iter < iters; iter++) {
      for (const q of QUERIES) {
        readCalls = 0
        bytesRead = 0
        const t0 = performance.now()
        booted.searchMeetings(q)
        warmTimes.push(performance.now() - t0)
        warmReadsTotal += readCalls
        warmBytesTotal += bytesRead
      }
    }
    const warmSearchCount = iters * QUERIES.length
    const warmSearchMs = median(warmTimes)
    const warmP95Ms = round([...warmTimes].sort((a, b) => a - b)[Math.min(warmTimes.length - 1, Math.floor(warmTimes.length * 0.95))])
    const warmReadsPerQuery = round(warmReadsTotal / warmSearchCount)
    const warmMBPerQuery = round(warmBytesTotal / warmSearchCount / (1024 * 1024))

    // 3. Indexed lookup: readMeetingBounded() by ID (last meeting in archive)
    const targetId = `mtg-${String(count - 1).padStart(5, '0')}`
    const lookupTimes = []
    let lookupStatsTotal = 0
    let lookupReadsTotal = 0
    const lookupIters = slowDiskMs > 0 ? 5 : 20
    for (let k = 0; k < lookupIters; k++) {
      readCalls = 0
      statCalls = 0
      const t0 = performance.now()
      booted.readMeetingBounded(targetId)
      lookupTimes.push(performance.now() - t0)
      lookupStatsTotal += statCalls
      lookupReadsTotal += readCalls
    }
    const lookupMs = median(lookupTimes)
    const lookupStatsPerCall = round(lookupStatsTotal / lookupIters)
    const lookupReadsPerCall = round(lookupReadsTotal / lookupIters)

    // 4. Incremental archiveMeeting + immediate search
    delayMs = 0
    const incStart = performance.now()
    booted.archiveMeeting({
      id: 'mtg-incremental-new',
      title: 'Incremental Sync Check',
      date: '2026-12-25T15:00:00Z',
      attendees: ['Ada'],
      summary: 'Incremental update containing obsidian-beacon-token.',
      transcript: 'Speaker: verifying obsidian-beacon-token indexing.',
      source: 'granola'
    }, null)
    const archiveMs = round(performance.now() - incStart)
    delayMs = slowDiskMs
    readCalls = 0
    bytesRead = 0
    const postArchiveT0 = performance.now()
    const postArchiveHits = booted.searchMeetings('obsidian-beacon-token')
    const postArchiveSearchMs = round(performance.now() - postArchiveT0)
    const postArchiveReads = readCalls

    return {
      meetings: count,
      slowDiskMs,
      restartSearchMs,
      restartReads,
      restartMB: round(restartBytes / (1024 * 1024)),
      warmSearchMs,
      warmP95Ms,
      warmReadsPerQuery,
      warmMBPerQuery,
      lookupMs,
      lookupStatsPerCall,
      lookupReadsPerCall,
      archiveMs,
      postArchiveSearchMs,
      postArchiveReads,
      sanityHits: { rare: restartHits.length, incremental: postArchiveHits.length }
    }
  } finally {
    try { dbMod?.getDb()?.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true })
  }
}

const results = []
for (const c of counts) {
  results.push(await runScenario(c, { iterations: c >= 2000 ? 3 : 10 }))
}
if (slowDiskCount > 0) {
  results.push(await runScenario(slowDiskCount, { slowDiskMs: slowDelayMs }))
}
console.log(JSON.stringify(results, null, 2))
