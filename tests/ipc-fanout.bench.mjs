import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { serialize } from 'node:v8'
import { loadModule } from './load-module.mjs'

const SCALES = (process.env.BENCH_SCALES ?? '1000,10000,100000').split(',').map(Number)
const MODE = process.argv.includes('--baseline') ? 'baseline' : 'fixed'

const { createIpcFanout } = await loadModule('src/main/ipc-fanout.ts')
const { createOpRefreshScheduler, syncMatchesChannels } = await loadModule('src/renderer/src/lib/op-refresh.ts')
const { patchRunsByStatus, patchConversationSummaries } = await loadModule('src/renderer/src/lib/live-state.ts')

function seedRuns(db, count) {
  const now = Date.now()
  const dayMs = 86_400_000
  const insert = db.prepare(`
    INSERT INTO runs (
      id, title, provider, model, status, trigger, trigger_ref, conversation_key,
      cwd, prompt, session_id, parent_run_id, result, error, usage,
      created_at, started_at, finished_at
    ) VALUES (
      @id, @title, @provider, @model, @status, @trigger, @triggerRef, @conversationKey,
      @cwd, @prompt, @sessionId, @parentRunId, @result, @error, @usage,
      @createdAt, @startedAt, @finishedAt
    )
  `)
  const statuses = ['succeeded', 'succeeded', 'succeeded', 'failed', 'cancelled']
  const triggers = ['ui', 'imessage', 'slack', 'schedule', 'agent']
  const convCount = Math.max(50, Math.min(2000, Math.floor(count / 5)))
  const tx = db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const createdAt = now - Math.floor(((count - i) / count) * 30 * dayMs)
      const isActive = i >= count - 2
      const status = isActive ? 'running' : statuses[i % statuses.length]
      const convIdx = i % convCount
      insert.run({
        id: `run-${i}`,
        title: `Task ${i} for conversation ${convIdx}`,
        provider: i % 2 === 0 ? 'claude' : 'codex',
        model: i % 2 === 0 ? 'claude-sonnet-4-6' : 'gpt-5.4',
        status,
        trigger: triggers[i % triggers.length],
        triggerRef: null,
        conversationKey: `ui:conv-${convIdx}`,
        cwd: '/tmp/project',
        prompt: `Please handle task ${i} in conversation ${convIdx}`,
        sessionId: `sess-${convIdx}`,
        parentRunId: null,
        result: isActive ? null : `Done ${i}`,
        error: status === 'failed' ? 'Sample error' : null,
        usage: JSON.stringify({ inputTokens: 1200 + (i % 500), outputTokens: 400 + (i % 200), cachedInputTokens: 300 }),
        createdAt,
        startedAt: createdAt + 100,
        finishedAt: isActive ? null : createdAt + 5000
      })
    }
  })
  tx()
  return {
    now,
    activeRun: {
      id: `run-${count - 1}`,
      title: `Task ${count - 1} for conversation ${(count - 1) % convCount}`,
      provider: (count - 1) % 2 === 0 ? 'claude' : 'codex',
      model: (count - 1) % 2 === 0 ? 'claude-sonnet-4-6' : 'gpt-5.4',
      status: 'running',
      trigger: triggers[(count - 1) % triggers.length],
      triggerRef: null,
      conversationKey: `ui:conv-${(count - 1) % convCount}`,
      cwd: '/tmp/project',
      prompt: `Please handle task ${count - 1}`,
      sessionId: `sess-${(count - 1) % convCount}`,
      parentRunId: null,
      result: null,
      error: null,
      usage: { inputTokens: 1500, outputTokens: 500, cachedInputTokens: 300 },
      createdAt: now,
      startedAt: now + 100,
      finishedAt: null
    }
  }
}

/** Pre-fix main-process send(): broadcasts to every non-destroyed window, ignoring visibility and subscriptions. */
function makeBaselineDispatcher(windows) {
  let ipcMessages = 0
  let clonedBytes = 0
  let cloneMs = 0
  return {
    send(channel, payload, { measureClone = false } = {}) {
      for (const w of windows) {
        if (w.isDestroyed()) continue
        ipcMessages++
        if (measureClone) {
          const t0 = performance.now()
          clonedBytes += serialize([channel, payload]).byteLength
          cloneMs += performance.now() - t0
        }
        w.onBus(channel, payload)
      }
    },
    stats: () => ({ ipcMessages, clonedBytes, cloneMs })
  }
}

function simulateBaselineStorm(dbMod, activeRun, { durationMs = 5000, eventIntervalMs = 200 } = {}) {
  let queries = 0
  let blockMs = 0
  const runQuery = (fn) => {
    queries++
    const t0 = performance.now()
    fn()
    blockMs += performance.now() - t0
  }

  const timers = []
  let now = 0
  const schedule = (delay, fn) => {
    timers.push({ at: now + delay, fn })
    timers.sort((a, b) => a.at - b.at)
  }

  const makeHook = (throttleMs, queryFn) => {
    let scheduled = false
    return () => {
      if (scheduled) return
      scheduled = true
      schedule(throttleMs, () => {
        scheduled = false
        runQuery(queryFn)
      })
    }
  }

  const mainHooks = [
    makeHook(1000, () => dbMod.listRuns({ status: 'running', limit: 50 })),
    makeHook(500, () => dbMod.listConversations(300))
  ]
  const panelHooks = [
    makeHook(300, () => dbMod.listRuns({ status: 'running', limit: 50 })),
    makeHook(300, () => dbMod.listRuns({ status: 'queued', limit: 50 })),
    makeHook(300, () => dbMod.listRuns({ status: 'awaiting_approval', limit: 50 })),
    makeHook(300, () => dbMod.listRuns({ limit: 30 }))
  ]

  const windows = [
    { id: 1, isDestroyed: () => false, isVisible: () => true, onBus: () => mainHooks.forEach((h) => h()) },
    { id: 2, isDestroyed: () => false, isVisible: () => false, onBus: () => panelHooks.forEach((h) => h()) }
  ]
  const dispatcher = makeBaselineDispatcher(windows)

  const eventCount = Math.floor(durationMs / eventIntervalMs)
  for (let i = 0; i < eventCount; i++) {
    schedule(i * eventIntervalMs, () => dispatcher.send('run:update', activeRun))
  }

  while (timers.length && timers[0].at <= durationMs) {
    const next = timers.shift()
    now = next.at
    next.fn()
  }

  return { queries, blockMs, eventCount }
}

/** Fixed active-run storm using real createIpcFanout + patchRunsByStatus + patchConversationSummaries. */
function simulateFixedStorm(dbMod, activeRun, { durationMs = 5000, eventIntervalMs = 200 } = {}) {
  let queries = 0
  let blockMs = 0
  const runQuery = (fn) => {
    queries++
    const t0 = performance.now()
    const res = fn()
    blockMs += performance.now() - t0
    return res
  }

  // Initial state already loaded on mount before the storm begins
  let shellRunning = dbMod.listRuns({ status: 'running', limit: 50 })
  let sidebarConversations = dbMod.listConversations(300)

  const mainWin = {
    isDestroyed: () => false,
    isVisible: () => true,
    webContents: {
      id: 1,
      send(_ipc, channel, payload) {
        const t0 = performance.now()
        if (channel === 'window:sync' && syncMatchesChannels(payload, ['run:update'])) {
          shellRunning = runQuery(() => dbMod.listRuns({ status: 'running', limit: 50 }))
          sidebarConversations = runQuery(() => dbMod.listConversations(300))
        } else if (channel === 'run:update' && payload) {
          shellRunning = patchRunsByStatus(shellRunning, payload, 'running', 50)
          sidebarConversations = patchConversationSummaries(sidebarConversations, payload, 300)
        }
        blockMs += performance.now() - t0
      }
    }
  }
  const panelWin = {
    isDestroyed: () => false,
    isVisible: () => false,
    webContents: {
      id: 2,
      send(_ipc, channel) {
        if (channel === 'run:update' || channel === 'window:sync') {
          runQuery(() => dbMod.listRuns({ status: 'running', limit: 50 }))
          runQuery(() => dbMod.listRuns({ status: 'queued', limit: 50 }))
          runQuery(() => dbMod.listRuns({ status: 'awaiting_approval', limit: 50 }))
          runQuery(() => dbMod.listRuns({ limit: 30 }))
        }
      }
    }
  }

  const fanout = createIpcFanout(() => [mainWin, panelWin])
  fanout.setWindowChannels(1, ['run:update', 'window:sync'])
  fanout.setWindowChannels(2, ['run:update', 'window:sync'])

  const eventCount = Math.floor(durationMs / eventIntervalMs)
  for (let i = 0; i < eventCount; i++) {
    fanout.send('run:update', activeRun)
  }

  fanout.dispose()
  return { queries, blockMs, eventCount }
}

function simulateBaselineSlowIpc({ durationMs = 4000, eventIntervalMs = 200, throttleMs = 250, ipcLatencyMs = 600 } = {}) {
  const timers = []
  let now = 0
  const schedule = (delay, fn) => {
    timers.push({ at: now + delay, fn })
    timers.sort((a, b) => a.at - b.at)
  }

  let seq = 0
  let inFlight = 0
  let maxInFlight = 0
  let calls = 0
  let discarded = 0
  let scheduled = false

  const load = () => {
    const mine = ++seq
    calls++
    inFlight++
    if (inFlight > maxInFlight) maxInFlight = inFlight
    schedule(ipcLatencyMs, () => {
      inFlight--
      if (mine !== seq) discarded++
    })
  }

  const onEvent = () => {
    if (scheduled) return
    scheduled = true
    schedule(throttleMs, () => {
      scheduled = false
      load()
    })
  }

  for (let t = 0; t < durationMs; t += eventIntervalMs) {
    schedule(t, onEvent)
  }

  while (timers.length) {
    const next = timers.shift()
    if (next.at > durationMs + ipcLatencyMs * 2) break
    now = next.at
    next.fn()
  }
  return { callsInWindow: calls, totalCalls: calls, maxInFlight, discarded }
}

async function simulateFixedSlowIpc({ durationMs = 4000, eventIntervalMs = 200, throttleMs = 250, ipcLatencyMs = 600 } = {}) {
  const timers = []
  let now = 0
  let nextHandle = 1
  const setTimer = (fn, ms) => {
    const handle = nextHandle++
    timers.push({ handle, at: now + ms, fn, cancelled: false })
    timers.sort((a, b) => a.at - b.at)
    return handle
  }
  const clearTimer = (handle) => {
    const t = timers.find((x) => x.handle === handle)
    if (t) t.cancelled = true
  }

  let seq = 0
  let inFlight = 0
  let maxInFlight = 0
  let callsInWindow = 0
  let totalCalls = 0
  let discarded = 0

  const scheduler = createOpRefreshScheduler({
    throttleMs,
    setTimer,
    clearTimer,
    load: () => new Promise((resolve) => {
      const mine = ++seq
      totalCalls++
      if (now <= durationMs) callsInWindow++
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      setTimer(() => {
        inFlight--
        if (mine !== seq) discarded++
        resolve()
      }, ipcLatencyMs)
    })
  })

  for (let t = 0; t < durationMs; t += eventIntervalMs) {
    setTimer(() => scheduler.schedule(), t)
  }

  while (timers.length) {
    const next = timers.shift()
    if (next.cancelled) continue
    now = next.at
    next.fn()
    await Promise.resolve()
    await Promise.resolve()
  }
  scheduler.dispose()
  return { callsInWindow, totalCalls, maxInFlight, discarded }
}

function measureBackgroundRunEvents(mode) {
  const payloadText = 'x'.repeat(25 * 1024)
  if (mode === 'baseline') {
    const windows = [
      { id: 1, isDestroyed: () => false, isVisible: () => true, onBus: () => {} },
      { id: 2, isDestroyed: () => false, isVisible: () => false, onBus: () => {} }
    ]
    const dispatcher = makeBaselineDispatcher(windows)
    for (let i = 0; i < 500; i++) {
      dispatcher.send('run:event', {
        id: i + 1,
        runId: 'bg-run-1',
        seq: i + 1,
        ts: Date.now(),
        type: 'tool_result',
        data: { id: `tc-${i}`, output: payloadText }
      }, { measureClone: true })
    }
    return dispatcher.stats()
  }

  // Fixed: Main window on Overview/Runs/Settings (not subscribed to run:event) + hidden QuickPanel (subscribed only to run:update)
  let ipcMessages = 0
  let clonedBytes = 0
  let cloneMs = 0
  const makeWin = (id, visible) => ({
    isDestroyed: () => false,
    isVisible: () => visible,
    webContents: {
      id,
      send(_ipc, channel, payload) {
        ipcMessages++
        const t0 = performance.now()
        clonedBytes += serialize([channel, payload]).byteLength
        cloneMs += performance.now() - t0
      }
    }
  })
  const fanout = createIpcFanout(() => [makeWin(1, true), makeWin(2, false)])
  fanout.setWindowChannels(1, ['run:update', 'config:changed', 'window:sync'])
  fanout.setWindowChannels(2, ['run:update', 'window:sync'])

  for (let i = 0; i < 500; i++) {
    fanout.send('run:event', {
      id: i + 1,
      runId: 'bg-run-1',
      seq: i + 1,
      ts: Date.now(),
      type: 'tool_result',
      data: { id: `tc-${i}`, output: payloadText }
    })
  }
  fanout.dispose()
  return { ipcMessages, clonedBytes, cloneMs }
}

async function run() {
  const results = { mode: MODE, scales: {}, runEvents: null, slowIpc: null }

  for (const count of SCALES) {
    const dir = mkdtempSync(join(tmpdir(), `jarvis-bench-${count}-`))
    try {
      const dbPath = join(dir, 'jarvis.db')
      const dbMod = await loadModule('src/main/db.ts', {
        './paths': { paths: { db: dbPath, home: dir } },
        './bus': { bus: { emit() {} } },
        './meeting-privacy': { persistedMeetingEvent: (_t, d) => d }
      })
      const db = dbMod.openDb()
      const { now, activeRun } = seedRuns(db, count)

      // Warm up prepared statements once
      dbMod.listRuns({ status: 'running', limit: 50 })
      dbMod.listConversations(300)
      dbMod.runStats(now - 14 * 86_400_000)

      const time = (fn) => {
        const t0 = performance.now()
        fn()
        return +(performance.now() - t0).toFixed(2)
      }

      const singleCallMs = {
        runs_list_running: time(() => dbMod.listRuns({ status: 'running', limit: 50 })),
        conversations_list_300: time(() => dbMod.listConversations(300)),
        runs_stats_14d: time(() => dbMod.runStats(now - 14 * 86_400_000))
      }

      const storm = MODE === 'baseline' ? simulateBaselineStorm(dbMod, activeRun) : simulateFixedStorm(dbMod, activeRun)
      results.scales[count] = {
        singleCallMs,
        storm: {
          queries: storm.queries,
          blockMs: +storm.blockMs.toFixed(3),
          eventLoopPct: +((storm.blockMs / 5000) * 100).toFixed(4)
        }
      }
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const ev = measureBackgroundRunEvents(MODE)
  results.runEvents = {
    ipcMessages: ev.ipcMessages,
    clonedMB: +(ev.clonedBytes / (1024 * 1024)).toFixed(2),
    cloneMs: +ev.cloneMs.toFixed(2)
  }

  results.slowIpc = MODE === 'baseline' ? simulateBaselineSlowIpc() : await simulateFixedSlowIpc()

  console.log(JSON.stringify(results, null, 2))
}

await run()
