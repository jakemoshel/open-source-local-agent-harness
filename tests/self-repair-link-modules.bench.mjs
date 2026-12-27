import { cpSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

/**
 * Benchmarks self-repair worktree dependency setup (`linkModules`) on the real
 * 25k+ file / ~835 MB `node_modules` tree.
 *
 * Measures both wall time and main-thread event-loop block (max timer lag +
 * perf_hooks monitorEventLoopDelay) across:
 *   - read-only worktree (discovery / verify / revert) with matching lockfile
 *   - writable repair worktree with matching lockfile
 *   - lockfile mismatch (triggers npm ci path, mocked for offline determinism)
 *   - full 3-worktree RSI cycle (discovery + repair + verify)
 *   - concurrent event-loop responsiveness during repair copy
 *
 * Usage:
 *   node tests/self-repair-link-modules.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/self-repair-link-modules.bench.mjs
 */

const realModules = realpathSync(resolve('node_modules'))
const realSrc = dirname(realModules)
const realLock = readFileSync(join(realSrc, 'package-lock.json'), 'utf8')

// Load self-repair.ts with minimal mocks so we call the real linkModules when exported,
// or fall back to the exact main-branch implementation when benchmarking unmodified main.
let npmCiCalls = 0
const selfRepair = await loadModule('src/main/self-repair.ts', {
  electron: { app: { isPackaged: false } },
  './db': { audit() {}, kvGet: () => null, kvSet() {} },
  './bus': { bus: { on() {} } },
  './rsi-metrics': { recordRsiMetric() {}, rsiStatistics: () => [] },
  './config': { cfg: () => ({ update: { branch: 'main' }, defaultProvider: 'claude', selfRepair: { enabled: true } }) },
  './env': { readEnvFile: () => ({}) },
  './gateways': { deliver: async () => {} },
  './faults': { recordFault() {}, getFault: () => null, reopenInterruptedFaults() {}, nextDueFault: () => null, listFaults: () => [], updateFault() {} },
  './improvement': { noteLesson() {}, readImprovement: () => '' },
  './paths': { paths: { home: tmpdir() }, loadLoginEnv: async () => {} },
  './runs': { providerAvailableAt: () => 0, startRun: () => ({ id: 'r1' }), waitForRun: async () => ({ status: 'succeeded', result: '{}' }) },
  './updater': { buildEnv: () => process.env, checkForUpdates: async () => ({}), sourceDir: () => realSrc }
})

const hasOptimizedLinkModules = typeof selfRepair.linkModules === 'function'

async function baselineLinkModules(src, dir) {
  if (existsSync(join(dir, 'node_modules'))) return
  const lock = (d) => existsSync(join(d, 'package-lock.json')) ? readFileSync(join(d, 'package-lock.json'), 'utf8') : ''
  if (existsSync(join(src, 'node_modules')) && lock(src) === lock(dir)) {
    cpSync(join(src, 'node_modules'), join(dir, 'node_modules'), { recursive: true, mode: constants.COPYFILE_FICLONE })
  } else {
    npmCiCalls++
  }
}

async function runLinkModules(src, dir, mode) {
  if (hasOptimizedLinkModules) {
    return selfRepair.linkModules(src, dir, mode)
  }
  return baselineLinkModules(src, dir)
}

async function measureWithEventLoop(fn) {
  const h = monitorEventLoopDelay({ resolution: 1 })
  h.enable()
  let lastTick = performance.now()
  let maxTimerLagMs = 0
  let ticks = 0
  const timer = setInterval(() => {
    const now = performance.now()
    const lag = now - lastTick - 5
    if (lag > maxTimerLagMs) maxTimerLagMs = lag
    lastTick = now
    ticks++
  }, 5)
  // Let the timer fire once before starting so baseline is warm.
  await new Promise((r) => setTimeout(r, 10))
  lastTick = performance.now()
  maxTimerLagMs = 0
  ticks = 0
  h.reset()

  const start = performance.now()
  await fn()
  const wallMs = performance.now() - start

  // Give one final tick to observe any lag accumulated right before return.
  await new Promise((r) => setTimeout(r, 10))
  clearInterval(timer)
  h.disable()

  const elMaxMs = h.max / 1e6
  const elP99Ms = h.percentile(99) / 1e6
  return {
    wallMs: Number(wallMs.toFixed(3)),
    maxBlockMs: Number(Math.max(maxTimerLagMs, elMaxMs).toFixed(3)),
    elP99Ms: Number(elP99Ms.toFixed(3)),
    timerTicksDuringOp: ticks
  }
}

function makeWorktreeDir(root, name, lockContent = realLock) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package-lock.json'), lockContent)
  return dir
}

const benchRoot = mkdtempSync(join(tmpdir(), 'jarvis-link-bench-'))
try {
  // 1. Read-only discovery/verify worktree (first / cold-ish)
  const roDir1 = makeWorktreeDir(benchRoot, 'ro-1')
  const roCold = await measureWithEventLoop(() => runLinkModules(realSrc, roDir1, 'readonly'))
  const roIsSymlink = lstatSync(join(roDir1, 'node_modules')).isSymbolicLink()

  // 2. Read-only discovery/verify worktree (warm, median of 3)
  const roWarmRuns = []
  for (let i = 0; i < 3; i++) {
    const d = makeWorktreeDir(benchRoot, `ro-warm-${i}`)
    roWarmRuns.push(await measureWithEventLoop(() => runLinkModules(realSrc, d, 'readonly')))
  }
  roWarmRuns.sort((a, b) => a.wallMs - b.wallMs)
  const roWarm = roWarmRuns[1]

  // 3. Writable repair worktree (isolated copy, must not symlink)
  const rwDir = makeWorktreeDir(benchRoot, 'rw-1')
  const rwResult = await measureWithEventLoop(() => runLinkModules(realSrc, rwDir, 'writable'))
  const rwIsSymlink = lstatSync(join(rwDir, 'node_modules')).isSymbolicLink()

  // 4. Full 3-worktree RSI cycle (discovery [writable] + repair [writable] + verify baseline [writable])
  const cycleDisc = makeWorktreeDir(benchRoot, 'cycle-disc')
  const cycleFix = makeWorktreeDir(benchRoot, 'cycle-fix')
  const cycleBase = makeWorktreeDir(benchRoot, 'cycle-base')
  const cycle = await measureWithEventLoop(async () => {
    await runLinkModules(realSrc, cycleDisc, 'writable')
    await runLinkModules(realSrc, cycleFix, 'writable')
    await runLinkModules(realSrc, cycleBase, 'writable')
  })

  // 5. Lockfile mismatch (triggers async npm ci fallback via fast offline shim)
  const fakeBin = join(benchRoot, 'fake-bin')
  mkdirSync(fakeBin, { recursive: true })
  writeFileSync(join(fakeBin, 'npm'), '#!/bin/sh\nmkdir -p node_modules\necho ok > node_modules/.ci-ok\n', { mode: 0o755 })
  const prevPath = process.env.PATH
  process.env.PATH = `${fakeBin}:${prevPath}`
  let lockfileMismatch
  try {
    const mmDir = makeWorktreeDir(benchRoot, 'lockfile-mismatch', '{"lockfileVersion":3,"changed":true}')
    lockfileMismatch = await measureWithEventLoop(() => runLinkModules(realSrc, mmDir, 'writable'))
    lockfileMismatch.ranNpmCi = existsSync(join(mmDir, 'node_modules', '.ci-ok')) || npmCiCalls > 0
  } finally {
    process.env.PATH = prevPath
  }

  // 6. Cleanup time (symlink unlink vs copied dir)
  const roCleanup = await measureWithEventLoop(async () => {
    rmSync(roDir1, { recursive: true, force: true })
  })

  const report = {
    mode: hasOptimizedLinkModules ? 'optimized' : 'baseline',
    sourceModules: realModules,
    revertReadonlyCold: { ...roCold, isSymlink: roIsSymlink },
    revertReadonlyWarmMedian: roWarm,
    isolatedWorktree: { ...rwResult, isSymlink: rwIsSymlink },
    fullRsiCycle3Worktrees: cycle,
    lockfileMismatch,
    readonlyCleanup: roCleanup,
    // Standard RSI benchmark JSON fields (lowerIsBetter: true, main-thread block on isolated worktree)
    value: rwResult.maxBlockMs,
    lowerIsBetter: true
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  rmSync(benchRoot, { recursive: true, force: true })
}
