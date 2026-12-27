import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

// Cold 4-turn reflection run model (from production telemetry / hunter cb0abfe6):
// Each reflection run spawns a cold small-model CLI session, reads/searches skills,
// and runs ~4 LLM turns / ~3 tool calls (~3.3s wall time per run).
const TURNS_PER_RUN = 4
const TOOL_CALLS_PER_RUN = 3
const WALL_SEC_PER_RUN = 3.3
const TURN_GROWTH_TOKENS = 420 // average tool output + assistant reply tokens appended per turn

function estimateBilledTokens(promptChars, staticPrefixChars, isCacheWarm) {
  const promptTokens = Math.ceil(promptChars / 4)
  const prefixTokens = Math.min(promptTokens, Math.ceil(staticPrefixChars / 4))
  // Across 4 turns, turn 1 sends full prompt; turns 2-4 re-send prompt + accumulated tool results.
  // Prompt cache reduces cached prefix input cost to 10% (Anthropic/OpenAI cached-input rate).
  let uncached = 0
  let cacheAware = 0
  for (let turn = 0; turn < TURNS_PER_RUN; turn++) {
    const turnInput = promptTokens + turn * TURN_GROWTH_TOKENS
    uncached += turnInput
    const cachedHit = turn > 0 || isCacheWarm ? prefixTokens : 0
    cacheAware += (turnInput - cachedHit) + Math.ceil(cachedHit * 0.1)
  }
  return { promptTokens, uncached, cacheAware }
}

function makeEvents(runId, rounds, frictionKind = 'clean') {
  const events = []
  for (let i = 0; i < rounds; i++) {
    const cmd = frictionKind === 'retry' && i === 3
      ? 'npm test -- --grep deploy'
      : frictionKind === 'retry' && i === 2
        ? 'npm test -- --grep deploy'
        : `step-${runId}-${i}`
    events.push({ type: 'tool_call', data: { id: `c-${i}`, name: 'shell', input: { command: cmd } } })
    const isError = frictionKind === 'tool_error' && i === 2
    events.push({
      type: 'tool_result',
      data: {
        id: `c-${i}`,
        isError,
        output: isError ? `Error: exit code 1 on ${cmd}` : `ok: ${cmd} completed cleanly`
      }
    })
  }
  if (frictionKind === 'correction') {
    events.push({
      type: 'user',
      data: { text: 'Actually use staging instead of prod next time', steering: true }
    })
  }
  return events
}

async function createEnv(configOverrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-learning-bench-'))
  const dbPath = join(dir, 'jarvis.sqlite')
  const bus = new EventEmitter()
  const dbMod = await loadModule('src/main/db.ts', {
    './paths': { paths: { db: dbPath, home: dir } },
    './bus': { bus }
  })
  const db = dbMod.openDb()
  const insertRun = db.prepare(
    `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at,request_key)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`
  )
  const insertEvent = db.prepare(
    `INSERT INTO events (run_id, seq, ts, type, data) VALUES (?,?,?,?,?)`
  )

  const config = {
    timezone: 'America/New_York',
    learning: {
      reflect: true,
      curate: false,
      curateCron: '0 18 * * 0',
      skillNudgeInterval: 10,
      ...configOverrides
    }
  }

  const startedRuns = []
  let nextRunOutcome = () => 'succeeded'
  let reflectSeq = 0

  const loadLearning = async () => {
    const rsiShared = await loadModule('src/shared/rsi.ts')
    const learning = await loadModule('src/main/learning.ts', {
      './bus': { bus },
      './config': { cfg: () => config },
      './db': dbMod,
      './skill-usage': { runSkillActivity: () => ({ loaded: false, saved: false }), evaluateSkills: () => [] },
      './memory': { listMemoryFiles: () => [] },
      './faults': { recordFault: () => null },
      './rsi': { rsiModel: () => ({ provider: 'codex', model: 'gpt-5-mini' }), assessmentInstructions: rsiShared.assessmentInstructions },
      './runs': {
        startRun: input => {
          const id = `reflect-${++reflectSeq}`
          const now = Date.now()
          const outcome = nextRunOutcome(input, id)
          insertRun.run(
            id, input.title ?? '↻ Reflect', input.provider ?? 'codex', input.model ?? 'gpt-5-mini',
            outcome, input.trigger ?? 'agent', null, null, input.cwd ?? '/tmp', input.prompt,
            null, input.parentRunId ?? null, outcome === 'succeeded' ? 'Reviewed' : null,
            outcome === 'failed' ? 'ECONNRESET: dropped connection' : null,
            null, now, now, outcome === 'running' ? null : now
          )
          startedRuns.push({ id, ...input, outcome })
          return { id }
        }
      }
    })
    return learning
  }

  const addTask = (id, { conv = 'chat:alex', rounds = 10, frictionKind = 'clean', createdAt = Date.now() } = {}) => {
    const prompt = `Complete engineering task ${id} with verification and summary`
    const result = `Completed task ${id} cleanly and verified output.`
    insertRun.run(
      id, `Task ${id}`, 'codex', 'gpt-5', 'succeeded', 'ui', null, conv, '/tmp',
      prompt, null, null, result, null, null, createdAt, createdAt, createdAt + 1000
    )
    const evs = makeEvents(id, rounds, frictionKind)
    evs.forEach((ev, seq) => insertEvent.run(id, seq + 1, createdAt + seq, ev.type, JSON.stringify(ev.data)))
    return dbMod.getRun(id)
  }

  const finishReflectionRun = (id, status = 'succeeded') => {
    db.prepare('UPDATE runs SET status = ?, finished_at = ? WHERE id = ?').run(status, Date.now(), id)
    const r = dbMod.getRun(id)
    bus.emit('run:finished', r, 'reflection')
  }

  const cleanup = () => {
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }

  return { dir, dbPath, bus, db, dbMod, config, startedRuns, loadLearning, addTask, finishReflectionRun, setNextRunOutcome: fn => { nextRunOutcome = fn }, cleanup }
}

function summarizeRuns(startedRuns, staticPrefix = '') {
  let totalPromptBytes = 0
  let totalPromptTokens = 0
  let totalUncachedTokens = 0
  let totalCacheAwareTokens = 0
  let immediateRuns = 0
  let dailyBatchRuns = 0
  let prefixMatches = 0

  for (let i = 0; i < startedRuns.length; i++) {
    const r = startedRuns[i]
    const len = r.prompt.length
    totalPromptBytes += len
    const matchesPrefix = staticPrefix ? r.prompt.startsWith(staticPrefix) : true
    if (matchesPrefix) prefixMatches++
    const prefixLen = matchesPrefix ? (staticPrefix ? staticPrefix.length : Math.min(len, 11_000)) : 0
    const { promptTokens, uncached, cacheAware } = estimateBilledTokens(len, prefixLen, i > 0 && matchesPrefix)
    totalPromptTokens += promptTokens
    totalUncachedTokens += uncached
    totalCacheAwareTokens += cacheAware
    if (String(r.title ?? '').includes('daily clean batch')) dailyBatchRuns++
    else immediateRuns++
  }

  const reflectionRuns = startedRuns.length
  return {
    reflectionRuns,
    coldSpawns: reflectionRuns,
    immediateRuns,
    dailyBatchRuns,
    llmTurns: reflectionRuns * TURNS_PER_RUN,
    toolCalls: reflectionRuns * TOOL_CALLS_PER_RUN,
    totalPromptBytes,
    avgPromptBytes: reflectionRuns ? Math.round(totalPromptBytes / reflectionRuns) : 0,
    totalPromptTokens,
    billedTokensUncached: totalUncachedTokens,
    billedTokensCacheAware: totalCacheAwareTokens,
    modelWallSec: Number((reflectionRuns * WALL_SEC_PER_RUN).toFixed(1)),
    prefixMatchRate: reflectionRuns ? Number((prefixMatches / reflectionRuns).toFixed(2)) : 1
  }
}

async function runWeekScenario(name, { days = 7, cleanPerDay, frictionPerDay, cleanByDay, frictionByDay, configOverrides = {} }) {
  const env = await createEnv(configOverrides)
  try {
    const learning = await env.loadLearning()
    learning.startLearning()
    const staticPrefix = learning.REFLECTION_STATIC_PREFIX ?? ''
    const frictionKinds = ['tool_error', 'correction', 'retry']

    const t0 = performance.now()
    let taskSeq = 0
    let totalClean = 0
    let totalFriction = 0
    for (let day = 0; day < days; day++) {
      const dayClean = cleanByDay ? cleanByDay[day] : cleanPerDay
      const dayFriction = frictionByDay ? frictionByDay[day] : frictionPerDay
      totalClean += dayClean
      totalFriction += dayFriction
      for (let i = 0; i < dayClean; i++) {
        const task = env.addTask(`d${day}-clean-${++taskSeq}`, { conv: `chat:user-${i % 3}`, rounds: 10, frictionKind: 'clean' })
        const prevCount = env.startedRuns.length
        env.bus.emit('run:finished', task, 'task')
        if (env.startedRuns.length > prevCount) {
          env.finishReflectionRun(env.startedRuns.at(-1).id, 'succeeded')
        }
      }
      for (let i = 0; i < dayFriction; i++) {
        const fk = frictionKinds[i % frictionKinds.length]
        const task = env.addTask(`d${day}-friction-${++taskSeq}`, { conv: `chat:friction-${i % 3}`, rounds: 10, frictionKind: fk })
        const prevCount = env.startedRuns.length
        env.bus.emit('run:finished', task, 'task')
        if (env.startedRuns.length > prevCount) {
          env.finishReflectionRun(env.startedRuns.at(-1).id, 'succeeded')
        }
      }
      // End of day: fire daily clean-task batch if supported
      if (typeof learning.reflectCleanBatch === 'function') {
        const prevCount = env.startedRuns.length
        learning.reflectCleanBatch({ force: true })
        if (env.startedRuns.length > prevCount) {
          env.finishReflectionRun(env.startedRuns.at(-1).id, 'succeeded')
        }
      }
    }
    const localCpuMs = Number((performance.now() - t0).toFixed(2))
    learning.stopLearning()
    return {
      scenario: name,
      tasks: totalClean + totalFriction,
      cleanTasks: totalClean,
      frictionTasks: totalFriction,
      localCpuMs,
      ...summarizeRuns(env.startedRuns, staticPrefix)
    }
  } finally {
    env.cleanup()
  }
}

async function runDroppedConnectionScenario() {
  const env = await createEnv()
  try {
    const learning = await env.loadLearning()
    learning.startLearning()
    if (typeof learning.reflectCleanBatch !== 'function') {
      learning.stopLearning()
      return { scenario: 'dropped-connection-batch', supported: false }
    }
    for (let i = 0; i < 8; i++) {
      const task = env.addTask(`drop-clean-${i}`, { conv: 'chat:alex', rounds: 10, frictionKind: 'clean' })
      env.bus.emit('run:finished', task, 'task')
    }
    const queueBefore = env.dbMod.kvGet('learning:clean-batch')?.pending?.length ?? 0
    // First batch attempt fails with dropped connection
    env.setNextRunOutcome(() => 'running')
    learning.reflectCleanBatch({ force: true })
    assert.equal(env.startedRuns.length, 1)
    env.finishReflectionRun(env.startedRuns[0].id, 'failed')
    const queueAfterDrop = env.dbMod.kvGet('learning:clean-batch')?.pending?.length ?? 0
    // Retry on recovery
    env.setNextRunOutcome(() => 'running')
    learning.reflectCleanBatch({ force: true })
    assert.equal(env.startedRuns.length, 2)
    env.finishReflectionRun(env.startedRuns[1].id, 'succeeded')
    const queueAfterRetry = env.dbMod.kvGet('learning:clean-batch')?.pending?.length ?? 0
    learning.stopLearning()
    return {
      scenario: 'dropped-connection-batch',
      supported: true,
      queueBefore,
      queueAfterDrop,
      queueAfterRetry,
      attempts: env.startedRuns.length,
      lostTasks: queueBefore - queueAfterDrop,
      recovered: queueAfterDrop === queueBefore && queueAfterRetry === 0
    }
  } finally {
    env.cleanup()
  }
}

async function runRestartScenario() {
  const env = await createEnv()
  try {
    let learning = await env.loadLearning()
    learning.startLearning()
    if (typeof learning.reflectCleanBatch !== 'function') {
      learning.stopLearning()
      return { scenario: 'restart-non-empty-queue', supported: false }
    }
    for (let i = 0; i < 6; i++) {
      const task = env.addTask(`restart-clean-${i}`, { conv: 'chat:alex', rounds: 10, frictionKind: 'clean' })
      env.bus.emit('run:finished', task, 'task')
    }
    const queuedBeforeRestart = env.dbMod.kvGet('learning:clean-batch')?.pending?.length ?? 0
    // Simulate process stop + cold restart with same SQLite DB
    learning.stopLearning()
    learning = await env.loadLearning()
    learning.startLearning()
    const queuedAfterRestart = env.dbMod.kvGet('learning:clean-batch')?.pending?.length ?? 0
    // Trigger daily batch after restart
    env.setNextRunOutcome(() => 'running')
    learning.reflectCleanBatch({ force: true })
    const runsAfterRestart = env.startedRuns.length
    if (runsAfterRestart > 0) env.finishReflectionRun(env.startedRuns.at(-1).id, 'succeeded')
    const queuedAfterDrain = env.dbMod.kvGet('learning:clean-batch')?.pending?.length ?? 0
    learning.stopLearning()
    return {
      scenario: 'restart-non-empty-queue',
      supported: true,
      queuedBeforeRestart,
      queuedAfterRestart,
      runsAfterRestart,
      queuedAfterDrain,
      preserved: queuedBeforeRestart === 6 && queuedAfterRestart === 6 && queuedAfterDrain === 0
    }
  } finally {
    env.cleanup()
  }
}

const results = [
  await runWeekScenario('normal-week (21 tasks: 17 clean + 4 friction)', { days: 7, cleanByDay: [3, 2, 3, 2, 3, 2, 2], frictionByDay: [1, 0, 1, 0, 1, 0, 1] }),
  await runWeekScenario('heavy-week (70 tasks: 56 clean + 14 friction)', { days: 7, cleanPerDay: 8, frictionPerDay: 2 }),
  await runWeekScenario('clean-only-week (56 clean tasks)', { days: 7, cleanPerDay: 8, frictionPerDay: 0 }),
  await runWeekScenario('huge-account-10x (700 tasks: 560 clean + 140 friction)', { days: 7, cleanPerDay: 80, frictionPerDay: 20 }),
  await runWeekScenario('huge-burst-100x-day (800 clean tasks in 1 day)', { days: 1, cleanPerDay: 800, frictionPerDay: 0 }),
  await runDroppedConnectionScenario(),
  await runRestartScenario()
]

console.log(JSON.stringify({ results }, null, 2))
