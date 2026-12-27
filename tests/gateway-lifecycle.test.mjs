process.env.JARVIS_OWNER_PHONE ??= '+15551234567'
process.env.JARVIS_OWNER_SLACK ??= 'U0123ABCD'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { WebClient } from '@slack/web-api'
import { loadModule, deferred, tick } from './load-module.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function commandsFixture({ waitForRun } = {}) {
  const values = new Map()
  let runSeq = 0
  const mod = await loadModule('src/main/gateways/commands.ts', {
    '../accountability': { handleAccountabilityCommand: () => null },
    './reply-file': { writeReplyFile: () => ({ path: '/tmp/reply.md', name: 'reply.md' }) },
    '../maintenance': { holdCompletion: () => () => {} },
    '../updater': { applyUpdate() {} },
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: 0 } }) },
    '../db': {
      recordReplyLatency() {},
      listRuns: () => [],
      getConversation() {},
      kvGet: (k) => values.get(k) ?? null,
      kvSet: (k, v) => values.set(k, v)
    },
    '../chat-terminal': { parseTerminalCommand: () => null, runTerminalCommand: async () => '' },
    '../provider-login': {
      waitingForClaudeCode: () => false, normalizeLoginCode() {}, cancelLogin() {},
      loginInstructions() {}, loginListening() {}, loginResultText() {}, startLogin() {}, submitLoginCode() {}
    },
    '../model-commands': {
      parseModelCommand: () => null, runModelCommand: async () => '', chatModel: () => null,
      splitModelPrefix: async () => null,
      applyModelCommand: async () => ({ text: '', switched: false })
    },
    '../runs': {
      cancelRun() {},
      sendMessage: async () => ({ run: { id: `r${++runSeq}` }, steered: false }),
      waitForRun: waitForRun ?? (async (id) => ({ id, status: 'succeeded', result: 'hello back', trigger: 'slack' }))
    }
  })
  return mod
}

async function slackFixture({ startGate, reactionsAdd, reactionsRemove, webApi } = {}) {
  const kv = new Map()
  const options = []
  const clients = []
  const handlers = {}
  let inbound
  class App {
    constructor(opts) {
      options.push(opts)
      this.client = {
        auth: { test: async () => ({ user_id: 'UBOT', user: 'jarvis', team: 'T1' }) },
        chat: { postMessage: async (args) => ({ ok: true, ts: '10.1', args }) },
        reactions: {
          add: reactionsAdd ?? (async () => ({ ok: true })),
          remove: reactionsRemove ?? (async () => ({ ok: true }))
        }
      }
      clients.push(this.client)
    }
    event(name, fn) { handlers[name] = fn }
    message(fn) { handlers.message = fn }
    async start() {
      if (startGate) await startGate()
    }
    async stop() {}
  }
  const config = { gateways: { slack: { enabled: true, meetingChannels: [], replyInThread: true }, imessage: { enabled: false } } }
  const mod = await loadModule('src/main/gateways/slack.ts', {
    '@slack/bolt': { App, LogLevel: { ERROR: 'error' }, ...(webApi ? { webApi } : {}) },
    '../config': { cfg: () => config },
    '../env': { readEnvFile: () => ({ SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test' }) },
    './commands': { handleInbound: async (msg) => { inbound = msg } },
    '../db': { audit() {}, kvGet: (k) => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    '../meetings': { archiveMeeting() {}, readMeetingNotes() {} }
  })
  const gateway = mod.createSlack(() => {})
  return { gateway, config, options, clients, handlers, kv, inbound: () => inbound }
}

test('onStart and onDone do not block waitForRun or reply delivery', async () => {
  const mod = await commandsFixture()
  const startGate = deferred()
  const doneGate = deferred()
  const replies = []
  const t0 = performance.now()
  await mod.handleInbound({
    key: 'slack:C1',
    text: 'hi',
    trigger: 'slack',
    triggerRef: 'C1:1.1',
    onStart: () => startGate.promise,
    onDone: () => doneGate.promise,
    reply: async (text) => { replies.push(text) }
  })
  const elapsed = performance.now() - t0
  assert.deepEqual(replies, ['hello back'])
  assert.ok(elapsed < 500, `expected non-blocking reply delivery, took ${elapsed.toFixed(1)}ms`)
  startGate.resolve()
  doneGate.resolve()
  await tick()
})

test('onDone waits for an in-flight onStart to finish so indicator removal never races ahead of add', async () => {
  const mod = await commandsFixture()
  const events = []
  const startGate = deferred()
  const doneFinished = deferred()

  await mod.handleInbound({
    key: 'slack:C2',
    text: 'fast run',
    trigger: 'slack',
    triggerRef: 'C2:1.1',
    onStart: async () => {
      events.push('onStart:begin')
      await startGate.promise
      events.push('onStart:end')
    },
    onDone: async () => {
      events.push('onDone:begin')
      events.push('onDone:end')
      doneFinished.resolve()
    },
    reply: async () => {
      events.push('reply:sent')
    }
  })

  // Reply is already delivered while onStart is still in flight; onDone has NOT started yet.
  await tick()
  assert.deepEqual(events, ['onStart:begin', 'reply:sent'])

  startGate.resolve()
  await doneFinished.promise
  assert.deepEqual(events, ['onStart:begin', 'reply:sent', 'onStart:end', 'onDone:begin', 'onDone:end'])
})

test('if onStart times out and later succeeds, onDone runs again to clean up the late indicator', async (t) => {
  const mod = await commandsFixture()
  const errors = []
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')))

  // Intercept the 5000ms indicator timeout so the test runs instantaneously.
  let triggerStartTimeout
  const realSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    if (delay === 5000 && !triggerStartTimeout) {
      triggerStartTimeout = () => fn(...args)
      return { unref() {} }
    }
    return realSetTimeout(fn, delay, ...args)
  })

  const startGate = deferred()
  let doneCalls = 0
  const secondDone = deferred()

  await mod.handleInbound({
    key: 'slack:C3',
    text: 'timed out start',
    trigger: 'slack',
    triggerRef: 'C3:1.1',
    onStart: () => startGate.promise,
    onDone: async () => {
      doneCalls++
      if (doneCalls === 2) secondDone.resolve()
    },
    reply: async () => {}
  })

  assert.equal(doneCalls, 0, 'onDone waits for onStart before timeout')
  assert.ok(triggerStartTimeout, 'indicator timeout timer should be armed')

  triggerStartTimeout()
  await tick(); await tick()
  assert.equal(doneCalls, 1, 'onDone runs when onStart times out')
  assert.ok(errors.some((e) => e.includes('gateway onStart timed out')), 'timeout is logged')

  // Now the stalled onStart finally resolves late -> onDone must run again to clean up.
  startGate.resolve()
  await secondDone.promise
  assert.equal(doneCalls, 2)
})

test('errors and synchronous throws in onStart and onDone are caught and logged without breaking replies', async (t) => {
  const mod = await commandsFixture()
  const errors = []
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')))

  const replies = []
  const doneCalled = deferred()

  await mod.handleInbound({
    key: 'slack:C4',
    text: 'err test',
    trigger: 'slack',
    triggerRef: 'C4:1.1',
    onStart: () => { throw new Error('sync start boom') },
    onDone: async () => {
      doneCalled.resolve()
      throw new Error('async done boom')
    },
    reply: async (text) => { replies.push(text) }
  })

  await doneCalled.promise
  await tick(); await tick()
  assert.deepEqual(replies, ['hello back'])
  assert.ok(errors.some((e) => e.includes('gateway onStart failed') && e.includes('sync start boom')))
  assert.ok(errors.some((e) => e.includes('gateway onDone failed') && e.includes('async done boom')))
})

test('onDone still runs non-blocking when onStart is omitted or when waitForRun fails', async () => {
  const mod = await commandsFixture({ waitForRun: async () => { throw new Error('model crashed') } })
  const replies = []
  const doneRan = deferred()

  await mod.handleInbound({
    key: 'slack:C5',
    text: 'fail run',
    trigger: 'slack',
    triggerRef: 'C5:1.1',
    onDone: async () => { doneRan.resolve() },
    reply: async (text) => { replies.push(text) }
  })

  await doneRan.promise
  assert.equal(replies.length, 1)
  assert.match(replies[0], /couldn’t finish that run/i)
})

test('Slack configures an explicit WebClient timeout and aborts stalled/dropped HTTP connections', async (t) => {
  const f = await slackFixture()
  await f.gateway.start()
  t.after(() => f.gateway.stop())

  const clientOpts = f.options[0].clientOptions
  assert.equal(clientOpts.retryConfig.retries, 0)
  assert.equal(clientOpts.rejectRateLimitedCalls, true)
  assert.ok(clientOpts.timeout >= 15_000 && clientOpts.timeout <= 30_000, `expected 15-30s timeout, got ${clientOpts.timeout}`)

  // Real stalled HTTP server: accepts TCP, never sends response headers.
  const stalledServer = createServer((_req, _res) => {})
  await new Promise((resolve) => stalledServer.listen(0, '127.0.0.1', resolve))
  t.after(() => { stalledServer.closeAllConnections?.(); stalledServer.close() })
  const stalledClient = new WebClient('xoxb-test', {
    slackApiUrl: `http://127.0.0.1:${stalledServer.address().port}/api/`,
    retryConfig: { retries: 0 },
    logLevel: 'error',
    timeout: 150
  })
  const t0 = performance.now()
  await assert.rejects(stalledClient.chat.postMessage({ channel: 'C1', text: 'hi' }))
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 1000, `stalled WebClient request should abort promptly, took ${elapsed.toFixed(1)}ms`)

  // Dropped TCP connection: server immediately destroys socket.
  const dropServer = createServer((req) => { req.socket.destroy() })
  await new Promise((resolve) => dropServer.listen(0, '127.0.0.1', resolve))
  t.after(() => { dropServer.closeAllConnections?.(); dropServer.close() })
  const dropClient = new WebClient('xoxb-test', {
    slackApiUrl: `http://127.0.0.1:${dropServer.address().port}/api/`,
    retryConfig: { retries: 0 },
    logLevel: 'error',
    timeout: 150
  })
  await assert.rejects(dropClient.chat.postMessage({ channel: 'C1', text: 'hi' }))
})

test('Slack liveClient wakes up immediately on reconnect instead of polling every 2s', async (t) => {
  const gate = deferred()
  const f = await slackFixture({ startGate: () => gate.promise })
  t.after(() => f.gateway.stop())

  const starting = f.gateway.start()
  const t0 = performance.now()
  const sends = Array.from({ length: 20 }, (_, i) => f.gateway.send('C123:1.1', `msg ${i}`))
  await sleep(80)
  gate.resolve()
  await Promise.all(sends)
  await starting
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 500, `expected event-driven wake-up (~80ms), took ${elapsed.toFixed(1)}ms`)
})

test('Slack liveClient fails fast when gateway is disabled while waiting', async (t) => {
  const gate = deferred()
  const f = await slackFixture({ startGate: () => gate.promise })
  t.after(() => { gate.resolve(); return f.gateway.stop() })

  const starting = f.gateway.start()
  const t0 = performance.now()
  const pending = f.gateway.send('C123:1.1', 'hi')
  await sleep(40)
  f.config.gateways.slack.enabled = false
  await f.gateway.stop()
  await assert.rejects(pending, /not connected/i)
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 500, `expected fast rejection on disable, took ${elapsed.toFixed(1)}ms`)
  gate.resolve()
  await starting
})

test('Slack onStart/onDone propagate errors so commands.ts can log them', async (t) => {
  const f = await slackFixture({
    reactionsAdd: async () => { throw new Error('missing_scope') },
    reactionsRemove: async () => { throw new Error('no_reaction') }
  })
  await f.gateway.start()
  t.after(() => f.gateway.stop())

  await f.handlers.app_mention({ event: { user: 'U0123ABCD', channel: 'C123', ts: '100.1', text: 'hello' } })
  const inbound = f.inbound()
  await assert.rejects(inbound.onStart(), /missing_scope/)
  await assert.rejects(inbound.onDone(), /no_reaction/)
})

test('Slack file uploads use a separate client without the 20s timeout so a slow 25s+ upload still succeeds', async (t) => {
  const uploadDelayMs = 25_100
  const uploadClientOpts = []
  let serverPort = 0

  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/api/files.getUploadURLExternal') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, upload_url: `http://127.0.0.1:${serverPort}/upload`, file_id: 'F_SLOW' }))
      } else if (req.url === '/upload') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end('OK')
        }, uploadDelayMs)
      } else if (req.url === '/api/files.completeUploadExternal') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          files: [{ id: 'F_SLOW', shares: { public: { C123: [{ ts: '300.1' }] } } }]
        }))
      } else {
        res.writeHead(404)
        res.end()
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  serverPort = server.address().port
  t.after(() => { server.closeAllConnections?.(); server.close() })

  class LocalUploadWebClient extends WebClient {
    constructor(token, opts) {
      uploadClientOpts.push(opts)
      super(token, { ...opts, slackApiUrl: `http://127.0.0.1:${serverPort}/api/` })
    }
  }

  const f = await slackFixture({ webApi: { WebClient: LocalUploadWebClient } })
  await f.gateway.start()
  t.after(() => f.gateway.stop())

  assert.equal(f.options[0].clientOptions.timeout, 20_000, 'small Web API calls keep the 20s timeout')
  assert.equal(uploadClientOpts.length, 1, 'separate upload WebClient is created')
  assert.equal(uploadClientOpts[0].timeout, 0, 'upload WebClient is exempt from the 20s timeout')
  assert.equal(uploadClientOpts[0].retryConfig.retries, 0)
  assert.equal(uploadClientOpts[0].rejectRateLimitedCalls, true)

  const dir = mkdtempSync(join(tmpdir(), 'jarvis-slack-upload-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filePath = join(dir, 'reply.md')
  writeFileSync(filePath, 'long reply content\n'.repeat(200))

  let accepted = false
  const t0 = performance.now()
  await f.gateway.replies('C123:100.1').replyFile(filePath, 'reply.md', 'slack:C123:100.1', () => { accepted = true })
  const elapsed = performance.now() - t0

  assert.equal(accepted, true, 'slow upload must invoke accepted callback')
  assert.ok(elapsed >= 25_000, `expected upload to take >= 25s, took ${elapsed.toFixed(1)}ms`)
  assert.equal(f.kv.get('chat:reply-routes:slack:C123')?.[0]?.id, '300.1')
})

test('confirmed Slack file upload still succeeds and records routing if gateway is disabled mid-upload', async (t) => {
  let f
  class MidUploadDisableClient {
    files = {
      uploadV2: async ({ file }) => {
        for await (const _ of file) { /* drain stream cleanly */ }
        f.config.gateways.slack.enabled = false
        await f.gateway.stop()
        return { files: [{ files: [{ id: 'F_DIS', shares: { public: { C123: [{ ts: '400.1' }] } } }] }] }
      }
    }
  }
  f = await slackFixture({ webApi: { WebClient: MidUploadDisableClient } })
  await f.gateway.start()
  t.after(() => f.gateway.stop())

  const dir = mkdtempSync(join(tmpdir(), 'jarvis-slack-upload-dis-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filePath = join(dir, 'reply.md')
  writeFileSync(filePath, 'hello')

  let accepted = false
  await f.gateway.replies('C123:100.1').replyFile(filePath, 'reply.md', 'slack:C123:100.1', () => { accepted = true })
  assert.equal(accepted, true)
  assert.equal(f.kv.get('chat:reply-routes:slack:C123')?.[0]?.id, '400.1')
})
