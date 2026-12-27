import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { EventEmitter } from 'node:events'
import { loadModule } from './load-module.mjs'

process.env.JARVIS_TRANSIENT_RETRY_MS = '10'
process.env.JARVIS_HUNG_GRACE_MS = '50'

/**
 * Reproducible benchmark for prompt-cache stability and Codex warm-session reuse
 * across 24h clock ticks and memory edits.
 *
 * Loads real src/main/context.ts, src/main/memory.ts, src/main/runs.ts,
 * src/main/providers/codex.ts, src/main/providers/types.ts, and src/main/db.ts.
 *
 * Usage:
 *   node tests/prompt-cache-stability.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/prompt-cache-stability.bench.mjs
 */

const CHARS_PER_TOKEN = 4
// Published prompt-cache input pricing multipliers (relative to base uncached input token = 1.0):
// Anthropic: cache read = 0.10x, cache write (5m) = 1.25x, uncached new input = 1.00x
// OpenAI:    cache read = 0.25x, uncached input = 1.00x
function computePromptCacheCost(prevSysPrompt, nextSysPrompt, historyTokens, newTurnTokens) {
  const prevPrefixChars = prevSysPrompt.length
  const nextPrefixChars = nextSysPrompt.length
  let lcpChars = 0
  const maxLcp = Math.min(prevPrefixChars, nextPrefixChars)
  while (lcpChars < maxLcp && prevSysPrompt.charCodeAt(lcpChars) === nextSysPrompt.charCodeAt(lcpChars)) lcpChars++
  const sysPrefixIdentical = lcpChars === prevPrefixChars && prevPrefixChars === nextPrefixChars
  const prevSysTokens = Math.ceil(prevPrefixChars / CHARS_PER_TOKEN)
  const nextSysTokens = Math.ceil(nextPrefixChars / CHARS_PER_TOKEN)
  const totalPriorTokens = prevSysTokens + historyTokens
  const cachedTokens = sysPrefixIdentical
    ? totalPriorTokens
    : Math.floor(lcpChars / CHARS_PER_TOKEN)
  const rewrittenTokens = sysPrefixIdentical
    ? 0
    : Math.max(0, (nextSysTokens + historyTokens) - cachedTokens)
  const cacheHitPct = totalPriorTokens > 0 ? (cachedTokens / totalPriorTokens) * 100 : 100
  const anthropicBilled = Math.round(cachedTokens * 0.10 + rewrittenTokens * 1.25 + newTurnTokens * 1.0)
  const openaiBilled = Math.round(cachedTokens * 0.25 + rewrittenTokens * 1.0 + newTurnTokens * 1.0)
  return {
    sysPrefixIdentical,
    lcpChars,
    totalPriorTokens,
    cachedTokens,
    rewrittenTokens,
    newTurnTokens,
    cacheHitPct: Number(cacheHitPct.toFixed(1)),
    anthropicBilled,
    openaiBilled
  }
}

function makeFakeCodex(dir) {
  const bin = join(dir, 'fake-codex')
  const script = `#!${process.execPath}
const readline = require('node:readline')
const coldStartMs = Number(process.env.BENCH_COLD_START_MS || 0)
const rpcDelayMs = Number(process.env.BENCH_RPC_DELAY_MS || 0)
const turnDelayMs = Number(process.env.BENCH_TURN_DELAY_MS || 2)
const crashFirstTurn = process.env.BENCH_CRASH_NEXT_TURN === '1'
const readyAt = Date.now() + coldStartMs
let turnSeq = 0
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n') }
async function waitReady() {
  const rem = readyAt - Date.now()
  if (rem > 0) await new Promise(r => setTimeout(r, rem))
}
async function handle(msg) {
  if (msg.id === undefined) return
  if (msg.method === 'initialize') {
    await waitReady()
    send({ id: msg.id, result: { serverInfo: { name: 'fake-codex', version: '0.1.0' }, pid: process.pid } })
    return
  }
  if (msg.method === 'account/read') {
    if (rpcDelayMs > 0) await new Promise(r => setTimeout(r, rpcDelayMs))
    send({ id: msg.id, result: { account: { type: 'chatgpt' } } })
    return
  }
  if (msg.method === 'account/rateLimits/read') {
    if (rpcDelayMs > 0) await new Promise(r => setTimeout(r, rpcDelayMs))
    send({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 10, resetsAt: 2000000000 } } } })
    return
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume' || msg.method === 'thread/fork') {
    if (rpcDelayMs > 0) await new Promise(r => setTimeout(r, rpcDelayMs))
    const id = msg.params?.threadId || ('thread-' + process.pid + '-' + Math.random().toString(36).slice(2, 8))
    send({ id: msg.id, result: { thread: { id } } })
    return
  }
  if (msg.method === 'turn/start') {
    const threadId = msg.params?.threadId || 'thread-1'
    const turnId = 'turn-' + (++turnSeq)
    if (crashFirstTurn) {
      send({ id: msg.id, result: { turn: { id: turnId } } })
      setTimeout(() => process.exit(1), 5)
      return
    }
    send({ id: msg.id, result: { turn: { id: turnId } } })
    setTimeout(() => {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'ok' } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm-' + turnSeq, type: 'agentMessage', text: 'ok', phase: 'final_answer' } } })
      send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
    }, turnDelayMs)
    return
  }
  send({ id: msg.id, result: {} })
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const s = line.trim()
  if (!s) return
  try { void handle(JSON.parse(s)) } catch {}
})
`
  writeFileSync(bin, script, 'utf8')
  chmodSync(bin, 0o755)
  return bin
}

async function createStack(root, fakeCodexBin, opts = {}) {
  const dbPath = join(root, 'jarvis.db')
  const paths = {
    home: root,
    db: dbPath,
    config: join(root, 'config.json'),
    safeguards: join(root, 'safeguards.json'),
    schedules: join(root, 'schedules.json'),
    mcp: join(root, 'mcp.json'),
    soul: join(root, 'SOUL.md'),
    memories: join(root, 'memories'),
    skills: join(root, 'skills'),
    context: join(root, 'context')
  }
  mkdirSync(paths.memories, { recursive: true })
  mkdirSync(paths.context, { recursive: true })
  mkdirSync(paths.skills, { recursive: true })

  const cfgObj = {
    defaultProvider: 'codex',
    timezone: 'America/New_York',
    maxConcurrentRuns: 4,
    maxRunMinutes: 5,
    mcpSharing: false,
    failover: false,
    providers: { claude: { model: 'sonnet', effort: 'medium' }, codex: { model: 'gpt-5', effort: 'medium' } },
    memory: {
      soulFile: paths.soul,
      memoriesDir: paths.memories,
      contextRoots: [paths.context],
      startupFiles: ['MEMORY.md'],
      startupInstructions: 'Be concise and verify facts.',
      limits: { 'MEMORY.md': 3600 },
      nativeMaxChars: 3600,
      durableMaxChars: 3600,
      mapMaxChars: 1000,
      inject: [
        { file: 'PROFILE.md', maxChars: 1200 },
        { file: 'NOW.md', maxChars: 1200 },
        { file: 'TASKS.md', maxChars: 1200 }
      ],
      recap: { enabled: false, maxTurns: 4, maxChars: 2400 },
      rotateContextTokens: 200000
    },
    dailyLunaRecap: { enabled: false, maxTurns: 4, maxChars: 2400 },
    preparation: { enabled: false }
  }

  if (!opts.reuseFiles) {
    writeFileSync(paths.soul, 'You are Jarvis. Keep replies direct and grounded.')
    writeFileSync(join(paths.memories, 'MEMORY.md'), 'Owner prefers concise updates and clean PRs.')
    writeFileSync(join(paths.context, 'PROFILE.md'), '# PROFILE\nOwner: Alex. Role: Engineer.')
    writeFileSync(join(paths.context, 'NOW.md'), '# NOW\nCurrent focus: 10WH performance sprint.')
    writeFileSync(join(paths.context, 'TASKS.md'), '# TASKS\n- Ship low-risk performance wins.')
  }

  const dbMod = await loadModule('src/main/db.ts', {
    './paths': { paths }
  })
  dbMod.openDb()

  const contextMod = await loadModule('src/main/context.ts', {
    './config': { cfg: () => cfgObj },
    './paths': { expandHome: x => x, paths },
    './db': dbMod,
    './rsi-metrics': { recordRsiMetric() {} }
  })

  const memoryMod = await loadModule('src/main/memory.ts', {
    './config': { cfg: () => cfgObj },
    './paths': { expandHome: x => x, paths },
    './skills': { skillsIndex: () => '## Skills\n- harness-code-change: Safe code changes' },
    './context': contextMod
  })

  const typesMod = await loadModule('src/main/providers/types.ts', {})

  const captured = []
  const codexMod = await loadModule('src/main/providers/codex.ts', {
    '../auth': { codexBinary: () => fakeCodexBin },
    '../config': { cfg: () => cfgObj },
    './types': typesMod
  })

  const wrappedCodex = {
    id: 'codex',
    discard: codexMod.codexProvider.discard,
    async *run(startOpts) {
      const rec = {
        runId: startOpts.runId,
        resume: startOpts.resume,
        context: startOpts.context,
        prompt: startOpts.prompt,
        sysPrompt: typesMod.systemPrompt(startOpts.context, startOpts.cwd, cfgObj.timezone),
        warmHit: null,
        spawnMs: null
      }
      const origTiming = startOpts.timing
      startOpts = {
        ...startOpts,
        timing: phase => {
          if (phase.warmHit !== undefined) rec.warmHit = phase.warmHit
          if (phase.spawnMs !== undefined) rec.spawnMs = phase.spawnMs
          origTiming?.(phase)
        }
      }
      captured.push(rec)
      yield* codexMod.codexProvider.run(startOpts)
    }
  }

  const bus = new EventEmitter()
  const runsMod = await loadModule('src/main/runs.ts', {
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus },
    './config': {
      cfg: () => cfgObj,
      defaultCwd: () => root,
      DIRECT_OPS: new Set(['memory_backup']),
      files: { mcp: { value: { mcpServers: {} } } }
    },
    './db': dbMod,
    './env': { agentEnv: extra => ({ ...process.env, ...extra }) },
    './memory': memoryMod,
    './context': contextMod,
    './models': { resolveModel: async (_p, ref) => ref ?? 'gpt-5' },
    './faults': { recordFault: () => null },
    './paths': { expandHome: x => x, paths: { ...paths, socket: '/unused' } },
    './providers/claude': { claudeProvider: wrappedCodex },
    './providers/codex': { codexProvider: wrappedCodex },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './ops': { invoke: async () => 'ok' },
    './providers/types': typesMod
  })

  return {
    paths,
    cfgObj,
    dbMod,
    contextMod,
    memoryMod,
    typesMod,
    codexMod,
    runsMod,
    captured,
    close() {
      // Discard any parked warm sessions
      for (const rec of captured) {
        if (rec.resume) codexMod.codexProvider.discard?.(rec.resume)
      }
      const convs = dbMod.getDb().prepare('SELECT session_id FROM conversations WHERE session_id IS NOT NULL').all()
      for (const row of convs) codexMod.codexProvider.discard?.(row.session_id)
      dbMod.getDb().close()
    }
  }
}

async function runBenchmark() {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-pcache-bench-'))
  const origDateNow = Date.now
  const baseNow = Date.UTC(2026, 11, 25, 12, 0, 0)
  let fakeNow = baseNow
  Date.now = () => fakeNow

  try {
    const fakeCodexBin = makeFakeCodex(root)

    // 1. Normal: 60k-token resumed session across 24h clock tick (0 bytes changed on disk)
    const s1Root = join(root, 's1')
    mkdirSync(s1Root, { recursive: true })
    const s1 = await createStack(s1Root, fakeCodexBin)
    // Align mtimes to baseNow
    for (const f of ['PROFILE.md', 'NOW.md', 'TASKS.md']) {
      const p = join(s1.paths.context, f)
      utimesSync(p, baseNow / 1000, baseNow / 1000)
    }

    const t1Start = performance.now()
    const r1 = s1.runsMod.startRun({ prompt: 'Turn 1: check sprint status', cwd: s1Root, conversationKey: 'chat-60k', provider: 'codex', trigger: 'ui' })
    await s1.runsMod.waitForRun(r1.id)
    const t1Ms = performance.now() - t1Start

    // Advance clock 24h + 1m with ZERO disk changes
    fakeNow = baseNow + 86_460_000

    const t2Start = performance.now()
    const r2 = s1.runsMod.startRun({ prompt: 'Turn 2: follow up next day', cwd: s1Root, conversationKey: 'chat-60k', provider: 'codex', trigger: 'ui' })
    await s1.runsMod.waitForRun(r2.id)
    const t2Ms = performance.now() - t2Start

    const rec1 = s1.captured[0]
    const rec2 = s1.captured[1]
    const prevSysTokens = Math.ceil(rec1.sysPrompt.length / CHARS_PER_TOKEN)
    const historyTokens60k = Math.max(0, 60_000 - prevSysTokens)
    const turn2NewTokens = Math.ceil(rec2.prompt.length / CHARS_PER_TOKEN)
    const tick24hCost = computePromptCacheCost(rec1.sysPrompt, rec2.sysPrompt, historyTokens60k, turn2NewTokens)
    const tick24hFalseRefresh = rec2.prompt.includes('## Memory refresh')
    s1.close()

    // 2. Normal: Single memory edit (NOW.md changed) on 60k-token resumed session + Turn 3 dedup
    const s2Root = join(root, 's2')
    mkdirSync(s2Root, { recursive: true })
    fakeNow = baseNow
    const s2 = await createStack(s2Root, fakeCodexBin)
    for (const f of ['PROFILE.md', 'NOW.md', 'TASKS.md']) {
      utimesSync(join(s2.paths.context, f), baseNow / 1000, baseNow / 1000)
    }

    const e1 = s2.runsMod.startRun({ prompt: 'Turn 1: start work', cwd: s2Root, conversationKey: 'chat-edit', provider: 'codex', trigger: 'ui' })
    await s2.runsMod.waitForRun(e1.id)

    writeFileSync(join(s2.paths.context, 'NOW.md'), '# NOW\nCurrent focus: shipped prompt cache fix.')
    utimesSync(join(s2.paths.context, 'NOW.md'), (baseNow + 60_000) / 1000, (baseNow + 60_000) / 1000)

    const e2Start = performance.now()
    const e2 = s2.runsMod.startRun({ prompt: 'Turn 2: what changed?', cwd: s2Root, conversationKey: 'chat-edit', provider: 'codex', trigger: 'ui' })
    await s2.runsMod.waitForRun(e2.id)
    const e2Ms = performance.now() - e2Start

    const e3Start = performance.now()
    const e3 = s2.runsMod.startRun({ prompt: 'Turn 3: proceed', cwd: s2Root, conversationKey: 'chat-edit', provider: 'codex', trigger: 'ui' })
    await s2.runsMod.waitForRun(e3.id)
    const e3Ms = performance.now() - e3Start

    const er1 = s2.captured[0]
    const er2 = s2.captured[1]
    const er3 = s2.captured[2]
    const editCost = computePromptCacheCost(
      er1.sysPrompt,
      er2.sysPrompt,
      Math.max(0, 60_000 - Math.ceil(er1.sysPrompt.length / CHARS_PER_TOKEN)),
      Math.ceil(er2.prompt.length / CHARS_PER_TOKEN)
    )
    const editDelivered = er2.prompt.includes('shipped prompt cache fix')
    const editDedupOnTurn3 = !er3.prompt.includes('## Memory refresh')
    s2.close()

    // 3. Bad condition: Huge account (500 context files, 100 resumed sessions across 30 days, 150k-token session)
    const s3Root = join(root, 's3')
    mkdirSync(s3Root, { recursive: true })
    fakeNow = baseNow
    const s3 = await createStack(s3Root, fakeCodexBin)
    for (const f of ['PROFILE.md', 'NOW.md', 'TASKS.md']) {
      utimesSync(join(s3.paths.context, f), baseNow / 1000, baseNow / 1000)
    }
    for (let i = 0; i < 500; i++) {
      writeFileSync(join(s3.paths.context, `note-${String(i).padStart(4, '0')}.md`), `---\ntype: note\nupdated: 2026-12-20\n---\nBody for note ${i}.\n`)
    }
    const baseCtx = s3.memoryMod.buildContext()
    let falseRefreshes30d = 0
    let totalAnthropic100x = 0
    let totalOpenai100x = 0
    const hugeStart = performance.now()
    for (let day = 1; day <= 30; day++) {
      fakeNow = baseNow + day * 86_400_000
      const res = s3.memoryMod.refreshContextMemory(baseCtx)
      if (res.update) falseRefreshes30d++
    }
    const huge30dMs = performance.now() - hugeStart
    // Scale 100 resumed sessions (each 150k tokens) crossing a 24h tick
    fakeNow = baseNow + 86_460_000
    const res150k = s3.memoryMod.refreshContextMemory(baseCtx)
    const sysBefore = s3.typesMod.systemPrompt(baseCtx, s3Root, 'America/New_York')
    // Note: on main, runs.ts mutates context to res150k.context; after fix, runs.ts keeps baseCtx
    const one150k = computePromptCacheCost(
      sysBefore,
      s3.typesMod.systemPrompt(res150k.update ? res150k.context : baseCtx, s3Root, 'America/New_York'),
      Math.max(0, 150_000 - Math.ceil(sysBefore.length / CHARS_PER_TOKEN)),
      200 + Math.ceil(res150k.update.length / CHARS_PER_TOKEN)
    )
    totalAnthropic100x = one150k.anthropicBilled * 100
    totalOpenai100x = one150k.openaiBilled * 100
    s3.close()

    // 4. Bad condition: Slow startup / slow RPC (250ms cold start + 50ms RPC) + mid-turn crash recovery
    const s4Root = join(root, 's4')
    mkdirSync(s4Root, { recursive: true })
    fakeNow = baseNow
    process.env.BENCH_COLD_START_MS = '250'
    process.env.BENCH_RPC_DELAY_MS = '50'
    const s4 = await createStack(s4Root, fakeCodexBin)
    for (const f of ['PROFILE.md', 'NOW.md', 'TASKS.md']) {
      utimesSync(join(s4.paths.context, f), baseNow / 1000, baseNow / 1000)
    }
    const slow1 = s4.runsMod.startRun({ prompt: 'Turn 1: warm up', cwd: s4Root, conversationKey: 'chat-slow', provider: 'codex', trigger: 'ui' })
    await s4.runsMod.waitForRun(slow1.id)

    // Edit memory + measure slow-network Turn 2 latency
    writeFileSync(join(s4.paths.context, 'NOW.md'), '# NOW\nSlow network edit test.')
    utimesSync(join(s4.paths.context, 'NOW.md'), (baseNow + 60_000) / 1000, (baseNow + 60_000) / 1000)
    const slow2Start = performance.now()
    const slow2 = s4.runsMod.startRun({ prompt: 'Turn 2: after edit', cwd: s4Root, conversationKey: 'chat-slow', provider: 'codex', trigger: 'ui' })
    await s4.runsMod.waitForRun(slow2.id)
    const slow2Ms = performance.now() - slow2Start
    const slow2WarmHit = s4.captured[1].warmHit

    // Crash mid-turn after another memory edit -> next turn must still deliver the edit
    writeFileSync(join(s4.paths.context, 'NOW.md'), '# NOW\nMust survive mid-turn crash.')
    utimesSync(join(s4.paths.context, 'NOW.md'), (baseNow + 120_000) / 1000, (baseNow + 120_000) / 1000)
    process.env.BENCH_CRASH_NEXT_TURN = '1'
    const crashRun = s4.runsMod.startRun({ prompt: 'Turn 3: will crash', cwd: s4Root, conversationKey: 'chat-slow', provider: 'codex', trigger: 'ui' })
    await s4.runsMod.waitForRun(crashRun.id)
    delete process.env.BENCH_CRASH_NEXT_TURN

    const recoverRun = s4.runsMod.startRun({ prompt: 'Turn 4: recover after crash', cwd: s4Root, conversationKey: 'chat-slow', provider: 'codex', trigger: 'ui' })
    await s4.runsMod.waitForRun(recoverRun.id)
    const crashRecoveredEdit = s4.captured[s4.captured.length - 1].prompt.includes('Must survive mid-turn crash')
    delete process.env.BENCH_COLD_START_MS
    delete process.env.BENCH_RPC_DELAY_MS
    s4.close()

    // 5. Bad condition: App restart (close DB & reopen) + concurrent resumed conversations
    const s5Root = join(root, 's5')
    mkdirSync(s5Root, { recursive: true })
    fakeNow = baseNow
    const s5a = await createStack(s5Root, fakeCodexBin)
    for (const f of ['PROFILE.md', 'NOW.md', 'TASKS.md']) {
      utimesSync(join(s5a.paths.context, f), baseNow / 1000, baseNow / 1000)
    }
    const c1a = s5a.runsMod.startRun({ prompt: 'A turn 1', cwd: s5Root, conversationKey: 'conv-A', provider: 'codex', trigger: 'ui' })
    const c1b = s5a.runsMod.startRun({ prompt: 'B turn 1', cwd: s5Root, conversationKey: 'conv-B', provider: 'codex', trigger: 'ui' })
    const [res1a, res1b] = await Promise.all([s5a.runsMod.waitForRun(c1a.id), s5a.runsMod.waitForRun(c1b.id)])
    if (!s5a.dbMod.getConversation('conv-A')) throw new Error(`conv-A missing: ${JSON.stringify({ res1a, res1b })}`)
    const origCtxA = s5a.dbMod.getConversation('conv-A').context
    writeFileSync(join(s5a.paths.context, 'NOW.md'), '# NOW\nPersisted across restart.')
    utimesSync(join(s5a.paths.context, 'NOW.md'), (baseNow + 60_000) / 1000, (baseNow + 60_000) / 1000)
    const c2a = s5a.runsMod.startRun({ prompt: 'A turn 2', cwd: s5Root, conversationKey: 'conv-A', provider: 'codex', trigger: 'ui' })
    const c2b = s5a.runsMod.startRun({ prompt: 'B turn 2', cwd: s5Root, conversationKey: 'conv-B', provider: 'codex', trigger: 'ui' })
    await Promise.all([s5a.runsMod.waitForRun(c2a.id), s5a.runsMod.waitForRun(c2b.id)])
    s5a.close()

    // Reopen fresh stack (simulated restart)
    const s5b = await createStack(s5Root, fakeCodexBin, { reuseFiles: true })
    const c3a = s5b.runsMod.startRun({ prompt: 'A turn 3 after restart', cwd: s5Root, conversationKey: 'conv-A', provider: 'codex', trigger: 'ui' })
    await s5b.runsMod.waitForRun(c3a.id)
    const afterRestartRec = s5b.captured[0]
    const restartContextImmutable = afterRestartRec.context === origCtxA
    const restartNoDuplicateDelta = !afterRestartRec.prompt.includes('## Memory refresh')
    s5b.close()

    const report = {
      normal_24h_tick_60k: {
        falseRefreshFired: tick24hFalseRefresh,
        codexWarmHit: rec2.warmHit,
        turn1Ms: Number(t1Ms.toFixed(1)),
        turn2Ms: Number(t2Ms.toFixed(1)),
        ...tick24hCost
      },
      normal_single_edit_60k: {
        editDelivered,
        editDedupOnTurn3,
        codexWarmHitTurn2: er2.warmHit,
        codexWarmHitTurn3: er3.warmHit,
        turn2Ms: Number(e2Ms.toFixed(1)),
        turn3Ms: Number(e3Ms.toFixed(1)),
        ...editCost
      },
      bad_huge_account_500files_100sessions_150k: {
        falseRefreshesOver30Days: falseRefreshes30d,
        refresh30dCpuMs: Number(huge30dMs.toFixed(1)),
        single150kCacheHitPct: one150k.cacheHitPct,
        anthropicBilled100Sessions: totalAnthropic100x,
        openaiBilled100Sessions: totalOpenai100x
      },
      bad_slow_rpc_and_crash: {
        slowTurn2WarmHit: slow2WarmHit,
        slowTurn2Ms: Number(slow2Ms.toFixed(1)),
        crashRecoveredEdit
      },
      bad_restart_and_concurrent: {
        restartContextImmutable,
        restartNoDuplicateDelta
      }
    }
    console.log(JSON.stringify(report, null, 2))
  } finally {
    Date.now = origDateNow
    rmSync(root, { recursive: true, force: true })
  }
}

await runBenchmark()
