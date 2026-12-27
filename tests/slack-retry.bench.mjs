// Measures Slack gateway retry latency & wasted API calls under 429 Retry-After,
// permanent platform/4xx errors, slow networks, dropped connections, and concurrent channel bursts.
//   node tests/slack-retry.bench.mjs              real HTTP wall-clock + full-schedule scenarios
//   node tests/slack-retry.bench.mjs --only real  only real-clock HTTP server scenarios
import { createServer } from 'node:http'
import { EventEmitter } from 'node:events'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebClient, WebAPIPlatformError, WebAPIHTTPError, WebAPIRateLimitedError } from '@slack/web-api'
import { loadModule } from './load-module.mjs'

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}
const only = arg('only')

async function makeHarness(post, { realClient = false, interceptTimers = false } = {}) {
  const handlers = {}
  const kv = new Map()
  let inbound
  let eventNumber = 0
  let totalWaitMs = 0
  const waits = []
  let origSetTimeout = null

  class App {
    constructor(opts) {
      this.client = realClient
        ? new WebClient('xoxb-bench', {
            ...opts.clientOptions,
            slackApiUrl: post.url,
            logLevel: 'error'
          })
        : { chat: { postMessage: post } }
      this.client.auth = { test: async () => ({ user_id: 'UBOT', user: 'jarvis', team: 'bench' }) }
    }
    event(name, fn) { handlers[name] = fn }
    message(fn) { handlers.message = fn }
    async start() {}
    async stop() {}
  }

  const config = {
    gateways: {
      slack: { enabled: true, meetingChannels: [], replyInThread: true },
      imessage: { enabled: false }
    }
  }

  const mod = await loadModule('src/main/gateways/slack.ts', {
    '@slack/bolt': { App, LogLevel: { ERROR: 'error' } },
    '../config': { cfg: () => config },
    '../env': { readEnvFile: () => ({ SLACK_BOT_TOKEN: 'xoxb-bench', SLACK_APP_TOKEN: 'xapp-bench' }) },
    './commands': { handleInbound: async (msg) => { inbound = msg } },
    '../db': { audit() {}, kvGet: (k) => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    '../meetings': { archiveMeeting() {}, readMeetingNotes() {} },
    '../action-log': {
      actionContext: { getStore: () => '', run: (_id, fn) => fn() },
      recordSend: (_target, _text, fn) => fn()
    }
  })

  const gateway = mod.createSlack(() => {})
  const { deliver } = await loadModule('src/main/gateways/index.ts', {
    './slack': { createSlack: () => gateway },
    './imessage': { createIMessage: () => ({ name: 'imessage' }) },
    '../config': { cfg: () => config },
    '../bus': { bus: new EventEmitter() }
  })

  await gateway.start()

  if (interceptTimers) {
    origSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = (fn, delay = 0, ...args) => {
      waits.push(delay)
      totalWaitMs += delay
      return setImmediate(fn, ...args)
    }
  }

  return {
    gateway,
    waits,
    getTotalWaitMs: () => totalWaitMs,
    resetWaits: () => { waits.length = 0; totalWaitMs = 0 },
    send: (text, target = 'C123:100.1') => deliver('slack', target, text),
    reply: async (text, channel = 'C123') => {
      await handlers.app_mention({
        event: { user: 'U0123ABCD', channel, ts: `${100 + eventNumber++}.1`, text: 'hello' }
      })
      return inbound.reply(text)
    },
    close: async () => {
      if (origSetTimeout) globalThis.setTimeout = origSetTimeout
      await gateway.stop()
    }
  }
}

async function runRealHttpScenarios() {
  const results = []
  let mode = 'ok'
  let remainingFailures = 0
  let rttMs = 0
  let retryAfterSec = 1
  let calls = 0

  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    calls++
    if (rttMs > 0) await sleep(rttMs)
    if (mode === '429' && remainingFailures > 0) {
      remainingFailures--
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(retryAfterSec) })
      res.end(JSON.stringify({ ok: false, error: 'ratelimited' }))
      return
    }
    if (mode === 'permanent_channel') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'channel_not_found' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, ts: '200.1' }))
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const h = await makeHarness({ url: `http://127.0.0.1:${port}/api/` }, { realClient: true })

  try {
    // 1. Reply: 1x HTTP 429 (Retry-After: 1s)
    mode = '429'; remainingFailures = 1; rttMs = 0; retryAfterSec = 1; calls = 0
    let t0 = performance.now()
    await h.reply('hello')
    results.push({ scenario: 'real HTTP: reply 1x 429 (Retry-After 1s)', calls, wall_ms: Math.round(performance.now() - t0), outcome: 'ok' })

    // 2. Reply: 2x HTTP 429 (Retry-After: 1s)
    mode = '429'; remainingFailures = 2; rttMs = 0; retryAfterSec = 1; calls = 0
    t0 = performance.now()
    await h.reply('hello')
    results.push({ scenario: 'real HTTP: reply 2x 429 (Retry-After 1s)', calls, wall_ms: Math.round(performance.now() - t0), outcome: 'ok' })

    // 3. Proactive deliver(): 1x HTTP 429 (Retry-After: 1s)
    mode = '429'; remainingFailures = 1; rttMs = 0; retryAfterSec = 1; calls = 0
    t0 = performance.now()
    await h.send('hello')
    results.push({ scenario: 'real HTTP: proactive 1x 429 (Retry-After 1s)', calls, wall_ms: Math.round(performance.now() - t0), outcome: 'ok' })

    // 4. Slow network (300ms RTT) + 1x HTTP 429 (Retry-After: 1s)
    mode = '429'; remainingFailures = 1; rttMs = 300; retryAfterSec = 1; calls = 0
    t0 = performance.now()
    await h.reply('hello')
    results.push({ scenario: 'real HTTP: slow 300ms RTT + 1x 429 (1s)', calls, wall_ms: Math.round(performance.now() - t0), outcome: 'ok' })

    // 5. Dropped connection (server closes -> ECONNREFUSED -> server restarts before retry)
    mode = 'ok'; remainingFailures = 0; rttMs = 0; calls = 0
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await sleep(20)
    t0 = performance.now()
    const reopen = setTimeout(() => server.listen(port, '127.0.0.1'), 500)
    await h.reply('hello after drop')
    clearTimeout(reopen)
    results.push({ scenario: 'real HTTP: dropped conn (ECONNREFUSED -> recover)', calls, wall_ms: Math.round(performance.now() - t0), outcome: 'ok' })
  } finally {
    await h.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  return results
}

async function runFullScheduleScenarios() {
  const results = []
  let handler = async () => ({ ok: true, ts: '200.1' })
  let calls = 0
  const h = await makeHarness(async (args) => {
    calls++
    return handler(args)
  }, { interceptTimers: true })

  const measure = async (scenario, fn) => {
    calls = 0
    h.resetWaits()
    let outcome = 'ok'
    try {
      await fn()
    } catch (err) {
      outcome = err?.data?.error ?? err?.code ?? err?.message ?? 'error'
    }
    results.push({
      scenario,
      calls,
      scheduled_wait_ms: h.getTotalWaitMs(),
      waits: h.waits.join(','),
      outcome
    })
  }

  try {
    // 429 depth 1..4 on reply
    for (const n of [1, 2, 3, 4]) {
      let left = n
      handler = async () => {
        if (left-- > 0) throw new WebAPIRateLimitedError(1)
        return { ok: true, ts: '200.1' }
      }
      await measure(`reply: ${n}x 429 (Retry-After 1s)`, () => h.reply('hi'))
    }

    // Exhausted 429 on reply (5 attempts)
    handler = async () => { throw new WebAPIRateLimitedError(1) }
    await measure('reply: exhausted 5x 429 (Retry-After 1s)', () => h.reply('hi'))

    // 429 depth 1, 2, 5 + exhausted on proactive deliver()
    for (const n of [1, 2, 5]) {
      let left = n
      handler = async () => {
        if (left-- > 0) throw new WebAPIRateLimitedError(1)
        return { ok: true, ts: '200.1' }
      }
      await measure(`proactive: ${n}x 429 (Retry-After 1s)`, () => h.send('hi'))
    }
    handler = async () => { throw new WebAPIRateLimitedError(1) }
    await measure('proactive: exhausted 6x 429 (Retry-After 1s)', () => h.send('hi'))

    // Permanent platform & HTTP 4xx errors
    handler = async () => { throw new WebAPIPlatformError({ ok: false, error: 'channel_not_found' }) }
    await measure('reply: permanent channel_not_found', () => h.reply('hi'))
    await measure('proactive: permanent channel_not_found', () => h.send('hi'))

    handler = async () => { throw new WebAPIPlatformError({ ok: false, error: 'not_in_channel' }) }
    await measure('reply: permanent not_in_channel', () => h.reply('hi'))

    handler = async () => { throw new WebAPIHTTPError(403, 'Forbidden', {}) }
    await measure('reply: permanent HTTP 403', () => h.reply('hi'))

    // Huge account: 50 concurrent proactive deliveries (25x 2x-429, 15x permanent channel_not_found, 10x ok)
    const perChannel = new Map()
    for (let i = 0; i < 25; i++) perChannel.set(`C_RL_${i}`, { type: '429', left: 2 })
    for (let i = 0; i < 15; i++) perChannel.set(`C_PERM_${i}`, { type: 'perm' })
    for (let i = 0; i < 10; i++) perChannel.set(`C_OK_${i}`, { type: 'ok' })
    handler = async (args) => {
      const st = perChannel.get(args.channel)
      if (st?.type === '429' && st.left-- > 0) throw new WebAPIRateLimitedError(1)
      if (st?.type === 'perm') throw new WebAPIPlatformError({ ok: false, error: 'channel_not_found' })
      return { ok: true, ts: '200.1' }
    }
    calls = 0
    h.resetWaits()
    const settled = await Promise.allSettled([...perChannel.keys()].map((ch) => h.send('broadcast', `${ch}:100.1`)))
    const okCount = settled.filter((r) => r.status === 'fulfilled').length
    const failCount = settled.filter((r) => r.status === 'rejected').length
    results.push({
      scenario: 'huge account: 50 channels (25x 2x429, 15x perm, 10x ok)',
      calls,
      scheduled_wait_ms: h.getTotalWaitMs(),
      waits: `ok=${okCount} fail=${failCount}`,
      outcome: `${okCount}/${perChannel.size} ok`
    })
  } finally {
    await h.close()
  }
  return results
}

if (!only || only === 'real') {
  console.log('\n=== Real HTTP Server Wall-Clock Benchmarks ===')
  console.table(await runRealHttpScenarios())
}
if (!only || only === 'schedule') {
  console.log('\n=== Full Retry Schedule Benchmarks (exact calls & scheduled wait ms) ===')
  console.table(await runFullScheduleScenarios())
}
