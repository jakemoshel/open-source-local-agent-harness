import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { loadModule } from './load-module.mjs'

process.env.JARVIS_TRANSIENT_RETRY_MS = '10'
process.env.JARVIS_HUNG_GRACE_MS = '50'

function makeFakeCodex(dir) {
  const bin = join(dir, 'fake-codex')
  const script = `#!${process.execPath}
const readline = require('node:readline')
let turnSeq = 0
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n') }
function handle(msg) {
  if (msg.id === undefined) return
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'fake-codex', version: '0.1.0' }, pid: process.pid } })
    return
  }
  if (msg.method === 'account/read') {
    send({ id: msg.id, result: { account: { type: 'chatgpt' } } })
    return
  }
  if (msg.method === 'account/rateLimits/read') {
    send({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 10, resetsAt: 2000000000 } } } })
    return
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume' || msg.method === 'thread/fork') {
    const id = msg.params?.threadId || ('thread-' + process.pid + '-' + Math.random().toString(36).slice(2, 8))
    send({ id: msg.id, result: { thread: { id } } })
    return
  }
  if (msg.method === 'turn/start') {
    const threadId = msg.params?.threadId || 'thread-1'
    const turnId = 'turn-' + (++turnSeq)
    send({ id: msg.id, result: { turn: { id: turnId } } })
    setImmediate(() => {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'ok' } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm-' + turnSeq, type: 'agentMessage', text: 'ok', phase: 'final_answer' } } })
      send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
    })
    return
  }
  send({ id: msg.id, result: {} })
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const s = line.trim()
  if (!s) return
  try { handle(JSON.parse(s)) } catch {}
})
`
  writeFileSync(bin, script, 'utf8')
  chmodSync(bin, 0o755)
  return bin
}

async function createRealStack(root, fakeCodexBin, opts = {}) {
  const paths = {
    home: root,
    db: join(root, 'jarvis.db'),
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
      startupInstructions: 'Be concise.',
      limits: { 'MEMORY.md': 3600 },
      nativeMaxChars: 3600,
      durableMaxChars: 3600,
      mapMaxChars: 1000,
      inject: [
        { file: 'PROFILE.md', maxChars: 1200 },
        { file: 'NOW.md', maxChars: 1200 }
      ],
      recap: { enabled: false, maxTurns: 4, maxChars: 2400 },
      rotateContextTokens: 200000
    },
    dailyLunaRecap: { enabled: false, maxTurns: 4, maxChars: 2400 },
    preparation: { enabled: false }
  }

  if (!opts.reuseFiles) {
    writeFileSync(paths.soul, 'Soul v1')
    writeFileSync(join(paths.memories, 'MEMORY.md'), 'Memory v1')
    writeFileSync(join(paths.context, 'PROFILE.md'), '# PROFILE\nProfile v1')
    writeFileSync(join(paths.context, 'NOW.md'), '# NOW\nNow v1')
  }

  const dbMod = await loadModule('src/main/db.ts', { './paths': { paths } })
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
    './skills': { skillsIndex: () => '' },
    './context': contextMod
  })

  const typesMod = await loadModule('src/main/providers/types.ts', {})
  const captured = []

  let provider
  let codexMod = null
  if (fakeCodexBin) {
    codexMod = await loadModule('src/main/providers/codex.ts', {
      '../auth': { codexBinary: () => fakeCodexBin },
      '../config': { cfg: () => cfgObj },
      './types': typesMod
    })
    provider = {
      id: 'codex',
      discard: codexMod.codexProvider.discard,
      async *run(startOpts) {
        const rec = { resume: startOpts.resume, context: startOpts.context, prompt: startOpts.prompt, warmHit: null }
        const origTiming = startOpts.timing
        startOpts = {
          ...startOpts,
          timing: phase => {
            if (phase.warmHit !== undefined) rec.warmHit = phase.warmHit
            origTiming?.(phase)
          }
        }
        captured.push(rec)
        yield* codexMod.codexProvider.run(startOpts)
      }
    }
  } else {
    provider = {
      id: 'codex',
      async *run(startOpts) {
        captured.push({ resume: startOpts.resume, context: startOpts.context, prompt: startOpts.prompt, warmHit: true })
        const sid = startOpts.resume || 'sess-1'
        yield { type: 'session', sessionId: sid }
        if (opts.shouldFail?.()) {
          yield { type: 'result', text: '', isError: true, error: 'simulated failure' }
          return
        }
        yield { type: 'result', text: 'ok', isError: false }
      }
    }
  }

  const bus = new EventEmitter()
  const runsMod = await loadModule('src/main/runs.ts', {
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus },
    './config': { cfg: () => cfgObj, defaultCwd: () => root, DIRECT_OPS: new Set(['memory_backup']), files: { mcp: { value: { mcpServers: {} } } } },
    './db': dbMod,
    './env': { agentEnv: extra => ({ ...process.env, ...extra }) },
    './memory': memoryMod,
    './context': contextMod,
    './models': { resolveModel: async (_p, ref) => ref ?? 'gpt-5' },
    './faults': { recordFault: () => null },
    './paths': { expandHome: x => x, paths: { ...paths, socket: '/unused' } },
    './providers/claude': { claudeProvider: provider },
    './providers/codex': { codexProvider: provider },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './ops': { invoke: async () => 'ok' },
    './providers/types': typesMod
  })

  return {
    paths,
    dbMod,
    memoryMod,
    runsMod,
    captured,
    close() {
      if (codexMod) {
        const rows = dbMod.getDb().prepare('SELECT session_id FROM conversations WHERE session_id IS NOT NULL').all()
        for (const r of rows) codexMod.codexProvider.discard?.(r.session_id)
      }
      dbMod.getDb().close()
    }
  }
}

test('resumed Codex session stays warm and keeps immutable context across 24h tick, memory edit, and DB restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-pcache-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fakeCodex = makeFakeCodex(root)
  const baseNow = Date.UTC(2026, 11, 25, 12, 0, 0)
  let now = baseNow
  t.mock.method(Date, 'now', () => now)

  const s1 = await createRealStack(root, fakeCodex)
  for (const f of ['PROFILE.md', 'NOW.md']) utimesSync(join(s1.paths.context, f), baseNow / 1000, baseNow / 1000)

  await s1.runsMod.waitForRun(s1.runsMod.startRun({ prompt: 'turn 1', cwd: root, conversationKey: 'chat', provider: 'codex', trigger: 'ui' }).id)
  const origContext = s1.captured[0].context
  assert.match(origContext, /### NOW\.md \(updated 2026-12-25\)/)

  // 24h clock tick with 0 bytes changed on disk
  now = baseNow + 86_460_000
  await s1.runsMod.waitForRun(s1.runsMod.startRun({ prompt: 'turn 2', cwd: root, conversationKey: 'chat', provider: 'codex', trigger: 'ui' }).id)
  assert.equal(s1.captured[1].warmHit, true)
  assert.equal(s1.captured[1].context, origContext)
  assert.doesNotMatch(s1.captured[1].prompt, /## Memory refresh/)

  // Single memory edit: still warm, immutable context, delta delivered in prompt
  writeFileSync(join(s1.paths.context, 'NOW.md'), '# NOW\nNow v2 after edit')
  utimesSync(join(s1.paths.context, 'NOW.md'), now / 1000, now / 1000)
  await s1.runsMod.waitForRun(s1.runsMod.startRun({ prompt: 'turn 3', cwd: root, conversationKey: 'chat', provider: 'codex', trigger: 'ui' }).id)
  assert.equal(s1.captured[2].warmHit, true)
  assert.equal(s1.captured[2].context, origContext)
  assert.match(s1.captured[2].prompt, /## Memory refresh/)
  assert.match(s1.captured[2].prompt, /Now v2 after edit/)
  s1.close()

  // Simulate app restart (reopen SQLite DB): context stays immutable and turn 3 delta is not repeated
  const s2 = await createRealStack(root, fakeCodex, { reuseFiles: true })
  await s2.runsMod.waitForRun(s2.runsMod.startRun({ prompt: 'turn 4 after restart', cwd: root, conversationKey: 'chat', provider: 'codex', trigger: 'ui' }).id)
  assert.equal(s2.captured[0].context, origContext)
  assert.doesNotMatch(s2.captured[0].prompt, /## Memory refresh/)
  s2.close()
})

test('randomized parity: immutable context + delivered deltas always match on-disk state across edits, reverts, clock ticks, crashes and restarts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-pcache-parity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const baseNow = Date.UTC(2026, 11, 25, 12, 0, 0)
  let now = baseNow
  t.mock.method(Date, 'now', () => now)

  // Deterministic PRNG (LCG)
  let seed = 0x10a1beef
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000 }

  let failNext = false
  let stack = await createRealStack(root, null, { shouldFail: () => { if (failNext) { failNext = false; return true } return false } })
  for (const f of ['PROFILE.md', 'NOW.md']) utimesSync(join(stack.paths.context, f), baseNow / 1000, baseNow / 1000)

  let diskSoul = 'Soul v1'
  let diskNow = '# NOW\nNow v1'
  let modelSoul = diskSoul
  let modelNow = diskNow

  // Turn 1: initial session
  await stack.runsMod.waitForRun(stack.runsMod.startRun({ prompt: 'init', cwd: root, conversationKey: 'parity', provider: 'codex', trigger: 'ui' }).id)
  const frozenContext = stack.captured[0].context

  const soulVariants = ['Soul v1', 'Soul v2 concise', 'Soul v3 playful']
  const nowVariants = ['# NOW\nNow v1', '# NOW\nNow v2 launch', '# NOW\nNow v3 wrapup']

  for (let step = 0; step < 40; step++) {
    const r = rand()
    if (r < 0.20) {
      // Advance clock 24h with 0 bytes changed
      now += 86_400_000
    } else if (r < 0.45) {
      // Edit NOW.md (including possible revert to v1)
      diskNow = nowVariants[Math.floor(rand() * nowVariants.length)]
      writeFileSync(join(stack.paths.context, 'NOW.md'), diskNow)
      utimesSync(join(stack.paths.context, 'NOW.md'), now / 1000, now / 1000)
    } else if (r < 0.65) {
      // Edit SOUL.md (including possible revert to v1)
      diskSoul = soulVariants[Math.floor(rand() * soulVariants.length)]
      writeFileSync(stack.paths.soul, diskSoul)
    } else if (r < 0.80) {
      // Simulate app restart
      stack.close()
      stack = await createRealStack(root, null, { reuseFiles: true, shouldFail: () => { if (failNext) { failNext = false; return true } return false } })
    }

    const willFail = rand() < 0.2
    if (willFail) failNext = true

    const beforeLen = stack.captured.length
    const run = await stack.runsMod.waitForRun(stack.runsMod.startRun({ prompt: `step ${step}`, cwd: root, conversationKey: 'parity', provider: 'codex', trigger: 'ui' }).id)
    const rec = stack.captured[beforeLen]

    // Invariant 1: frozen context prefix NEVER changes on any resumed turn
    assert.equal(rec.context, frozenContext, `context mutated at step ${step}`)
    assert.equal(stack.dbMod.getConversation('parity').context, frozenContext, `DB conv.context mutated at step ${step}`)

    if (run.status === 'succeeded') {
      // Apply any delivered updates to our model of what the LLM knows
      if (rec.prompt.includes('## Owner configuration refresh')) {
        assert.ok(rec.prompt.includes(diskSoul), `expected soul delta at step ${step}`)
        modelSoul = diskSoul
      }
      if (rec.prompt.includes('## Memory refresh')) {
        assert.ok(rec.prompt.includes(diskNow.split('\n')[1]), `expected NOW delta at step ${step}`)
        modelNow = diskNow
      }
      // Invariant 2: after every succeeded turn, model state matches on-disk state exactly
      assert.equal(modelSoul, diskSoul, `soul parity mismatch at step ${step}`)
      assert.equal(modelNow, diskNow, `NOW.md parity mismatch at step ${step}`)
    }
  }
  stack.close()
})
