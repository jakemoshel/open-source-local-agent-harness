#!/usr/bin/env node
/**
 * Benchmark for GET /v1/jarvis/thread (iPhone app long-poll).
 *
 * Reproduces live-streaming poll cost across 1k, 10k, and 100k events on a 40-run
 * thread (39 finished + 1 active streaming run), plus wire size and throttled
 * slow-network transfer (1 Mbps / 80 ms RTT and 100 kbps / 150 ms RTT).
 *
 * Usage:
 *   node tests/remote-thread.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/remote-thread.bench.mjs
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import zlib from 'node:zlib'
import { loadModule } from './load-module.mjs'

const CONV_KEY = 'ui:bench-thread'
const RUN_COUNT = 40
const TOKEN = 'a'.repeat(40)

function median(xs) {
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}

function p95(xs) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
}

function seedDb(db, totalEvents) {
  const perRun = Math.max(10, Math.floor(totalEvents / RUN_COUNT))
  const raw = db.getDb()
  const baseTs = Date.now() - 3_600_000
  const largeToolOut = 'line of command output and source file contents for jarvis harness\n'.repeat(45) // ~3 KB
  const largeThinking = 'Analyzing repository state, checking tool outputs, and planning the next step carefully. '.repeat(14) // ~1.2 KB
  const insertRun = raw.prepare(
    `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )
  const insertEvent = raw.prepare(
    `INSERT INTO events (run_id, seq, ts, type, data) VALUES (?,?,?,?,?)`
  )

  raw.transaction(() => {
    for (let r = 0; r < RUN_COUNT; r++) {
      const id = `run-${String(r).padStart(3, '0')}`
      const active = r === RUN_COUNT - 1
      const createdAt = baseTs + r * 60_000
      const finishedAt = active ? null : createdAt + 45_000
      insertRun.run(
        id, `Turn ${r}`, 'claude', 'claude-sonnet-4-6',
        active ? 'running' : 'succeeded',
        'ui', null, CONV_KEY, '/tmp/proj', `Prompt for turn ${r}`,
        'sess-1', null, active ? null : `Completed turn ${r}`, null, null,
        createdAt, createdAt + 100, finishedAt
      )
      let seq = 0
      const add = (type, data) => insertEvent.run(id, ++seq, createdAt + seq * 10, type, JSON.stringify(data))
      add('user', { text: `Please inspect module ${r} and summarize any issues you find.` })
      const cycles = Math.max(1, Math.floor((perRun - 3) / 6))
      for (let c = 0; c < cycles; c++) {
        const tid = `t-${r}-${c}`
        add('thinking', { text: `${largeThinking} [r=${r},c=${c}]` })
        add('tool_call', { id: tid, name: c % 2 === 0 ? 'Bash' : 'Read', input: c % 2 === 0 ? { command: `rg -n "pattern_${c}" src/main/` } : { file_path: `/Users/tester/proj/src/main/mod_${c}.ts` } })
        add('tool_result', { id: tid, output: `${largeToolOut}\n[run=${r} call=${c}]`, isError: c % 17 === 16 })
        add('usage', { inputTokens: 12000 + c * 500, outputTokens: 350, cachedInputTokens: 9000 })
        if (c % 5 === 0) add('text', { text: `Checked step ${c} in turn ${r}; found ${c + 1} relevant references in the main process.` })
        else add('status', { state: 'working', step: c })
      }
      if (r % 10 === 0) {
        add('approval', { approvalId: `ap-${r}`, tool: 'Bash', input: { command: `git status` }, status: 'pending' })
        add('approval', { approvalId: `ap-${r}`, tool: 'Bash', status: 'approved' })
      }
      add('text', { text: `Summary for turn ${r}: all checks completed and verified.` })
    }
  })()
  return { activeRunId: `run-${String(RUN_COUNT - 1).padStart(3, '0')}` }
}

/**
 * TCP throttling proxy: delays each direction by rttMs/2 and paces server->client
 * bytes at bytesPerSec (simulating a cellular link without requiring root/tc).
 */
async function startThrottleProxy(targetPort, { mbps, rttMs }) {
  const bytesPerSec = (mbps * 1_000_000) / 8
  const halfRtt = rttMs / 2
  const chunkSize = Math.max(1024, Math.min(16384, Math.floor(bytesPerSec / 50)))

  const server = net.createServer((clientSock) => {
    const upstream = net.connect(targetPort, '127.0.0.1')
    clientSock.on('error', () => upstream.destroy())
    upstream.on('error', () => clientSock.destroy())

    // Client -> Server: apply half-RTT delay
    clientSock.on('data', (chunk) => {
      setTimeout(() => { if (!upstream.destroyed) upstream.write(chunk) }, halfRtt)
    })
    clientSock.on('end', () => setTimeout(() => upstream.end(), halfRtt))

    // Server -> Client: apply half-RTT + bandwidth pacing
    let nextSendAt = 0
    upstream.on('data', (buf) => {
      for (let off = 0; off < buf.length; off += chunkSize) {
        const slice = buf.subarray(off, Math.min(buf.length, off + chunkSize))
        const now = performance.now()
        const startAt = Math.max(now + halfRtt, nextSendAt)
        const txMs = (slice.length / bytesPerSec) * 1000
        nextSendAt = startAt + txMs
        const delay = Math.max(0, startAt - now)
        setTimeout(() => { if (!clientSock.destroyed) clientSock.write(slice) }, delay)
      }
    })
    upstream.on('end', () => {
      const delay = Math.max(halfRtt, nextSendAt - performance.now())
      setTimeout(() => { if (!clientSock.destroyed) clientSock.end() }, delay)
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, close: () => new Promise((r) => server.close(r)) }
}

function httpGetRaw(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now()
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers: { Authorization: `Bearer ${TOKEN}`, ...headers } }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const ms = performance.now() - t0
        const raw = Buffer.concat(chunks)
        const encoding = res.headers['content-encoding'] ?? 'identity'
        const body = encoding === 'gzip' ? zlib.gunzipSync(raw) : raw
        resolve({ status: res.statusCode, ms, wireBytes: raw.length, rawBytes: body.length, encoding, json: JSON.parse(body.toString('utf8')) })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

async function benchScale(totalEvents, { iterations = 15, slowNet = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), `jarvis-thread-bench-${totalEvents}-`))
  const dbPath = join(root, 'harness.db')
  const phoneHome = join(root, 'phone')
  const bus = new EventEmitter()

  const db = await loadModule('src/main/db.ts', {
    './bus': { bus },
    './paths': { paths: { home: root, db: dbPath } },
    './meeting-privacy': { persistedMeetingEvent: (_t, d) => d }
  })
  db.openDb()
  const { activeRunId } = seedDb(db, totalEvents)
  const actualEvents = db.getDb().prepare('SELECT COUNT(*) c FROM events').get().c

  const { UsageError } = await loadModule('src/main/errors.ts')
  const { remote } = await loadModule('src/main/remote.ts', {
    './bus': { bus },
    './db': db,
    './gateways': { gatewayStatuses: () => [] },
    './gateways/commands': { currentThread: (k) => k },
    './ops': { invoke: async (op, args) => op === 'runs_list' ? db.listRuns(args) : [] },
    './errors': { UsageError }
  })

  const { PhoneService } = await loadModule('src/main/phone-service.ts')
  const { write, digest } = await loadModule('src/main/phone-storage.ts')
  write(join(phoneHome, 'tokens.json'), { owner: digest(TOKEN) })
  const service = new PhoneService({ home: phoneHome, remote })
  await service.start(0)
  const port = service.server.address().port

  const url = new URL(`http://127.0.0.1:${port}/v1/jarvis/thread?key=${encodeURIComponent(CONV_KEY)}`)

  try {
    // 1. Cold poll (first request)
    const tCold = performance.now()
    const coldRes = await remote('GET', url, async () => ({}), new AbortController().signal)
    const coldMs = performance.now() - tCold

    // 2. Warm live-streaming polls (each preceded by a run:delta on the active run)
    const samples = []
    for (let i = 0; i < iterations; i++) {
      bus.emit('run:delta', { runId: activeRunId, text: ` word${i}` })
      const t0 = performance.now()
      await remote('GET', url, async () => ({}), new AbortController().signal)
      samples.push(performance.now() - t0)
    }

    // 3. HTTP over PhoneService: with and without Accept-Encoding: gzip
    const httpGzip = await httpGetRaw(port, `/v1/jarvis/thread?key=${encodeURIComponent(CONV_KEY)}`, { 'Accept-Encoding': 'gzip' })
    const httpPlain = await httpGetRaw(port, `/v1/jarvis/thread?key=${encodeURIComponent(CONV_KEY)}`, { 'Accept-Encoding': 'identity' })

    const out = {
      scale: totalEvents,
      actualEvents,
      runs: coldRes.runs.length,
      coldServerMs: Number(coldMs.toFixed(2)),
      warmMedianMs: Number(median(samples).toFixed(2)),
      warmP95Ms: Number(p95(samples).toFixed(2)),
      wireBytesPlain: httpPlain.wireBytes,
      wireBytesGzip: httpGzip.wireBytes,
      encodingWithAcceptGzip: httpGzip.encoding,
      httpLocalGzipMs: Number(httpGzip.ms.toFixed(2))
    }

    // 4. Slow network (throttling proxy)
    if (slowNet) {
      const p1m = await startThrottleProxy(port, { mbps: 1.0, rttMs: 80 })
      const r1m = await httpGetRaw(p1m.port, `/v1/jarvis/thread?key=${encodeURIComponent(CONV_KEY)}`, { 'Accept-Encoding': 'gzip' })
      await p1m.close()

      const p100k = await startThrottleProxy(port, { mbps: 0.1, rttMs: 150 })
      const r100k = await httpGetRaw(p100k.port, `/v1/jarvis/thread?key=${encodeURIComponent(CONV_KEY)}`, { 'Accept-Encoding': 'gzip' })
      await p100k.close()

      out.slow1Mbps80msMs = Number(r1m.ms.toFixed(1))
      out.slow100kbps150msMs = Number(r100k.ms.toFixed(1))
    }

    return out
  } finally {
    service.stop()
    db.getDb().close()
    rmSync(root, { recursive: true, force: true })
  }
}

const results = []
results.push(await benchScale(1_000, { iterations: 25 }))
results.push(await benchScale(10_000, { iterations: 15, slowNet: true }))
results.push(await benchScale(100_000, { iterations: 5 }))

console.log(JSON.stringify({ results }, null, 2))
