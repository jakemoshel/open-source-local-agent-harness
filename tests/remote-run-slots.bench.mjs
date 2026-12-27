#!/usr/bin/env node
/**
 * Benchmark for the phone API's run -> chat lookup while runs without a chat (schedules, sub-runs) stream.
 *
 * Usage:
 *   node tests/remote-run-slots.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/remote-run-slots.bench.mjs
 * Compare with another revision by placing its module beside the current one:
 *   git show <rev>:src/main/remote.ts > src/main/remote.before.ts
 *   node tests/remote-run-slots.bench.mjs src/main/remote.before.ts
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

const REMOTE = process.argv[2] ?? 'src/main/remote.ts'
const ROUNDS = 7
const TOKEN = 'a'.repeat(40)
const median = (xs) => xs.toSorted((a, b) => a - b)[xs.length >> 1]
const { PhoneService } = await loadModule('src/main/phone-service.ts')
const { UsageError } = await loadModule('src/main/errors.ts')
const { write, digest } = await loadModule('src/main/phone-storage.ts')

const mkRun = (id, extra = {}) => ({
  id, title: id, provider: 'claude', model: 'claude-sonnet-4-6', status: 'running', trigger: 'schedule', triggerRef: null,
  conversationKey: null, cwd: '/tmp', prompt: 'p'.repeat(2_000), sessionId: null, parentRunId: null, result: null, error: null,
  usage: null, createdAt: Date.now(), startedAt: Date.now(), finishedAt: null, ...extra
})

async function fixture(history = 0) {
  const root = mkdtempSync(join(tmpdir(), 'remote-slots-'))
  const bus = new EventEmitter()
  const db = await loadModule('src/main/db.ts', {
    './bus': { bus }, './paths': { paths: { home: root, db: join(root, 'harness.db') } },
    './meeting-privacy': { persistedMeetingEvent: (_type, data) => data }
  })
  db.openDb()
  if (history) db.getDb().transaction(() => {
    for (let i = 0; i < history; i++) db.insertRun(mkRun(`old-${i}`, { status: 'succeeded', finishedAt: 1, createdAt: i, conversationKey: i % 3 ? null : `ui:${i % 300}` }))
  })()
  let reads = 0
  const { remote } = await loadModule(REMOTE, {
    './bus': { bus }, './db': { ...db, getRun: (id) => { reads++; return db.getRun(id) } },
    './gateways': { gatewayStatuses: () => [] }, './gateways/commands': { currentThread: (key) => key },
    './ops': { invoke: async (op, args) => op === 'runs_list' ? db.listRuns(args) : [] }, './errors': { UsageError }
  })
  write(join(root, 'phone', 'tokens.json'), { owner: digest(TOKEN) })
  const service = new PhoneService({ home: join(root, 'phone'), remote })
  await service.start(0)
  const port = service.server.address().port
  await get(port, '/v1/jarvis/status').body
  return {
    bus, db, port, reads: () => reads,
    close() { service.stop(); db.getDb().close(); rmSync(root, { recursive: true, force: true }) }
  }
}

function get(port, path) {
  let req
  const body = new Promise((resolve, reject) => {
    req = http.get({ port, host: '127.0.0.1', path, agent: false, headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
      let text = ''
      res.on('data', (chunk) => { text += chunk }).on('end', () => resolve(JSON.parse(text)))
    }).on('error', reject)
  })
  return { body, drop: () => req.destroy() }
}

/** Delays both directions, as a poor cellular link does. */
async function slowLink(target, ms) {
  const server = net.createServer((client) => {
    const upstream = net.connect(target, '127.0.0.1')
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      from.on('data', (chunk) => setTimeout(() => { if (!to.destroyed) to.write(chunk) }, ms))
      from.on('close', () => setTimeout(() => to.destroy(), ms)).on('error', () => to.destroy())
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, close: () => server.close() }
}

const out = []
/** Streams `deltas` chunks per round, split across `ids`, and reports the handler time and run reads per round. */
function measure(name, f, ids, deltas) {
  const stream = () => { for (let i = 0; i < deltas; i++) f.bus.emit('run:delta', { runId: ids[i % ids.length], text: 'word ' }) }
  const times = []
  let reads = 0
  for (let round = 0; round <= ROUNDS; round++) {
    // Each round is a fresh set of runs as far as the lookup is concerned.
    for (const id of ids) f.bus.emit('run:update', f.db.getRun(id))
    const before = f.reads()
    const start = performance.now()
    stream()
    if (round) times.push(performance.now() - start)
    reads = f.reads() - before
  }
  out.push({ scenario: name, chunks: deltas, 'ms/round': +median(times).toFixed(2), 'us/chunk': +(median(times) * 1000 / deltas).toFixed(2), 'run reads': reads })
}

const f = await fixture()
const add = (id, extra) => { f.db.insertRun(mkRun(id, extra)); return id }
measure('1 run, no chat', f, [add('solo')], 5_000)
measure('1 run, no chat, 200 KB prompt', f, [add('large', { prompt: 'p'.repeat(200_000) })], 5_000)
measure('20 sub-runs at once', f, Array.from({ length: 20 }, (_, i) => add(`sub-${i}`)), 20_000)
measure('1,500 runs at once (over the cache cap)', f, Array.from({ length: 1_500 }, (_, i) => add(`many-${i}`)), 15_000)
measure('control: run with a chat', f, [add('chat', { conversationKey: 'ui:chat' })], 5_000)

{
  // Whole-event cost: the SQLite insert is unchanged, so the lookup is a smaller share here.
  add('events')
  const times = []
  for (let round = 0; round <= ROUNDS; round++) {
    const start = performance.now()
    for (let i = 0; i < 1_000; i++) f.db.appendEvent('events', 'tool_call', { id: `t${i}`, name: 'Bash', input: { command: 'ls' } })
    if (round) times.push(performance.now() - start)
  }
  out.push({ scenario: 'stored events, insert included', chunks: 1_000, 'ms/round': +median(times).toFixed(2), 'us/chunk': +median(times).toFixed(2) })
}

{
  const link = await slowLink(f.port, 150)
  const path = '/v1/jarvis/thread?key=ui:chat'
  const { version } = await get(link.port, path).body
  const poll = get(link.port, `${path}&since=${version}`)
  let answered = false
  poll.body.then(() => { answered = true }, () => {})
  await new Promise((resolve) => setTimeout(resolve, 500))
  measure('phone waiting on a 300 ms link', f, [add('slow')], 5_000)
  await new Promise((resolve) => setTimeout(resolve, 700))
  if (answered) throw new Error('A run without a chat woke the phone')
  poll.drop()
  await new Promise((resolve) => setTimeout(resolve, 400))
  measure('after that phone drops', f, [add('dropped')], 5_000)
  const again = await get(link.port, path).body
  if (again.version !== version) throw new Error('A run without a chat changed the chat version')
  link.close()
}
f.close()

const huge = await fixture(100_000)
huge.db.insertRun(mkRun('huge'))
measure('100,000 stored runs', huge, ['huge'], 5_000)
huge.close()

console.log(`${REMOTE} on node ${process.version}`)
console.table(out)
