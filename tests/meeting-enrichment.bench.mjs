// Main-thread cost of the once-a-minute meeting enrichment check.
//   node tests/meeting-enrichment.bench.mjs [settled|backlog|dropped|slow] [meetings]
// settled: nothing left to enrich. backlog: every Slack meeting is pending and backing off.
// dropped/slow: 60 one-minute ticks while each fetch hits a server that cuts the connection or takes 200 ms.
// Sources load from the working directory, so run this file from a main checkout to get the baseline.
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

const mode = process.argv[2] ?? 'settled'
const count = Number(process.argv[3] ?? 1000)
const root = mkdtempSync(join(tmpdir(), 'jarvis-enrichment-bench-'))
const ms = n => Math.round(n * 10000) / 10000
const median = xs => ms([...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)])
const server = createServer((req, res) => mode === 'slow' ? setTimeout(() => res.end('login page'), 200) : req.socket.destroy())
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const fetchNotes = () => fetch(`http://127.0.0.1:${server.address().port}`).then(r => r.text())

try {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const get = db.prepare('SELECT value FROM kv WHERE key = ?'), put = db.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)'), del = db.prepare('DELETE FROM kv WHERE key = ?')
  const kvGet = key => { const row = get.get(key); return row ? JSON.parse(row.value) : null }
  const kvSet = (key, value) => value == null ? del.run(key) : put.run(key, JSON.stringify(value))
  const loadStore = () => loadModule('src/main/meetings.ts', {
    './config': { cfg: () => ({ timezone: 'America/New_York' }) },
    './memory': { memoriesDir: () => root, writeAtomic: (path, text) => writeFileSync(path, text) },
    './meeting-locations': { legacyMeetingsRoot: () => null }
  })

  const seed = await loadStore()
  const start = Date.UTC(2020, 0, 1), days = Math.min(2000, Math.ceil(count / 5)), now = Date.now()
  for (let i = 0; i < count; i++) {
    const slack = i % 2 === 0
    const url = `https://notes.granola.ai/d/${String(i).padStart(8, '0')}-0000-4000-8000-0123456789ab`
    const full = mode === 'settled' ? `\n\n---\n\n## full notes from granola share page\nsource: ${url}\n\n# Call ${i}\n\n${'Exact meeting notes. '.repeat(150)}\n` : '\n'
    const id = slack ? `slack:C1:${i}` : `granola-${i}`
    seed.archiveMeeting({
      id, title: `Call ${i}`, date: new Date(start + (i % days) * 86_400_000 + i * 1000).toISOString(), attendees: ['Ada', 'Alex'],
      summary: slack ? `<${url}|Call ${i}>${full}` : 'Exact meeting notes. '.repeat(150)
    }, null)
    if (slack && mode === 'backlog') kvSet(`meetings:enrichment:${id}:${url}`, { failures: 4, nextAt: now + 6 * 3600_000 })
  }

  const store = await loadStore()
  const started = []
  let run
  const worker = await loadModule('src/main/meeting-enrichment.ts', {
    './config': { cfg: () => ({ gateways: { slack: { enabled: true, meetingChannels: ['C1'] } } }) },
    './db': { kvGet, kvSet, audit() {} },
    './meetings': store,
    './runs': { startRun: input => { started.push(input.triggerRef); return { id: 'run' } }, waitForRun: () => (run = fetchNotes()) }
  })

  const result = { mode, meetings: count }
  let longest = 0
  const scan = async () => {
    let last = performance.now(), done = false
    const pass = worker.scanPendingMeetings().finally(() => { done = true })
    longest = Math.max(longest, performance.now() - last)
    while (!done) {
      last = performance.now()
      await new Promise(resolve => setImmediate(resolve))
      longest = Math.max(longest, performance.now() - last)
    }
    return pass
  }
  if (worker.scanPendingMeetings) {
    const cold = performance.now()
    await scan()
    result.startupScanTotalMs = ms(performance.now() - cold)
    result.startupLongestBlockMs = ms(longest)
    longest = 0
    const totals = []
    for (let i = 0; i < 3; i++) { const from = performance.now(); await scan(); totals.push(performance.now() - from) }
    result.rescanTotalMs = median(totals)
    result.rescanLongestBlockMs = ms(longest)
  }
  const ticks = []
  const network = mode === 'dropped' || mode === 'slow'
  for (let i = 0; i < (network ? 60 : count > 20_000 ? 5 : 30); i++) {
    run = undefined
    const from = performance.now()
    worker.checkMeetingEnrichment(now + i * 60_000)
    ticks.push(performance.now() - from)
    if (run) { await run.catch(() => {}); await new Promise(resolve => setImmediate(resolve)) }
  }
  result.firstTickMs = ms(ticks[0])
  result.warmTickMs = median(ticks.slice(1))
  result.worstWarmTickMs = ms(Math.max(...ticks.slice(1)))
  if (network) Object.assign(result, { runsStarted: started.length, runOrder: createHash('sha256').update(started.join()).digest('hex').slice(0, 12) })
  console.log(JSON.stringify(result))
} finally {
  server.closeAllConnections()
  server.close()
  rmSync(root, { recursive: true, force: true })
}
