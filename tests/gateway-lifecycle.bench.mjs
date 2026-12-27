import { createServer } from 'node:http'
import { performance } from 'node:perf_hooks'
import { WebClient } from '@slack/web-api'
import { loadModule } from './load-module.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const unrefSleep = (ms) => new Promise((r) => setTimeout(r, ms).unref())

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

async function createCommandsHarness({ runDelayMs = 0 } = {}) {
  const values = new Map()
  let runSeq = 0
  let lastRunFinishedAt = 0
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
      waitForRun: async () => {
        if (runDelayMs > 0) await sleep(runDelayMs)
        lastRunFinishedAt = performance.now()
        return { id: `r${runSeq}`, status: 'succeeded', result: 'ok', trigger: 'slack' }
      }
    }
  })
  return { mod, getLastRunFinishedAt: () => lastRunFinishedAt }
}

async function measurePostRun({ reps, onStartMs, onDoneMs, replyMs, runDelayMs = 0, trigger = 'slack' }) {
  const { mod, getLastRunFinishedAt } = await createCommandsHarness({ runDelayMs })
  const postRunSamples = []
  const totalSamples = []
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now()
    let replyDoneAt = 0
    await mod.handleInbound({
      key: `${trigger}:C${i}`,
      text: `ping ${i}`,
      trigger,
      triggerRef: `C${i}:${i}.1`,
      onStart: () => unrefSleep(onStartMs),
      onDone: () => unrefSleep(onDoneMs),
      reply: async () => {
        await sleep(replyMs)
        replyDoneAt = performance.now()
      }
    })
    postRunSamples.push(replyDoneAt - getLastRunFinishedAt())
    totalSamples.push(replyDoneAt - t0 - runDelayMs)
  }
  return {
    postRunMedianMs: Number(median(postRunSamples).toFixed(2)),
    totalOverheadMedianMs: Number(median(totalSamples).toFixed(2))
  }
}

async function createSlackHarness({ startDelayMs = 0 } = {}) {
  const kv = new Map()
  const capturedOpts = []
  class App {
    constructor(opts) {
      capturedOpts.push(opts)
      this.client = {
        auth: { test: async () => ({ user_id: 'UBOT', user: 'jarvis', team: 'T1' }) },
        chat: { postMessage: async () => ({ ok: true, ts: '1.1' }) },
        reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) }
      }
    }
    event() {}
    message() {}
    async start() {
      if (startDelayMs > 0) await sleep(startDelayMs)
    }
    async stop() {}
  }
  const config = { gateways: { slack: { enabled: true, meetingChannels: [], replyInThread: true }, imessage: { enabled: false } } }
  const mod = await loadModule('src/main/gateways/slack.ts', {
    '@slack/bolt': { App, LogLevel: { ERROR: 'error' } },
    '../config': { cfg: () => config },
    '../env': { readEnvFile: () => ({ SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test' }) },
    './commands': { handleInbound: async () => {} },
    '../db': { audit() {}, kvGet: (k) => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    '../meetings': { archiveMeeting() {}, readMeetingNotes() {} }
  })
  const gw = mod.createSlack(() => {})
  return { gw, capturedOpts }
}

async function measureLiveClientReconnect({ reps = 3, reconnectMs = 100, concurrency = 1 }) {
  const samples = []
  for (let i = 0; i < reps; i++) {
    const { gw } = await createSlackHarness({ startDelayMs: reconnectMs })
    const startPromise = gw.start()
    const t0 = performance.now()
    await Promise.all(Array.from({ length: concurrency }, (_, j) => gw.send('C123:1.1', `msg ${j}`)))
    samples.push(performance.now() - t0)
    await startPromise
    await gw.stop()
  }
  return Number(median(samples).toFixed(2))
}

async function measureConcurrentStalledIndicators({ chats = 50, stallMs = 500, replyMs = 20 }) {
  const { mod } = await createCommandsHarness({ runDelayMs: 5 })
  const t0 = performance.now()
  await Promise.all(Array.from({ length: chats }, (_, i) =>
    mod.handleInbound({
      key: `slack:C_CONC_${i}`,
      text: `hello ${i}`,
      trigger: 'slack',
      triggerRef: `C_CONC_${i}:${i}.1`,
      onStart: () => unrefSleep(stallMs),
      onDone: () => unrefSleep(stallMs),
      reply: () => sleep(replyMs)
    })
  ))
  return Number((performance.now() - t0).toFixed(2))
}

async function measureWebClientTimeout() {
  const { gw, capturedOpts } = await createSlackHarness()
  await gw.start()
  const configuredTimeout = capturedOpts[0]?.clientOptions?.timeout ?? 0
  await gw.stop()

  // Also test against a real stalled local HTTP server (accepts connection, never sends headers).
  const server = createServer((_req, _res) => { /* intentionally stall */ })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  let stalledProbeMs
  let abortedByClient = false
  try {
    // Use real WebClient with the configured timeout (or 0 if unconfigured); cap probe at 1500ms if timeout === 0.
    const probeTimeout = configuredTimeout > 0 ? Math.min(configuredTimeout, 1500) : 0
    const client = new WebClient('xoxb-test', {
      slackApiUrl: `http://127.0.0.1:${port}/api/`,
      retryConfig: { retries: 0 },
      logLevel: 'error',
      ...(probeTimeout > 0 ? { timeout: probeTimeout } : {})
    })
    const t0 = performance.now()
    const cap = sleep(1600).then(() => 'capped')
    const outcome = await Promise.race([
      client.chat.postMessage({ channel: 'C1', text: 'hi' }).then(() => 'ok', (err) => ({ err })),
      cap
    ])
    stalledProbeMs = Number((performance.now() - t0).toFixed(2))
    abortedByClient = outcome !== 'capped'
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
  return {
    configuredTimeoutMs: configuredTimeout,
    effectiveDefaultMs: configuredTimeout > 0 ? configuredTimeout : 300_000,
    abortedByClient,
    stalledProbeMs
  }
}

const slack50 = await measurePostRun({ reps: 5, onStartMs: 50, onDoneMs: 50, replyMs: 50, runDelayMs: 60 })
const slack300 = await measurePostRun({ reps: 3, onStartMs: 300, onDoneMs: 300, replyMs: 300, runDelayMs: 320 })
const slackStallDone = await measurePostRun({ reps: 1, onStartMs: 50, onDoneMs: 5000, replyMs: 50, runDelayMs: 60 })
const bbStallDone = await measurePostRun({ reps: 1, onStartMs: 10, onDoneMs: 5000, replyMs: 10, runDelayMs: 20, trigger: 'imessage' })
const slackStallStart = await measurePostRun({ reps: 1, onStartMs: 5000, onDoneMs: 50, replyMs: 50, runDelayMs: 20 })
const liveReconnect1 = await measureLiveClientReconnect({ reps: 3, reconnectMs: 100, concurrency: 1 })
const liveReconnect50 = await measureLiveClientReconnect({ reps: 2, reconnectMs: 100, concurrency: 50 })
const concurrent50 = await measureConcurrentStalledIndicators({ chats: 50, stallMs: 500, replyMs: 20 })
const webClientTimeout = await measureWebClientTimeout()

console.log(JSON.stringify({
  slack_50ms_rtt: slack50,
  slack_300ms_rtt: slack300,
  slack_stalled_onDone_5s: slackStallDone,
  bluebubbles_stalled_onDone_5s: bbStallDone,
  slack_stalled_onStart_5s: slackStallStart,
  liveClient_reconnect_100ms_ms: liveReconnect1,
  liveClient_50_concurrent_reconnect_100ms_ms: liveReconnect50,
  concurrent_50_chats_500ms_stall_ms: concurrent50,
  webClient_timeout: webClientTimeout
}, null, 2))
