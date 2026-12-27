import { spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { loadModule, tick } from './load-module.mjs'

const HOUR = 60 * 60_000

/** Measure real subprocess spawn cost (bare node child exiting like an unsigned-in codex app-server). */
async function measureSpawnCost(runs, delayMs = 0) {
  const script = delayMs > 0
    ? `setTimeout(() => { const u = process.cpuUsage(); process.stdout.write(JSON.stringify(u)); process.exit(1) }, ${delayMs})`
    : `const u = process.cpuUsage(); process.stdout.write(JSON.stringify(u)); process.exit(1)`
  const wallSamples = []
  const cpuSamples = []
  for (let i = 0; i < runs; i++) {
    const parentCpu0 = process.cpuUsage()
    const t0 = performance.now()
    const childCpuUs = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (c) => { out += c })
      child.on('error', reject)
      child.on('close', () => {
        try {
          const u = JSON.parse(out)
          resolve((u.user ?? 0) + (u.system ?? 0))
        } catch {
          resolve(0)
        }
      })
    })
    const wallMs = performance.now() - t0
    const parentCpu = process.cpuUsage(parentCpu0)
    const totalCpuMs = (parentCpu.user + parentCpu.system + childCpuUs) / 1000
    wallSamples.push(wallMs)
    cpuSamples.push(totalCpuMs)
  }
  const median = (xs) => {
    const s = [...xs].sort((a, b) => a - b)
    return s[Math.floor(s.length / 2)]
  }
  return { medianWallMs: +median(wallSamples).toFixed(2), medianCpuMs: +median(cpuSamples).toFixed(2) }
}

/** Run reset-reminders.ts against a deterministic virtual timer queue. */
async function simulate(readCodexUsage, runFn) {
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  let now = Date.UTC(2027, 0, 1, 0, 0, 0)
  let nextId = 1
  const timers = new Map()
  const delays = []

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

  const origDateNow = Date.now
  Date.now = () => now

  const db = new Map()
  const audits = []
  const mod = await loadModule('src/main/reset-reminders.ts', {
    './config': { cfg: () => ({ timezone: 'UTC' }) },
    './codex-resets': { readCodexUsage },
    './db': {
      audit: (...args) => audits.push(args),
      kvGet: (k) => structuredClone(db.get(k)),
      kvSet: (k, v) => db.set(k, structuredClone(v))
    },
    './gateways': { deliver: async () => undefined },
    './gateways/sender-auth': { ownerPhone: () => 'owner', ownerSlack: () => 'U0123ABCD', setOwnerIds: () => ({ phone: null, slack: null }) }
  })

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await tick()
  }

  const advanceTo = async (targetMs) => {
    while (true) {
      let earliest = null
      for (const [id, entry] of timers) {
        if (entry.at <= targetMs && (!earliest || entry.at < earliest.at)) earliest = { id, ...entry }
      }
      if (!earliest) break
      timers.delete(earliest.id)
      now = earliest.at
      earliest.fn()
      await flushMicrotasks()
    }
    now = targetMs
  }

  try {
    return await runFn({ mod, delays, audits, flushMicrotasks, advanceTo, getNow: () => now })
  } finally {
    mod.stopResetReminders()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    Date.now = origDateNow
  }
}

// 1. Measure real child-process spawn overhead (bare node exit + slow 50ms dropped connection).
const fastSpawn = await measureSpawnCost(10, 0)
const slowSpawn = await measureSpawnCost(10, 50)

// 2. Normal bad case: Codex unavailable (not signed in / network down) over 2 simulated hours.
let unavailableCalls = 0
const unavailable = await simulate(async () => {
  unavailableCalls++
  return { available: false, reason: 'Codex is not signed in with a ChatGPT subscription.' }
}, async ({ mod, delays, flushMicrotasks, advanceTo, getNow }) => {
  const t0 = getNow()
  mod.startResetReminders()
  await flushMicrotasks()
  await advanceTo(t0 + HOUR)
  const hour1Calls = unavailableCalls
  await advanceTo(t0 + 2 * HOUR)
  const hour2Calls = unavailableCalls - hour1Calls
  return {
    observedDelaysMs: delays.slice(0, 8),
    hour1Spawns: hour1Calls,
    steadyStateSpawnsPerHour: hour2Calls
  }
})

// 3. Bad condition: Codex not installed (uses real codex-resets.ts with codexBinary: () => null).
const realCodexResets = await loadModule('src/main/codex-resets.ts', {
  './auth': { codexBinary: () => null },
  './config': { cfg: () => ({ timezone: 'UTC' }) },
  './env': { agentEnv: () => ({}) }
})
let notInstalledCalls = 0
const notInstalled = await simulate(async () => {
  notInstalledCalls++
  return realCodexResets.readCodexUsage()
}, async ({ mod, delays, flushMicrotasks, advanceTo, getNow }) => {
  const t0 = getNow()
  mod.startResetReminders()
  await flushMicrotasks()
  await advanceTo(t0 + HOUR)
  const h1 = notInstalledCalls
  await advanceTo(t0 + 2 * HOUR)
  return {
    observedDelaysMs: delays.slice(0, 8),
    hour1Checks: h1,
    steadyStateChecksPerHour: notInstalledCalls - h1
  }
})

// 4. Bad condition: Dropped connection (offline 2h -> back online -> brief transient error).
let online = false
let droppedCalls = 0
const droppedConn = await simulate(async () => {
  droppedCalls++
  return online
    ? { available: true, rateLimitResetCredits: { credits: [] } }
    : { available: false, reason: 'network down' }
}, async ({ mod, delays, flushMicrotasks, advanceTo, getNow }) => {
  const t0 = getNow()
  mod.startResetReminders()
  await flushMicrotasks()
  await advanceTo(t0 + 2 * HOUR)
  const offlineCalls = droppedCalls
  const delayAtCapMs = delays[delays.length - 1]
  // Network comes back + resume/recovery trigger fires.
  online = true
  await mod.checkResetReminders()
  await flushMicrotasks()
  const delayAfterRecoveryMs = delays[delays.length - 1]
  // Transient error right after recovery should start fresh at 30s, not 30m.
  online = false
  await mod.checkResetReminders()
  await flushMicrotasks()
  const delayAfterFreshFailureMs = delays[delays.length - 1]
  return { offlineCallsOver2h: offlineCalls, delayAtCapMs, delayAfterRecoveryMs, delayAfterFreshFailureMs }
})

// 5. Bad condition: Throwing check() (unexpected crash/rejection).
let throwCalls = 0
const throwing = await simulate(async () => {
  throwCalls++
  throw new Error('RPC crash')
}, async ({ mod, delays, flushMicrotasks, advanceTo, getNow }) => {
  const t0 = getNow()
  mod.startResetReminders()
  await flushMicrotasks()
  await advanceTo(t0 + HOUR)
  const h1 = throwCalls
  await advanceTo(t0 + 2 * HOUR)
  return { observedDelaysMs: delays.slice(0, 8), steadyStateRetriesPerHour: throwCalls - h1 }
})

// 6. Bad condition: Huge account (500 banked credits, 100x typical).
const nowSec = Math.floor(Date.UTC(2027, 0, 1) / 1000)
const hugeCredits = Array.from({ length: 500 }, (_, i) => ({
  id: `credit-${i}`,
  status: 'available',
  resetType: 'codexRateLimits',
  expiresAt: nowSec + 48 * 3600 + i * 60
}))
const hugeAccount = await simulate(async () => ({
  available: true,
  rateLimitResetCredits: { credits: hugeCredits }
}), async ({ mod, delays, flushMicrotasks }) => {
  mod.startResetReminders()
  await flushMicrotasks()
  const samples = []
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now()
    await mod.checkResetReminders()
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  return { credits: hugeCredits.length, medianCheckMs: +samples[2].toFixed(3), nextPollDelayMs: delays[delays.length - 1] }
})

const summary = {
  value: unavailable.steadyStateSpawnsPerHour,
  lowerIsBetter: true,
  spawnCost: { fastNodeChild: fastSpawn, slow50msChild: slowSpawn },
  unavailable: {
    ...unavailable,
    projectedCpuMsPerHour: +(unavailable.steadyStateSpawnsPerHour * fastSpawn.medianCpuMs).toFixed(1),
    projectedWallMsPerHour: +(unavailable.steadyStateSpawnsPerHour * fastSpawn.medianWallMs).toFixed(1),
    projectedSlowWallMsPerHour: +(unavailable.steadyStateSpawnsPerHour * slowSpawn.medianWallMs).toFixed(1)
  },
  notInstalled,
  droppedConnection: droppedConn,
  throwing,
  hugeAccount
}

console.log(JSON.stringify(summary, null, 2))
