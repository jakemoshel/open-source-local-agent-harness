import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { loadModule, tick } from './load-module.mjs'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Measure real subprocess spawn cost (bare node child exiting like a CLI status check). */
async function measureSpawnCost(runs, delayMs = 0) {
  const script = delayMs > 0
    ? `setTimeout(() => { const u = process.cpuUsage(); process.stdout.write(JSON.stringify(u)); process.exit(0) }, ${delayMs})`
    : `const u = process.cpuUsage(); process.stdout.write(JSON.stringify(u)); process.exit(0)`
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

/** Deterministic virtual clock + timer queue supporting both setTimeout and setInterval. */
function createVirtualClock(startMs = Date.UTC(2027, 0, 1, 0, 0, 0)) {
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const origDateNow = Date.now

  let now = startMs
  let nextId = 1
  const timers = new Map()

  globalThis.setTimeout = (fn, ms = 0) => {
    const id = nextId++
    const delay = Math.max(0, Number(ms) || 0)
    timers.set(id, { at: now + delay, fn, interval: null })
    return { id, unref() { return this }, ref() { return this } }
  }
  globalThis.clearTimeout = (handle) => {
    if (handle && typeof handle === 'object' && 'id' in handle) timers.delete(handle.id)
  }
  globalThis.setInterval = (fn, ms = 0) => {
    const id = nextId++
    const interval = Math.max(1, Number(ms) || 1)
    timers.set(id, { at: now + interval, fn, interval })
    return { id, unref() { return this }, ref() { return this } }
  }
  globalThis.clearInterval = (handle) => {
    if (handle && typeof handle === 'object' && 'id' in handle) timers.delete(handle.id)
  }
  Date.now = () => now

  const flush = async () => {
    for (let i = 0; i < 8; i++) await tick()
  }

  const advanceTo = async (targetMs) => {
    while (true) {
      let earliest = null
      for (const [id, entry] of timers) {
        if (entry.at <= targetMs && (!earliest || entry.at < earliest.at)) earliest = { id, ...entry }
      }
      if (!earliest) break
      now = earliest.at
      if (earliest.interval !== null) {
        timers.set(earliest.id, { at: now + earliest.interval, fn: earliest.fn, interval: earliest.interval })
      } else {
        timers.delete(earliest.id)
      }
      earliest.fn()
      await flush()
    }
    now = targetMs
  }

  const restore = () => {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    Date.now = origDateNow
  }

  return { flush, advanceTo, getNow: () => now, restore }
}

/** Run both auth-watch (backed by real auth.ts) and reset-reminders over a virtual timeline. */
async function simulateIdleSystem({ claudeHandler, codexHandler, readCodexUsage, codexHome, claudeDir, runFn }) {
  const clock = createVirtualClock()
  const bus = new EventEmitter()
  const kv = new Map()
  const texts = []
  const audits = []
  let authCliSpawns = 0
  let resetCliSpawns = 0

  const execFile = () => { throw new Error('Use promisified execFile') }
  execFile[promisify.custom] = async (_bin, args) => {
    authCliSpawns++
    if (args[0] === 'login') return codexHandler()
    return claudeHandler()
  }

  const authMod = await loadModule('src/main/auth.ts', {
    'node:child_process': { execFile },
    './config': { cfg: () => ({ providers: { claude: { executable: '/bin/echo' }, codex: { executable: '/bin/echo' } } }) },
    './env': { agentEnv: () => ({ CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir }) },
    './paths': { expandHome: (p) => p, which: () => null, loadLoginEnv: async () => {} }
  })

  const authWatch = await loadModule('src/main/auth-watch.ts', {
    './auth': authMod,
    './bus': { bus },
    './env': { agentEnv: () => ({ CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir }) },
    './db': {
      audit: (...args) => audits.push(args),
      kvGet: (k) => structuredClone(kv.get(k)),
      kvSet: (k, v) => kv.set(k, structuredClone(v))
    },
    './gateways': { deliver: async (_g, _to, text) => { texts.push({ at: clock.getNow(), text }) } },
    './gateways/sender-auth': { ownerPhone: () => 'owner', ownerSlack: () => 'U0123ABCD', setOwnerIds: () => ({ phone: null, slack: null }) }
  })

  const resetReminders = await loadModule('src/main/reset-reminders.ts', {
    './bus': { bus },
    './config': { cfg: () => ({ timezone: 'UTC' }) },
    './codex-resets': {
      readCodexUsage: async () => {
        resetCliSpawns++
        return readCodexUsage()
      }
    },
    './db': {
      audit: (...args) => audits.push(args),
      kvGet: (k) => structuredClone(kv.get(k)),
      kvSet: (k, v) => kv.set(k, structuredClone(v))
    },
    './gateways': { deliver: async (_g, _to, text) => { texts.push({ at: clock.getNow(), text }) } },
    './gateways/sender-auth': { ownerPhone: () => 'owner', ownerSlack: () => 'U0123ABCD', setOwnerIds: () => ({ phone: null, slack: null }) }
  })

  try {
    return await runFn({
      clock, bus, authMod, authWatch, resetReminders, texts, audits,
      counts: () => ({ authCliSpawns, resetCliSpawns, total: authCliSpawns + resetCliSpawns }),
      resetCounts: () => { authCliSpawns = 0; resetCliSpawns = 0 }
    })
  } finally {
    authWatch.stopAuthWatch()
    resetReminders.stopResetReminders()
    clock.restore()
  }
}

const tmpDir = mkdtempSync(join(tmpdir(), 'jarvis-idle-bench-'))
const codexHome = join(tmpDir, 'codex')
const claudeDir = join(tmpDir, 'claude')
const { mkdirSync } = await import('node:fs')
mkdirSync(codexHome, { recursive: true })
mkdirSync(claudeDir, { recursive: true })
writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt' }))
writeFileSync(join(claudeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'ok' } }))

const healthyClaude = () => ({ stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' }), stderr: '' })
const healthyCodex = () => ({ stdout: '', stderr: 'Logged in using ChatGPT' })

try {
  // 0. Measure real subprocess spawn cost (fast + 150ms slow network).
  const fastSpawn = await measureSpawnCost(10, 0)
  const slowSpawn = await measureSpawnCost(6, 150)

  // 1. Normal condition: 24h steady-state idle (signed in, 0 banked credits, 0 user activity).
  const normal24h = await simulateIdleSystem({
    claudeHandler: healthyClaude,
    codexHandler: healthyCodex,
    readCodexUsage: async () => ({ available: true, rateLimitResetCredits: { credits: [] } }),
    codexHome,
    claudeDir,
    runFn: async ({ clock, authWatch, resetReminders, counts, resetCounts }) => {
      const t0 = clock.getNow()
      authWatch.startAuthWatch()
      resetReminders.startResetReminders()
      await clock.flush()
      const startup = counts()
      resetCounts()
      await clock.advanceTo(t0 + DAY)
      const steady24h = counts()
      return { startup, steady24h }
    }
  })

  // 2. Signed in with 3 banked credits expiring in 26h, 30h, 36h: verify reminders fire on time + count spawns.
  const withCredits24h = await simulateIdleSystem({
    claudeHandler: healthyClaude,
    codexHandler: healthyCodex,
    readCodexUsage: async () => {
      const baseSec = Math.floor(Date.UTC(2027, 0, 1) / 1000)
      return {
        available: true,
        rateLimitResetCredits: {
          credits: [
            { id: 'c1', status: 'available', resetType: 'codexRateLimits', expiresAt: baseSec + 25 * 3600 },
            { id: 'c2', status: 'available', resetType: 'codexRateLimits', expiresAt: baseSec + 12 * 3600 },
            { id: 'c3', status: 'available', resetType: 'codexRateLimits', expiresAt: baseSec + 2 * 3600 }
          ]
        }
      }
    },
    codexHome,
    claudeDir,
    runFn: async ({ clock, authWatch, resetReminders, counts, resetCounts, texts }) => {
      const t0 = clock.getNow()
      authWatch.startAuthWatch()
      resetReminders.startResetReminders()
      await clock.flush()
      resetCounts()
      await clock.advanceTo(t0 + DAY)
      // c1 crosses 24h (at +1h); c2 crosses 24h (at t0), 1h (at +11h), 1m (at +11h59m); c3 crosses 1h (at +1h), 1m (at +1h59m).
      return { steady24h: counts(), remindersSent: texts.length }
    }
  })

  // 3. Bad condition: Huge account (500 banked credits, 100x normal).
  const hugeAccount24h = await simulateIdleSystem({
    claudeHandler: healthyClaude,
    codexHandler: healthyCodex,
    readCodexUsage: async () => {
      const baseSec = Math.floor(Date.UTC(2027, 0, 1) / 1000)
      return {
        available: true,
        rateLimitResetCredits: {
          credits: Array.from({ length: 500 }, (_, i) => ({
            id: `huge-${i}`, status: 'available', resetType: 'codexRateLimits',
            expiresAt: baseSec + 48 * 3600 + i * 60
          }))
        }
      }
    },
    codexHome,
    claudeDir,
    runFn: async ({ clock, authWatch, resetReminders, counts, resetCounts }) => {
      const t0 = clock.getNow()
      authWatch.startAuthWatch()
      resetReminders.startResetReminders()
      await clock.flush()
      resetCounts()
      const wall0 = performance.now()
      await clock.advanceTo(t0 + DAY)
      const simWallMs = +(performance.now() - wall0).toFixed(2)
      return { credits: 500, steady24h: counts(), simWallMs }
    }
  })

  // 4. Bad condition: Dropped connection / hung CLI for 24h (auth unknown + codex unavailable).
  const droppedConnection24h = await simulateIdleSystem({
    claudeHandler: () => { throw Object.assign(new Error('ETIMEDOUT'), { killed: true }) },
    codexHandler: () => { throw Object.assign(new Error('ETIMEDOUT'), { killed: true }) },
    readCodexUsage: async () => ({ available: false, reason: 'network down' }),
    codexHome,
    claudeDir,
    runFn: async ({ clock, authWatch, resetReminders, counts, resetCounts }) => {
      const t0 = clock.getNow()
      authWatch.startAuthWatch()
      resetReminders.startResetReminders()
      await clock.flush()
      resetCounts()
      await clock.advanceTo(t0 + DAY)
      return { steady24h: counts() }
    }
  })

  // 5. Auth logout detection latency: user logs out of Codex (modifies auth.json) at t=1h01m.
  let codexLoggedIn = true
  const logoutDetection = await simulateIdleSystem({
    claudeHandler: healthyClaude,
    codexHandler: () => {
      if (codexLoggedIn) return healthyCodex()
      throw Object.assign(new Error('Not logged in'), { code: 1, stdout: '', stderr: 'Not logged in' })
    },
    readCodexUsage: async () => ({ available: true, rateLimitResetCredits: { credits: [] } }),
    codexHome,
    claudeDir,
    runFn: async ({ clock, authWatch, resetReminders, texts }) => {
      const t0 = clock.getNow()
      authWatch.startAuthWatch()
      resetReminders.startResetReminders()
      await clock.flush()
      const logoutAt = t0 + HOUR + MINUTE
      await clock.advanceTo(logoutAt)
      codexLoggedIn = false
      writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: null, updated: Date.now() }))
      await clock.advanceTo(logoutAt + 3 * HOUR)
      const alert = texts.find((x) => x.text.includes('signed out'))
      return {
        detected: !!alert,
        detectionLatencyMin: alert ? +((alert.at - logoutAt) / MINUTE).toFixed(2) : null
      }
    }
  })

  const totalSpawns = normal24h.steady24h.total
  const summary = {
    value: totalSpawns,
    lowerIsBetter: true,
    spawnCost: { fastNodeChild: fastSpawn, slow150msChild: slowSpawn },
    normal24h: {
      ...normal24h,
      projectedDailyCpuMs: +(totalSpawns * fastSpawn.medianCpuMs).toFixed(1),
      projectedDailyWallMs: +(totalSpawns * fastSpawn.medianWallMs).toFixed(1),
      projectedDailySlowWallMs: +(totalSpawns * slowSpawn.medianWallMs).toFixed(1)
    },
    withCredits24h,
    hugeAccount24h,
    droppedConnection24h,
    logoutDetection
  }

  console.log(JSON.stringify(summary, null, 2))
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}
