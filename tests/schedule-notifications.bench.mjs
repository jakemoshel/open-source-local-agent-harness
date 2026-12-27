// Cost of the 30-second scheduled-notification check, against a real SQLite file.
//   node tests/schedule-notifications.bench.mjs                    default account sizes
//   node tests/schedule-notifications.bench.mjs 1000000:50         one size (runs:schedules)
//   node tests/schedule-notifications.bench.mjs --conditions       slow, dropped and restored network; restart; busy database
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { loadModule } from './load-module.mjs'

const DAY = 86_400_000
const HISTORY_DAYS = 90
const args = process.argv.slice(2)
const conditions = args.includes('--conditions')
const sizes = args.filter(a => /^\d+:\d+$/.test(a)).map(a => a.split(':').map(Number))
if (!sizes.length) sizes.push(...(conditions ? [[10_000, 50]] : [[1_000, 5], [10_000, 50], [100_000, 5], [100_000, 50], [100_000, 500]]))

const realNow = Date.now
let clockOffset = 0
Date.now = () => realNow() + clockOffset

async function open(home, deliver) {
  const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: join(home, 'jarvis.db'), home } }, './bus': { bus: { emit() {} } } })
  db.openDb()
  return { db, start: () => startNotifications(db, deliver) }
}

/** Starts the module as the app does, and returns its interval callback so ticks can be timed one by one. */
async function startNotifications(db, deliver) {
  let desktop = 0
  const module = await loadModule('src/main/schedule-notifications.ts', {
    electron: { Notification: class { on() {} show() { desktop++ } } },
    './config': { cfg: () => ({ notifications: { scheduleCompletions: true } }), files: { schedules: { value: { schedules: [] } } } },
    './db': db,
    './gateways': { deliver }
  })
  const realSetInterval = globalThis.setInterval
  let tick
  globalThis.setInterval = fn => { tick = fn; return { unref() {} } }
  const began = performance.now()
  try { module.startScheduleNotifications(() => {}) } finally { globalThis.setInterval = realSetInterval }
  return { tick, firstTickMs: performance.now() - began, desktop: () => desktop }
}

/** Each schedule runs daily (60% have nothing to report); conversations fill the rest of the history. */
function seed(db, runs, schedules) {
  const now = Date.now()
  const raw = db.getDb()
  const insert = raw.prepare(`INSERT INTO runs (id,title,provider,status,trigger,trigger_ref,cwd,prompt,result,usage,created_at,started_at,finished_at)
    VALUES (?,?,'claude','succeeded',?,?,'/tmp',?,?,'{}',?,?,?)`)
  const prompt = 'p'.repeat(1_500), result = 'r'.repeat(1_500)
  const scheduled = Math.min(schedules * HISTORY_DAYS, Math.floor(runs / 2))
  raw.transaction(() => {
    for (let i = 0; i < runs; i++) {
      const isScheduled = i < scheduled
      const at = isScheduled ? now - 60_000 - Math.floor((i + 0.5) * DAY / schedules) : now - 60_000 - Math.floor((i - scheduled) * HISTORY_DAYS * DAY / (runs - scheduled))
      insert.run(`run-${i}`, 'Run', isScheduled ? 'schedule' : 'imessage', isScheduled ? `s${i % schedules}` : null, prompt, isScheduled && i % 5 < 3 ? 'NO_DIGEST' : result, at, at, at + 30_000)
    }
  })()
  db.kvSet('schedule:notificationsSince', now - HISTORY_DAYS * DAY)
}

const settle = () => sleep(20)
const changes = db => db.getDb().prepare('SELECT total_changes() n').get().n
const round = (n, places = 3) => Number(n.toFixed(places))

async function measure(db, tick, count = 41) {
  const samples = []
  const before = changes(db)
  for (let i = 0; i < count; i++) {
    const began = performance.now()
    tick()
    samples.push(performance.now() - began)
    await new Promise(resolve => setImmediate(resolve))
  }
  samples.sort((a, b) => a - b)
  return { medianMs: round(samples[count >> 1]), p95Ms: round(samples[Math.floor(count * 0.95)]), writesPerTick: round((changes(db) - before) / count, 1) }
}

async function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-notify-bench-'))
  try { return await fn(home) } finally { rmSync(home, { recursive: true, force: true }) }
}

async function steadyState(runs, schedules) {
  await withHome(async home => {
    const { db, start } = await open(home, async () => {})
    seed(db, runs, schedules)
    const { tick, firstTickMs } = await start()
    await settle()
    console.log(JSON.stringify({ runs, schedules, ...await measure(db, tick), firstTickMs: round(firstTickMs, 1) }))
    db.getDb().close()
  })
}

async function badConditions(runs, schedules) {
  await withHome(async home => {
    const received = new Map()
    let delay = 200, server, port = 0
    const listen = async () => {
      server = createServer(async (req, res) => {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const target = Buffer.concat(chunks).toString()
        await sleep(delay)
        if (res.destroyed) return
        received.set(target, (received.get(target) ?? 0) + 1)
        res.end('ok')
      }).listen(port, '127.0.0.1')
      await once(server, 'listening')
      port = server.address().port
    }
    const drop = async () => { server.closeAllConnections(); server.close(); await once(server, 'close') }
    let serial = 0
    const deliver = async () => { const id = `send-${serial++}`; await (await fetch(`http://127.0.0.1:${port}`, { method: 'POST', body: id })).text() }
    const { db, start } = await open(home, deliver)
    seed(db, runs, schedules)
    const pending = () => db.getDb().prepare("SELECT count(*) n FROM kv WHERE key LIKE 'schedule:completion:%' AND (value LIKE '%\"failed\"%' OR value LIKE '%\"sending\"%')").get().n
    const report = async (condition, tick) => console.log(JSON.stringify({ condition, ...await measure(db, tick), received: received.size, pending: pending() }))

    await listen()
    let app = await start()
    await report('slow network, sends in flight', app.tick)
    await drop(); await settle()
    await report('connection dropped', app.tick)

    delay = 0
    await listen()
    clockOffset += 61_000
    app.tick(); await sleep(500)
    await report('connection restored', app.tick)

    const sent = received.size, shown = app.desktop()
    app = await start()
    await settle()
    await report('app restarted', app.tick)
    assert.deepEqual([received.size, app.desktop()], [sent, 0], 'a restart must not notify again')
    assert.deepEqual([shown, sent, pending()], [schedules, schedules * 2 / 5, 0], 'each run notifies exactly once')

    // Another process holds the write lock for a second, as a backup or an open sqlite3 shell can.
    const holder = spawn(process.execPath, ['-e', `const db = new (require('better-sqlite3'))(${JSON.stringify(join(home, 'jarvis.db'))});
      db.exec('BEGIN IMMEDIATE'); console.log('locked'); setTimeout(() => { db.exec('ROLLBACK') }, 1000)`], { stdio: ['ignore', 'pipe', 'inherit'] })
    await once(holder.stdout, 'data')
    const began = performance.now()
    app.tick()
    console.log(JSON.stringify({ condition: 'database locked for 1 s by another process', tickMs: round(performance.now() - began) }))
    await once(holder, 'exit')
    await drop()
    db.getDb().close()
  })
}

for (const size of sizes) await (conditions ? badConditions : steadyState)(...size)
