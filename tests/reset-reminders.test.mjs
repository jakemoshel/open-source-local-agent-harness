import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { deferred, loadModule, tick } from './load-module.mjs'

const expiry = Date.UTC(2027, 0, 12, 12)
const minute = 60_000
const credit = { id: 'banked', status: 'available', resetType: 'codexRateLimits', expiresAt: expiry / 1000 }

async function fixture(t, now, credits = [credit]) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const db = new Map()
  const texts = []
  const mocks = {
    './config': { cfg: () => ({ timezone: 'UTC' }) },
    './codex-resets': { readCodexUsage: async () => ({ available: true, rateLimitResetCredits: { credits } }) },
    './db': {
      kvGet: key => structuredClone(db.get(key)),
      kvSet: (key, value) => db.set(key, structuredClone(value))
    },
    './gateways': { deliver: async (name, target, text) => {
      assert.equal(name, 'imessage')
      assert.equal(target, 'owner')
      texts.push(text)
    } },
    './gateways/sender-auth': { ownerPhone: () => 'owner', ownerSlack: () => 'U0123ABCD', setOwnerIds: () => ({ phone: null, slack: null }) }
  }
  const start = async () => {
    const module = await loadModule('src/main/reset-reminders.ts', mocks)
    t.after(module.stopResetReminders)
    module.startResetReminders()
    await tick()
    return module
  }
  return { start, texts, db }
}

test('texts at each threshold, never early or twice after restarting', async t => {
  const { start, texts, db } = await fixture(t, expiry - 1441 * minute)
  let monitor = await start()
  assert.equal(texts.length, 0)
  t.mock.timers.setTime(expiry - 1440 * minute)
  await monitor.checkResetReminders()
  assert.match(texts[0], /24-hour heads-up/)
  monitor.stopResetReminders()
  monitor = await start()
  assert.equal(texts.length, 1)
  t.mock.timers.setTime(expiry - 60 * minute)
  await monitor.checkResetReminders()
  assert.match(texts[1], /1-hour heads-up/)
  t.mock.timers.setTime(expiry - minute)
  await monitor.checkResetReminders()
  assert.match(texts[2], /Last call.*automatic redemption is unavailable/i)
  t.mock.timers.setTime(expiry)
  await monitor.checkResetReminders()
  assert.equal(texts.length, 3)
  assert.deepEqual([...db.values()], [{}])
})

test('late discovery sends only the latest reminder per live credit', async t => {
  const { start, texts } = await fixture(t, expiry - 15 * minute, [
    credit, credit, { ...credit, id: 'second' },
    { ...credit, id: 'expired', expiresAt: expiry / 1000 - 3600 },
    { ...credit, id: 'unknown', expiresAt: null },
    { ...credit, id: 'used', status: 'redeemed' },
    { ...credit, id: 'other', resetType: 'unknown' }
  ])
  await start()
  assert.equal(texts.length, 2)
  assert.ok(texts.every(text => text.includes('1-hour heads-up')))
})

async function backoffFixture(t, readCodexUsage) {
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const origDateNow = Date.now
  let now = expiry - 50 * minute
  let nextId = 1
  const timers = new Map()
  const delays = []
  const audits = []
  const texts = []
  const db = new Map()
  const bus = new EventEmitter()

  globalThis.setTimeout = (fn, ms = 0) => {
    const id = nextId++
    const delay = Math.max(0, Number(ms) || 0)
    delays.push(delay)
    timers.set(id, { at: now + delay, fn })
    return { id, unref() { return this }, ref() { return this } }
  }
  globalThis.clearTimeout = (handle) => {
    if (handle && typeof handle === 'object' && 'id' in handle) timers.delete(handle.id)
  }
  Date.now = () => now

  const mod = await loadModule('src/main/reset-reminders.ts', {
    './bus': { bus },
    './config': { cfg: () => ({ timezone: 'UTC' }) },
    './codex-resets': { readCodexUsage },
    './db': {
      audit: (...args) => audits.push(args),
      kvGet: key => structuredClone(db.get(key)),
      kvSet: (key, value) => db.set(key, structuredClone(value))
    },
    './gateways': { deliver: async (_name, _target, text) => { texts.push(text) } },
    './gateways/sender-auth': { ownerPhone: () => 'owner', ownerSlack: () => 'U0123ABCD', setOwnerIds: () => ({ phone: null, slack: null }) }
  })

  t.after(() => {
    mod.stopResetReminders()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    Date.now = origDateNow
  })

  const flush = async () => { for (let i = 0; i < 6; i++) await tick() }
  const fireNext = async () => {
    let earliest = null
    for (const [id, entry] of timers) {
      if (!earliest || entry.at < earliest.at) earliest = { id, ...entry }
    }
    assert.ok(earliest, 'expected a scheduled timer')
    timers.delete(earliest.id)
    now = earliest.at
    earliest.fn()
    await flush()
  }

  return { mod, bus, delays, audits, texts, flush, fireNext, timers }
}

test('backs off exponentially up to 30m when Codex is unavailable and resets on success', async t => {
  let available = false
  const { mod, delays, flush, fireNext } = await backoffFixture(t, async () =>
    available
      ? { available: true, rateLimitResetCredits: { credits: [] } }
      : { available: false, reason: 'Codex is not signed in with a ChatGPT subscription.' }
  )
  mod.startResetReminders()
  await flush()
  for (let i = 0; i < 7; i++) await fireNext()
  assert.deepEqual(delays, [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000, 1_800_000, 1_800_000])

  // Successful read resets backoff and restores 6-hour steady-state polling.
  available = true
  await fireNext()
  assert.equal(delays.at(-1), 6 * 60 * minute)

  // Next failure starts back at 30s, not 30m.
  available = false
  await fireNext()
  assert.equal(delays.at(-1), 30_000)
})

test('backs off exponentially when check throws unexpectedly', async t => {
  const { mod, delays, audits, flush, fireNext } = await backoffFixture(t, async () => {
    throw new Error('RPC crashed')
  })
  mod.startResetReminders()
  await flush()
  for (let i = 0; i < 6; i++) await fireNext()
  assert.deepEqual(delays, [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000, 1_800_000])
  assert.equal(audits.length, 7)
})

test('resets backoff on resume, codex sign-in, and gateway reconnect without spurious resets', async t => {
  let available = false
  let calls = 0
  const { mod, bus, delays, texts, flush, fireNext } = await backoffFixture(t, async () => {
    calls++
    return available
      ? { available: true, rateLimitResetCredits: { credits: [credit] } }
      : { available: false, reason: 'network down' }
  })
  mod.startResetReminders()
  await flush()
  for (let i = 0; i < 5; i++) await fireNext()
  assert.equal(delays.at(-1), 1_800_000)

  // Unrelated auth events and steady running gateway updates must not reset backoff.
  const callsBefore = calls
  bus.emit('auth:changed', { provider: 'claude', ok: true })
  bus.emit('auth:changed', { provider: 'codex', ok: false })
  bus.emit('gateway:update', [{ name: 'slack', state: 'running' }])
  bus.emit('gateway:update', [{ name: 'slack', state: 'running' }])
  await flush()
  assert.equal(calls, callsBefore)

  // Dropped connection -> gateway reconnect recovers promptly.
  bus.emit('gateway:update', [{ name: 'slack', state: 'error' }])
  available = true
  bus.emit('gateway:update', [{ name: 'slack', state: 'running' }])
  await flush()
  assert.equal(calls, callsBefore + 1)
  assert.equal(texts.length, 1)
  // Credit expires at `expiry`; current virtual time is after 5 backoff steps from `expiry - 50m`,
  // so the next wake is scheduled at the exact 1-minute lead window (not every 5m, not 6h).
  assert.ok(delays.at(-1) > 0 && delays.at(-1) < 50 * minute)

  // Back off again, then recover on codex sign-in.
  available = false
  for (let i = 0; i < 6; i++) await fireNext()
  assert.equal(delays.at(-1), 1_800_000)
  available = true
  bus.emit('auth:changed', { provider: 'codex', ok: true })
  await flush()
  // Credit is now expired or past all leads, so steady-state poll is 6 hours.
  assert.equal(delays.at(-1), 6 * 60 * minute)

  // Back off again, then simulate powerMonitor resume (external checkResetReminders).
  available = false
  for (let i = 0; i < 6; i++) await fireNext()
  assert.equal(delays.at(-1), 1_800_000)
  // Even if the immediate resume check fails while Wi-Fi is still waking, retry starts at 30s.
  await mod.checkResetReminders()
  await flush()
  assert.equal(delays.at(-1), 30_000)
})

test('recovery signal during an in-flight check triggers an immediate recheck instead of backing off', async t => {
  const first = deferred()
  let calls = 0
  const { mod, bus, delays, flush, fireNext } = await backoffFixture(t, async () => {
    calls++
    if (calls === 1) return first.promise
    return { available: true, rateLimitResetCredits: { credits: [] } }
  })
  mod.startResetReminders()
  await flush()
  assert.equal(calls, 1)

  // Sign-in finishes while the previous check is still in flight.
  bus.emit('auth:changed', { provider: 'codex', ok: true })
  first.resolve({ available: false, reason: 'stale unsigned check' })
  await flush()
  assert.equal(delays.at(-1), 0)

  await fireNext()
  assert.equal(calls, 2)
  assert.equal(delays.at(-1), 6 * 60 * minute)
})

test('not-installed Codex backs off cleanly and stopResetReminders removes bus listeners', async t => {
  const realCodexResets = await loadModule('src/main/codex-resets.ts', {
    './auth': { codexBinary: () => null },
    './paths': { loadLoginEnv: async () => {} },
    './config': { cfg: () => ({ timezone: 'UTC' }) },
    './env': { agentEnv: () => ({}) },
    './paths': { loadLoginEnv: async () => {} }
  })
  const { mod, bus, delays, flush, fireNext } = await backoffFixture(t, () => realCodexResets.readCodexUsage())
  mod.startResetReminders()
  await flush()
  for (let i = 0; i < 5; i++) await fireNext()
  assert.deepEqual(delays, [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000])
  assert.equal(bus.listenerCount('auth:changed'), 1)
  assert.equal(bus.listenerCount('gateway:update'), 1)
  assert.equal(bus.listenerCount('config:changed'), 1)
  assert.equal(bus.listenerCount('codex:rateLimits'), 1)

  mod.stopResetReminders()
  assert.equal(bus.listenerCount('auth:changed'), 0)
  assert.equal(bus.listenerCount('gateway:update'), 0)
  assert.equal(bus.listenerCount('config:changed'), 0)
  assert.equal(bus.listenerCount('codex:rateLimits'), 0)
})

test('piggybacks on codex:rateLimits snapshots from active runs without spawning extra checks', async t => {
  let calls = 0
  const { mod, bus, delays, texts, flush } = await backoffFixture(t, async () => {
    calls++
    return { available: true, rateLimitResetCredits: { credits: [] } }
  })
  mod.startResetReminders()
  await flush()
  assert.equal(calls, 1)
  assert.equal(delays.at(-1), 6 * 60 * minute)

  // Snapshot without a credits array (e.g. partial rateLimits/updated notification) is ignored.
  bus.emit('codex:rateLimits', { rateLimits: { primary: { usedPercent: 50 } } })
  await flush()
  assert.equal(calls, 1)
  assert.equal(texts.length, 0)
  assert.equal(delays.length, 1)

  // Snapshot with a live credit delivers any crossed reminder and tightens the timer to the next lead window.
  bus.emit('codex:rateLimits', { rateLimitResetCredits: { credits: [credit] } })
  await flush()
  assert.equal(calls, 1, 'must not spawn readCodexUsage when piggybacking on a run snapshot')
  assert.equal(texts.length, 1)
  assert.match(texts[0], /1-hour heads-up/)
  assert.equal(delays.at(-1), 49 * minute)
})

test('randomized parity: 6h poll + exact lead windows delivers identical reminders to 5m polling', async t => {
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const origDateNow = Date.now
  const base = Date.UTC(2027, 2, 1, 0, 0, 0)
  // Deterministic PRNG (LCG) for reproducible randomized parity testing.
  let seed = 0x10a1beef
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000 }
  const credits = Array.from({ length: 12 }, (_, i) => ({
    id: `rand-${i}`,
    status: rand() < 0.85 ? 'available' : 'redeemed',
    resetType: rand() < 0.9 ? 'codexRateLimits' : 'other',
    expiresAt: Math.floor((base + (10 + Math.floor(rand() * 30 * 60)) * minute) / 1000)
  }))

  // Reference oracle: compute exact reminder timestamps for each live credit over [base, base + 48h].
  const expected = []
  const leads = [minute, 60 * minute, 24 * 60 * minute]
  for (const c of credits) {
    if (c.status !== 'available' || c.resetType !== 'codexRateLimits') continue
    const exp = c.expiresAt * 1000
    const crossedAtBoot = leads.find((l) => exp - l <= base)
    if (crossedAtBoot) expected.push({ at: base, lead: crossedAtBoot, exp })
    for (const l of leads) {
      if (exp - l > base) expected.push({ at: exp - l, lead: l, exp })
    }
  }
  expected.sort((a, b) => a.at - b.at || a.exp - b.exp || a.lead - b.lead)

  let now = base
  let nextId = 1
  const timers = new Map()
  const delivered = []
  const db = new Map()
  let polls = 0

  globalThis.setTimeout = (fn, ms = 0) => {
    const id = nextId++
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn })
    return { id, unref() { return this }, ref() { return this } }
  }
  globalThis.clearTimeout = (h) => { if (h && typeof h === 'object' && 'id' in h) timers.delete(h.id) }
  Date.now = () => now

  const mod = await loadModule('src/main/reset-reminders.ts', {
    './bus': { bus: new EventEmitter() },
    './config': { cfg: () => ({ timezone: 'UTC' }) },
    './codex-resets': { readCodexUsage: async () => { polls++; return { available: true, rateLimitResetCredits: { credits } } } },
    './db': { audit() {}, kvGet: k => structuredClone(db.get(k)), kvSet: (k, v) => db.set(k, structuredClone(v)) },
    './gateways': { deliver: async (_g, _to, text) => { delivered.push({ at: now, text }) } },
    './gateways/sender-auth': { ownerPhone: () => 'owner', ownerSlack: () => 'U0123ABCD', setOwnerIds: () => ({ phone: null, slack: null }) }
  })
  t.after(() => {
    mod.stopResetReminders()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    Date.now = origDateNow
  })

  mod.startResetReminders()
  for (let i = 0; i < 6; i++) await tick()
  const end = base + 48 * 60 * minute
  while (true) {
    let earliest = null
    for (const [id, entry] of timers) {
      if (entry.at <= end && (!earliest || entry.at < earliest.at)) earliest = { id, ...entry }
    }
    if (!earliest) break
    timers.delete(earliest.id)
    now = earliest.at
    earliest.fn()
    for (let i = 0; i < 6; i++) await tick()
  }

  assert.equal(delivered.length, expected.length)
  assert.deepEqual(delivered.map((d) => d.at).sort((a, b) => a - b), expected.map((e) => e.at))
  assert.ok(polls < 60, `expected far fewer polls than 576 (5m over 48h), got ${polls}`)
})

test('quota-only reply without credit details backs off instead of sleeping 6 hours', async t => {
  let reply = { available: true, rateLimitResetCredits: null }
  const { mod, delays, flush, fireNext } = await backoffFixture(t, async () => reply)
  mod.startResetReminders()
  await flush()
  assert.equal(delays.at(-1), 30_000)

  reply = { available: true, rateLimitResetCredits: { availableCount: 1, credits: null } }
  await fireNext()
  assert.equal(delays.at(-1), 60_000)

  reply = { available: true, rateLimitResetCredits: { credits: [] } }
  await fireNext()
  assert.equal(delays.at(-1), 6 * 60 * minute)
})
