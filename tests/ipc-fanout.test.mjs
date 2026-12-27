import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadModule } from './load-module.mjs'

const { createIpcFanout } = await loadModule('src/main/ipc-fanout.ts')
const { createBusSeqTracker, createOpRefreshScheduler, syncMatchesChannels } = await loadModule('src/renderer/src/lib/op-refresh.ts')
const { patchRunsByStatus, patchConversationSummaries, needsConversationReload, affectsStatusList } = await loadModule('src/renderer/src/lib/live-state.ts')

function makeMockWindow(id, { visible = true, destroyed = false } = {}) {
  const sent = []
  const listeners = new Map()
  const win = {
    _visible: visible,
    _destroyed: destroyed,
    sent,
    isDestroyed: () => win._destroyed,
    isVisible: () => win._visible,
    webContents: {
      id,
      send(channel, ...args) {
        sent.push({ channel, args })
      }
    },
    on(event, fn) {
      let set = listeners.get(event)
      if (!set) listeners.set(event, (set = new Set()))
      set.add(fn)
    },
    emit(event) {
      for (const fn of listeners.get(event) ?? []) fn()
    },
    hide() { win._visible = false },
    show() { win._visible = true; win.emit('show') },
    restore() { win._visible = true; win.emit('restore') },
    focus() { win.emit('focus') },
    close() { win._destroyed = true; win.emit('closed') }
  }
  return win
}

function makeRun(overrides = {}) {
  return {
    id: 'run-1',
    title: 'Test run',
    provider: 'claude',
    model: 'claude-sonnet-4-6',
    status: 'running',
    trigger: 'ui',
    triggerRef: null,
    conversationKey: 'ui:conv-1',
    cwd: '/tmp',
    prompt: 'hello',
    sessionId: 'sess-1',
    parentRunId: null,
    result: null,
    error: null,
    usage: null,
    createdAt: 1000,
    startedAt: 1100,
    finishedAt: null,
    ...overrides
  }
}

test('ipc-fanout skips hidden QuickPanel during active runs and sends one window:sync when shown', () => {
  const main = makeMockWindow(1, { visible: true })
  const panel = makeMockWindow(2, { visible: false })
  const fanout = createIpcFanout(() => [main, panel])
  fanout.trackWindow(main)
  fanout.trackWindow(panel)
  fanout.setWindowChannels(1, ['run:update', 'run:event', 'run:delta', 'window:sync'])
  fanout.setWindowChannels(2, ['run:update', 'window:sync'])

  for (let i = 0; i < 25; i++) {
    fanout.send('run:update', makeRun({ id: 'run-1', status: i === 24 ? 'succeeded' : 'running' }))
    fanout.send('run:event', { id: i, runId: 'run-1', seq: i, ts: i, type: 'tool_result', data: { output: 'big' } })
  }

  assert.equal(main.sent.length, 50)
  assert.equal(panel.sent.length, 0, 'hidden panel receives zero IPC messages during storm')

  panel.show()
  assert.equal(panel.sent.length, 1, 'reopened panel receives one full window:sync')
  assert.deepEqual(panel.sent[0].args, ['window:sync', null])

  // Subsequent show and focus also force a full resync so no edge-case gap can linger.
  panel.hide()
  panel.show()
  assert.equal(panel.sent.length, 2)
  assert.deepEqual(panel.sent[1].args, ['window:sync', null])

  panel.focus()
  assert.equal(panel.sent.length, 3)
  assert.deepEqual(panel.sent[2].args, ['window:sync', null])
})

test('ipc-fanout respects channel subscriptions for visible windows and skips delta buffering when unsubscribed', () => {
  const main = makeMockWindow(1, { visible: true })
  const panel = makeMockWindow(2, { visible: true })
  const fanout = createIpcFanout(() => [main, panel], { deltaFlushMs: 10 })
  // Main is on Overview (no run:event / run:delta), Panel is visible (only run:update).
  fanout.setWindowChannels(1, ['run:update', 'config:changed', 'window:sync'])
  fanout.setWindowChannels(2, ['run:update', 'window:sync'])

  fanout.send('run:event', { id: 1, runId: 'bg-1', seq: 1, ts: 1, type: 'tool_result', data: { output: 'x'.repeat(1000) } })
  fanout.enqueueDelta('bg-1', 'hello ')
  fanout.enqueueDelta('bg-1', 'world')
  fanout.flushDeltas('bg-1')

  assert.equal(main.sent.length, 0, 'unsubscribed visible main window receives zero run:event/run:delta')
  assert.equal(panel.sent.length, 0, 'visible panel receives zero run:event/run:delta')
  fanout.dispose()
})

test('ipc-fanout notifyResume syncs visible windows immediately and hidden windows on next show', () => {
  const main = makeMockWindow(1, { visible: true })
  const panel = makeMockWindow(2, { visible: false })
  const fanout = createIpcFanout(() => [main, panel])
  fanout.trackWindow(main)
  fanout.trackWindow(panel)

  fanout.notifyResume()
  assert.equal(main.sent.length, 1)
  assert.deepEqual(main.sent[0].args, ['window:sync', null])
  assert.equal(panel.sent.length, 0)

  panel.show()
  assert.equal(panel.sent.length, 1)
  assert.deepEqual(panel.sent[0].args, ['window:sync', null])
})

test('ipc-fanout tolerates destroyed or throwing windows during broadcast', () => {
  const broken = makeMockWindow(1, { visible: true })
  broken.webContents.send = () => { throw new Error('Render frame was disposed') }
  const destroyed = makeMockWindow(2, { visible: true, destroyed: true })
  const healthy = makeMockWindow(3, { visible: true })
  const fanout = createIpcFanout(() => [broken, destroyed, healthy])

  fanout.send('run:update', makeRun())
  assert.equal(destroyed.sent.length, 0)
  assert.equal(healthy.sent.length, 1)
})

test('op-refresh coalesces slow IPC calls (max 1 in-flight, 0 discarded) and recovers after dropped IPC error', async () => {
  // Deterministic virtual clock test matching 4s window, 200ms events, 250ms throttle, 600ms slow IPC.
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
  let calls = 0
  let callsInWindow = 0
  let discarded = 0
  let shouldFailNext = false

  const scheduler = createOpRefreshScheduler({
    throttleMs: 250,
    setTimer,
    clearTimer,
    load: () => new Promise((resolve, reject) => {
      const mine = ++seq
      calls++
      if (now <= 4000) callsInWindow++
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      setTimer(() => {
        inFlight--
        if (mine !== seq) discarded++
        if (shouldFailNext) {
          shouldFailNext = false
          reject(new Error('IPC connection dropped'))
          return
        }
        resolve()
      }, 600)
    })
  })

  for (let t = 0; t < 4000; t += 200) {
    setTimer(() => scheduler.schedule(), t)
  }

  // Drain virtual clock
  while (timers.length) {
    const next = timers.shift()
    if (next.cancelled) continue
    now = next.at
    next.fn()
    await Promise.resolve()
    await Promise.resolve()
  }

  assert.equal(maxInFlight, 1, 'never more than 1 in-flight IPC call')
  assert.equal(discarded, 0, 'zero discarded responses')
  assert.equal(callsInWindow, 5, '10 overlapping calls in 4s reduced to 5 coalesced calls')
  assert.equal(calls, 6, 'final trailing catch-up runs after last event so state is never stale')

  // Dropped connection (rejected IPC) must not leave scheduler wedged
  shouldFailNext = true
  let caught = false
  const p = scheduler.runNow().catch(() => { caught = true })
  while (timers.length) {
    const next = timers.shift()
    if (next.cancelled) continue
    now = next.at
    next.fn()
    await Promise.resolve()
    await Promise.resolve()
  }
  await p
  assert.equal(caught, true)

  const callsBefore = calls
  const p2 = scheduler.runNow()
  while (timers.length) {
    const next = timers.shift()
    if (next.cancelled) continue
    now = next.at
    next.fn()
    await Promise.resolve()
    await Promise.resolve()
  }
  await p2
  assert.equal(calls, callsBefore + 1, 'scheduler recovers immediately after IPC error')
  scheduler.dispose()
})

test('op-refresh pauses while hidden and refreshes once when visible again', async () => {
  let hidden = true
  let calls = 0
  const scheduler = createOpRefreshScheduler({
    throttleMs: 10,
    isHidden: () => hidden,
    load: async () => { calls++ }
  })

  scheduler.schedule()
  scheduler.schedule()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(calls, 0, 'no IPC calls while document is hidden')

  hidden = false
  scheduler.onVisible()
  await Promise.resolve()
  assert.equal(calls, 1, 'refresh on visibility restore')

  // Even without missed events, becoming visible forces a resync so no gap can linger.
  scheduler.onVisible()
  await Promise.resolve()
  assert.equal(calls, 2, 'unconditional resync on visibilitychange -> visible')

  assert.equal(syncMatchesChannels(['run:update'], ['run:update']), true)
  assert.equal(syncMatchesChannels(['config:changed'], ['run:update']), false)
  assert.equal(syncMatchesChannels(null, ['run:update']), true)
  scheduler.dispose()
})

test('per-channel sequence numbers detect dropped IPC events and trigger refetch', () => {
  const main = makeMockWindow(1, { visible: true })
  let dropNext = false
  const origSend = main.webContents.send.bind(main.webContents)
  main.webContents.send = (channel, ...args) => {
    if (dropNext) {
      dropNext = false
      throw new Error('Transient IPC send failure')
    }
    origSend(channel, ...args)
  }

  const fanout = createIpcFanout(() => [main])
  fanout.trackWindow(main)
  fanout.setWindowChannels(1, ['run:update', 'run:event', 'window:sync'])

  const tracker = createBusSeqTracker()
  const syncedChannels = []
  const processIncoming = (msg) => {
    const [ch, payload, seq] = msg.args
    if (ch === 'window:sync') {
      tracker.reset(payload === null ? null : payload)
      return
    }
    if (tracker.observe(ch, seq)) syncedChannels.push(ch)
  }

  // Normal sequential events: no gaps
  fanout.send('run:update', makeRun({ id: 'r1', status: 'running' }))
  fanout.send('run:event', { id: 1, runId: 'r1', seq: 1, ts: 1, type: 'text', data: { text: 'hi' } })
  fanout.send('run:update', makeRun({ id: 'r1', status: 'running' }))
  assert.equal(main.sent.length, 3)
  assert.equal(main.sent[0].args[2], 1, 'run:update seq 1')
  assert.equal(main.sent[1].args[2], 1, 'run:event has its own independent seq 1')
  assert.equal(main.sent[2].args[2], 2, 'run:update seq 2')
  for (const m of main.sent) processIncoming(m)
  assert.deepEqual(syncedChannels, [], 'no gap during contiguous delivery')

  // Drop run:update seq 3 (simulated IPC send throw), then deliver seq 4
  dropNext = true
  fanout.send('run:update', makeRun({ id: 'r1', status: 'succeeded' }))
  fanout.send('run:update', makeRun({ id: 'r2', status: 'running' }))
  assert.equal(main.sent.length, 4)
  assert.equal(main.sent[3].args[2], 4, 'seq incremented despite dropped send')
  processIncoming(main.sent[3])
  assert.deepEqual(syncedChannels, ['run:update'], 'gap 2 -> 4 detected and triggered window:sync refetch')

  // Counter reset (e.g. main restart) is also detected as a discontinuity
  assert.equal(tracker.observe('run:update', 1), true, 'counter reset triggers refetch')
  // Full window:sync resets baseline so next event does not spuriously re-trigger
  tracker.reset(null)
  assert.equal(tracker.observe('run:update', 10), false, 'first event after full sync establishes baseline')
  assert.equal(tracker.observe('run:update', 11), false, 'contiguous event after baseline has no gap')
})

test('end-to-end recovery: run finishes while hidden and updates during sleep/unlock gap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-gap-recovery-'))
  try {
    const dbMod = await loadModule('src/main/db.ts', {
      './paths': { paths: { db: join(dir, 'jarvis.db'), home: dir } },
      './bus': { bus: { emit() {} } },
      './meeting-privacy': { persistedMeetingEvent: (_t, d) => d }
    })
    const db = dbMod.openDb()

    const win = makeMockWindow(1, { visible: true })
    const fanout = createIpcFanout(() => [win])
    fanout.trackWindow(win)
    fanout.setWindowChannels(1, ['run:update', 'window:sync'])

    // Simulated renderer state (Shell active runs + Chat sidebar summaries)
    let activeRuns = dbMod.listRuns({ status: 'running', limit: 50 })
    let summaries = dbMod.listConversations(300)
    let syncReloads = 0
    const reloadFromDb = () => {
      syncReloads++
      activeRuns = dbMod.listRuns({ status: 'running', limit: 50 })
      summaries = dbMod.listConversations(300)
    }
    const deliver = () => {
      while (win.sent.length) {
        const { args } = win.sent.shift()
        const [ch, payload] = args
        if (ch === 'window:sync') {
          if (syncMatchesChannels(payload, ['run:update'])) reloadFromDb()
        } else if (ch === 'run:update') {
          activeRuns = patchRunsByStatus(activeRuns, payload, 'running', 50)
          summaries = patchConversationSummaries(summaries, payload, 300)
        }
      }
    }

    // 1. Run starts while window is visible -> patched in memory with 0 DB reloads
    const r1 = makeRun({ id: 'r1', title: 'Hidden finish test', conversationKey: 'ui:c1', status: 'running', createdAt: 1000 })
    dbMod.insertRun(r1)
    fanout.send('run:update', r1)
    deliver()
    assert.equal(syncReloads, 0)
    assert.deepEqual(activeRuns.map((r) => r.id), ['r1'])
    assert.equal(summaries[0].lastStatus, 'running')

    // 2. Window hides; run finishes in DB while hidden -> 0 IPC messages sent while hidden
    win.hide()
    const r1Done = dbMod.updateRun('r1', { status: 'succeeded', result: 'All done', finishedAt: 2000 })
    fanout.send('run:update', r1Done)
    assert.equal(win.sent.length, 0, 'no IPC while hidden')
    assert.equal(activeRuns.length, 1, 'view still has pre-hide state until shown')

    // 3. Window shown -> full window:sync brings view up to date with SQLite
    win.show()
    deliver()
    assert.equal(syncReloads, 1)
    assert.deepEqual(activeRuns, [], 'finished run cleared from active runs on show')
    assert.deepEqual(summaries, dbMod.listConversations(300), 'sidebar matches SQLite after show')
    assert.equal(summaries[0].lastStatus, 'succeeded')

    // 4. Sleep / lock gap: a new run arrives in DB without being delivered, then system resumes/unlocks
    const r2 = makeRun({ id: 'r2', title: 'During sleep', conversationKey: 'ui:c2', status: 'succeeded', createdAt: 3000, finishedAt: 3500 })
    dbMod.insertRun(r2)
    fanout.notifyResume()
    deliver()
    assert.equal(syncReloads, 2)
    assert.deepEqual(summaries, dbMod.listConversations(300), 'sidebar catches up with updates made during sleep/unlock gap')

    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('patchRunsByStatus keeps active run list accurate and avoids unnecessary allocations', () => {
  const r1 = makeRun({ id: 'r1', status: 'running', createdAt: 100 })
  const list0 = [r1]

  // Same status/fields -> exact same reference (no React re-render)
  const list1 = patchRunsByStatus(list0, { ...r1, usage: { inputTokens: 99, outputTokens: 10, cachedInputTokens: 0 } }, 'running')
  assert.equal(list1, list0)

  // New running run added at top
  const r2 = makeRun({ id: 'r2', status: 'running', createdAt: 200 })
  const list2 = patchRunsByStatus(list1, r2, 'running')
  assert.deepEqual(list2.map((r) => r.id), ['r2', 'r1'])

  // Finished run removed
  const list3 = patchRunsByStatus(list2, { ...r1, status: 'succeeded' }, 'running')
  assert.deepEqual(list3.map((r) => r.id), ['r2'])

  // Unrelated non-running run is a no-op returning same reference
  const list4 = patchRunsByStatus(list3, makeRun({ id: 'r3', status: 'succeeded' }), 'running')
  assert.equal(list4, list3)

  // affectsStatusList helper
  assert.equal(affectsStatusList(null, 'queued', list3), true)
  assert.equal(affectsStatusList(makeRun({ id: 'x', status: 'running' }), 'queued', list3), false)
  assert.equal(affectsStatusList(makeRun({ id: 'x', status: 'queued' }), 'queued', list3), true)
  assert.equal(affectsStatusList(makeRun({ id: 'r2', status: 'succeeded' }), 'queued', list3), true)
})

test('patchConversationSummaries matches real db.listConversations() across multi-turn updates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-patch-conv-'))
  try {
    const dbMod = await loadModule('src/main/db.ts', {
      './paths': { paths: { db: join(dir, 'jarvis.db'), home: dir } },
      './bus': { bus: { emit() {} } },
      './meeting-privacy': { persistedMeetingEvent: (_t, d) => d }
    })
    const db = dbMod.openDb()

    const r1 = makeRun({ id: 'r1', title: 'First chat', conversationKey: 'ui:c1', provider: 'claude', status: 'succeeded', trigger: 'ui', createdAt: 1000 })
    const r2 = makeRun({ id: 'r2', title: 'Second chat', conversationKey: 'ui:c2', provider: 'codex', status: 'running', trigger: 'slack', createdAt: 2000 })
    dbMod.insertRun(r1)
    dbMod.insertRun(r2)

    let summaries = dbMod.listConversations(300)

    // 1. Mid-run update to r2 (no status/provider change -> same ref)
    const afterMid = patchConversationSummaries(summaries, { ...r2, usage: { inputTokens: 500, outputTokens: 100, cachedInputTokens: 0 } })
    assert.equal(afterMid, summaries)

    // 2. r2 finishes
    const r2Done = dbMod.updateRun('r2', { status: 'succeeded', finishedAt: 2500 })
    summaries = patchConversationSummaries(summaries, r2Done)
    assert.deepEqual(summaries, dbMod.listConversations(300))

    // 3. New turn in c1 (should bump c1 above c2, keep c1's original title & source, increment turns)
    const r3 = makeRun({ id: 'r3', title: 'Follow-up turn', conversationKey: 'ui:c1', provider: 'codex', status: 'running', trigger: 'ui', createdAt: 3000 })
    dbMod.insertRun(r3)
    summaries = patchConversationSummaries(summaries, r3)
    assert.deepEqual(summaries, dbMod.listConversations(300))

    // 4. Brand-new conversation c3
    const r4 = makeRun({ id: 'r4', title: 'Third chat', conversationKey: 'imessage:c3', provider: 'claude', status: 'running', trigger: 'imessage', createdAt: 4000 })
    dbMod.insertRun(r4)
    summaries = patchConversationSummaries(summaries, r4)
    assert.deepEqual(summaries, dbMod.listConversations(300))

    // 5. Run with null conversationKey is a no-op
    const rNoConv = makeRun({ id: 'r5', conversationKey: null, createdAt: 5000 })
    const afterNull = patchConversationSummaries(summaries, rNoConv)
    assert.equal(afterNull, summaries)

    // 6. Resuming a chat outside a capped sidebar limit triggers reload instead of fabricating a 1-turn entry
    const cappedLimit = summaries.length
    assert.equal(needsConversationReload(summaries, r4, cappedLimit), false, 'existing chat in top-N patches in memory')
    assert.equal(needsConversationReload(summaries, makeRun({ id: 'r6', conversationKey: 'imessage:old-301', createdAt: 6000 }), cappedLimit), true, 'unseen chat at capped limit requests reload')
    assert.equal(needsConversationReload(summaries, makeRun({ id: 'r6', conversationKey: 'imessage:new-chat', createdAt: 6000 }), cappedLimit + 10), false, 'unseen chat below limit patches in memory')

    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
