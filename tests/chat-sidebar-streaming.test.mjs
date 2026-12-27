import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

const formatMod = await loadModule('src/renderer/src/lib/format.ts')
const liveStateMod = await loadModule('src/renderer/src/lib/live-state.ts')

test('format.ts cached Intl.DateTimeFormat matches toLocale* output exactly', () => {
  const oldTs = Date.now() - 45 * 86_400_000
  assert.equal(formatMod.ago(oldTs), new Date(oldTs).toLocaleDateString())

  const futureTs = Date.now() + 72 * 3_600_000
  assert.equal(
    formatMod.until(futureTs),
    new Date(futureTs).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  )

  const sampleTs = 1_700_000_000_000
  assert.equal(
    formatMod.clockTime(sampleTs),
    new Date(sampleTs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  )

  const expectedCronTime = new Date(2000, 0, 1, 8, 30).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  assert.equal(formatMod.cronText('30 8 * * 1-5'), `Weekdays at ${expectedCronTime}`)

  // Out-of-range cron fields and invalid timestamps must never throw RangeError
  assert.equal(formatMod.cronText('999999999999999 0 * * 1-5'), '999999999999999 0 * * 1-5')
  assert.equal(formatMod.ago(-1e20), 'Invalid Date')
  assert.equal(formatMod.until(1e20), 'Invalid Date')
  assert.equal(formatMod.clockTime(NaN), 'Invalid Date')
})

test('createDeltaBuffer coalesces deltas per animation frame without losing or reordering text', () => {
  const flushes = []
  const frames = []
  const cancelledFrames = []
  const buf = liveStateMod.createDeltaBuffer({
    onFlush: (batch) => flushes.push(batch),
    isHidden: () => false,
    requestFrame: (cb) => {
      frames.push(cb)
      return frames.length
    },
    cancelFrame: (h) => cancelledFrames.push(h)
  })

  buf.append('r1', 'Hello ')
  buf.append('r1', 'world')
  buf.append('r2', 'other ')
  buf.append('r1', '!')
  buf.append('r2', 'run')

  assert.equal(frames.length, 1, 'multiple deltas in one frame schedule only one rAF')
  assert.equal(flushes.length, 0)
  assert.equal(buf.hasPending(), true)
  assert.equal(buf.hasPending('r1'), true)

  frames.shift()()
  assert.deepEqual(flushes, [{ r1: 'Hello world!', r2: 'other run' }])
  assert.equal(buf.hasPending(), false)

  // Next frame schedules fresh rAF
  buf.append('r1', ' next')
  assert.equal(frames.length, 1)
  frames.shift()()
  assert.deepEqual(flushes[1], { r1: ' next' })
})

test('createDeltaBuffer clear cancels stale deltas on text/tool_call/run-end', () => {
  const flushes = []
  const frames = []
  const cancelled = []
  const buf = liveStateMod.createDeltaBuffer({
    onFlush: (batch) => flushes.push(batch),
    isHidden: () => false,
    requestFrame: (cb) => {
      frames.push(cb)
      return frames.length
    },
    cancelFrame: (h) => cancelled.push(h)
  })

  buf.append('r1', 'stale-text')
  buf.clear('r1')
  assert.equal(buf.hasPending('r1'), false)
  assert.equal(cancelled.length, 1, 'cancels rAF when buffer becomes empty')

  // Even if the rAF callback were invoked, nothing flushes
  frames.shift()()
  assert.equal(flushes.length, 0)
})

test('createDeltaBuffer flushes specific runId immediately on error without dropping sibling runs', () => {
  const flushes = []
  const frames = []
  const buf = liveStateMod.createDeltaBuffer({
    onFlush: (batch) => flushes.push(batch),
    isHidden: () => false,
    requestFrame: (cb) => {
      frames.push(cb)
      return frames.length
    },
    cancelFrame: () => {}
  })

  buf.append('r1', 'partial before error')
  buf.append('r2', 'sibling text')
  buf.flush('r1')

  assert.deepEqual(flushes, [{ r1: 'partial before error' }])
  assert.equal(buf.hasPending('r1'), false)
  assert.equal(buf.hasPending('r2'), true)

  frames.shift()()
  assert.deepEqual(flushes[1], { r2: 'sibling text' })
})

test('createDeltaBuffer uses timer fallback while hidden and flushes immediately on visibilitychange', () => {
  let hidden = true
  const flushes = []
  const frames = []
  const cancelledFrames = []
  const timers = []
  const cancelledTimers = []

  const buf = liveStateMod.createDeltaBuffer({
    onFlush: (batch) => flushes.push(batch),
    isHidden: () => hidden,
    requestFrame: (cb) => {
      frames.push(cb)
      return frames.length
    },
    cancelFrame: (h) => cancelledFrames.push(h),
    setTimer: (cb, ms) => {
      timers.push({ cb, ms })
      return timers.length
    },
    clearTimer: (h) => cancelledTimers.push(h),
    hiddenFlushMs: 100
  })

  // While hidden, uses timer instead of rAF
  buf.append('r1', 'bg-1 ')
  buf.append('r1', 'bg-2')
  assert.equal(frames.length, 0)
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 100)

  // Becoming visible flushes immediately and cancels the timer
  hidden = false
  buf.onVisibilityChange()
  assert.deepEqual(flushes, [{ r1: 'bg-1 bg-2' }])
  assert.equal(cancelledTimers.length, 1)

  // Transitioning visible -> hidden while a rAF is pending upgrades to timer fallback
  buf.append('r1', 'vis-then-hide')
  assert.equal(frames.length, 1)
  hidden = true
  buf.onVisibilityChange()
  assert.equal(cancelledFrames.length, 1)
  assert.equal(timers.length, 2)

  // Timer fires while still hidden
  timers[1].cb()
  assert.deepEqual(flushes[1], { r1: 'vis-then-hide' })
})

test('createDeltaBuffer reset drops all pending deltas and cancels scheduled work', () => {
  const flushes = []
  const cancelled = []
  const buf = liveStateMod.createDeltaBuffer({
    onFlush: (batch) => flushes.push(batch),
    isHidden: () => false,
    requestFrame: () => 42,
    cancelFrame: (h) => cancelled.push(h)
  })

  buf.append('r1', 'old-chat-text')
  buf.reset()
  assert.equal(buf.hasPending(), false)
  assert.deepEqual(cancelled, [42])
  assert.equal(flushes.length, 0)
})
