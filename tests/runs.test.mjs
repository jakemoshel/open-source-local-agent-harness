import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadModule, deferred, tick } from './load-module.mjs'

process.env.JARVIS_TRANSIENT_RETRY_MS = '10'
process.env.JARVIS_HUNG_GRACE_MS = '50'

async function harness(overrides = {}) {
  const runs = new Map(), approvals = new Map(), events = [], conversations = new Map()
  const requestIds = new Map(), owners = new Map()
  const bus = new EventEmitter()
  const config = { defaultProvider: 'claude', providers: { claude: {}, codex: {} }, maxConcurrentRuns: 1, maxRunMinutes: 5, failover: true, ...overrides.config }
  const provider = { async *run(opts) { opts.steering.register(async () => {}); yield { type: 'result', text: 'done', isError: false } } }
  const db = {
    kvGet: key => overrides.preferences?.get(key) ?? null,
    getRun: (id) => runs.get(id) ?? null,
    insertRun: (r, key, target, inboundIds) => {
      const scoped = JSON.stringify([r.parentRunId, key])
      if (key !== undefined && requestIds.has(scoped)) return runs.get(requestIds.get(scoped))
      if (key !== undefined) requestIds.set(scoped, r.id)
      if (target) owners.set(r.id, { target, inboundIds })
      runs.set(r.id, { ...r })
      return r
    },
    updateRun: (id, patch) => { const r = { ...runs.get(id), ...patch }; runs.set(id, r); return r },
    appendEvent: (id, type, data) => events.push({ id, type, data }), forgetSeq() {},
    getConversation: (key) => conversations.get(key),
    listRuns: ({ conversationKey, limit = 100 }) => [...runs.values()].filter((r) => !conversationKey || r.conversationKey === conversationKey).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit),
    upsertConversation: (key, provider, sessionId, cwd, context, memoryContext = null) => conversations.set(key, { provider, sessionId, cwd, context, memoryContext }),
    insertApproval: (a) => approvals.set(a.id, a),
  }
  const mocks = {
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus }, './db': db,
    './config': { cfg: () => config, defaultCwd: () => process.cwd(), DIRECT_OPS: new Set(['memory_backup']), files: { mcp: { value: { mcpServers: overrides.mcp ?? {} } } } },
    './env': { agentEnv: () => ({}) }, './memory': { buildContext: () => '', refreshContextMemory: context => ({ context, update: '' }) }, './context': { memoryHints: () => [] }, './models': { resolveModel: async (_provider, ref) => ref ?? undefined }, './faults': { recordFault: () => null },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './paths': { expandHome: (x) => x, paths: { socket: '/unused' } },
    './providers/claude': { claudeProvider: overrides.claude ?? overrides.provider ?? provider },
    './providers/codex': { codexProvider: overrides.codex ?? overrides.provider ?? provider },
    './ops': { invoke: async () => 'backup complete' }, ...overrides.mocks

  }
  mocks['./memory'] = { refreshContextMemory: context => ({ context, update: '' }), ...mocks['./memory'] }
  if (overrides.prepare) delete mocks['./task-preparation']
  // Every new turn ends with its send time; tests compare the prompt the user wrote.
  for (const k of ['./providers/claude', './providers/codex']) {
    const [name, real] = Object.entries(mocks[k])[0]
    mocks[k] = { [name]: { ...real, run: (o) => real.run.call(real, Object.assign(o, { sent: /\n\n\(Sent [^)]*\)$/.exec(o.prompt)?.[0], prompt: o.prompt.replace(/\n\n\(Sent [^)]*\)$/, '') })) } }
  }
  const api = await loadModule('src/main/runs.ts', mocks)
  return { ...api, runs, approvals, events, bus, conversations, owners }
}
const input = { prompt: 'do work', trigger: 'ui', conversationKey: 'chat' }

test('model turns persist separate queue, prep, provider and total timing', async () => {
  const h = await harness({ provider: { async *run(o) {
    o.timing({ warmHit: false, spawnMs: 0, mcpReadyMs: 0 })
    yield { type: 'text', text: 'done' }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 } }
    yield { type: 'result', text: 'done', isError: false }
  } } })
  const done = await h.waitForRun(h.startRun(input).id)
  for (const name of ['queuedMs', 'prepMs', 'spawnMs', 'mcpReadyMs', 'firstOutputMs', 'totalMs']) {
    assert.equal(typeof done.usage[name], 'number', name)
    assert.ok(done.usage[name] >= 0 && done.usage[name] <= done.usage.totalMs, name)
  }
  assert.equal(done.usage.warmHit, false)
  assert.equal(done.usage.runPath, 'prepped')
})

test('concurrent retries launch one worker and can wait on the finished result', async () => {
  let executions = 0
  const h = await harness({ provider: { async *run() {
    executions++
    yield { type: 'result', text: 'done', isError: false }
  } } })
  const launch = () => h.startRun({ prompt: 'worker', trigger: 'agent', requestKey: 'same' })
  const [first, retry] = await Promise.all([Promise.resolve().then(launch), Promise.resolve().then(launch)])
  assert.equal(first.id, retry.id)
  assert.equal((await h.waitForRun(first.id)).result, 'done')
  assert.equal(launch().status, 'succeeded')
  assert.equal(h.runs.size, 1)
  assert.equal(executions, 1)
})

test('a failed prior turn is carried into the next provider request without its raw error', async () => {
  const seen = []
  const h = await harness({ provider: { async *run(o) {
    seen.push(o.prompt)
    yield seen.length === 1
      ? { type: 'result', text: '', isError: true, error: 'Tool failed: secret filename' }
      : { type: 'result', text: 'done', isError: false }
  } } })
  const run = await h.waitForRun(h.startRun(input).id)
  assert.match(run.error, /secret filename/)
  assert.ok(h.events.some(event => event.data.turnFailure === 'tool failed'))
  await h.waitForRun(h.startRun({ ...input, prompt: 'next request' }).id)
  assert.match(seen[1], /Previous turn failed: tool failed[.]/)
  assert.doesNotMatch(seen[1], /secret filename/)
})

test('request preparation runs first in a one-slot harness; the task keeps the original request and memory access', async () => {
  const seen = []
  const h = await harness({ prepare: true,
    mocks: { './memory': { buildContext: () => 'Current priorities: [[launch]].' } },
    provider: { async *run(o) {
      seen.push(o)
      if (o.context.includes('request-preparation agent')) {
        assert.match(o.prompt, /Current priorities: \[\[launch\]\]/)
        assert.equal(o.harnessOnly, true)
        assert.equal(o.effort, 'low')
        assert.equal(o.resume, null)
        assert.deepEqual(Object.keys(o.mcpServers), [], 'no external connectors in preparation')
        for (const op of ['context_search', 'context_read', 'session_search', 'calendar_view', 'meetings_read', 'skills_get']) assert.equal((await o.gate('harness_call', { op }, o.signal)).allow, true)
        for (const op of ['context_upsert', 'calendar_create', 'gateways_send', 'runs_start', 'skills_save']) assert.equal((await o.gate('harness_call', { op }, o.signal)).allow, false)
        assert.equal((await o.gate('Bash', { command: 'execute request' }, o.signal)).allow, false)
        yield { type: 'result', text: 'Intent: do work. Relevant: [[launch]], verified event:42.', isError: false }
      } else {
        assert.ok(o.prompt.startsWith(input.prompt))
        assert.match(o.prompt, /Relevant: \[\[launch\]\], verified event:42/)
        assert.match(o.prompt, /Retrieve missing context yourself/)
        assert.equal(o.harnessOnly, false)
        assert.equal((await o.gate('harness_call', { op: 'context_read' }, o.signal)).allow, true)
        yield { type: 'session', sessionId: 'task-session' }
        yield { type: 'result', text: 'Task completed.', isError: false }
      }
    } }
  })
  const parent = h.startRun(input)
  assert.equal((await h.waitForRun(parent.id)).result, 'Task completed.')
  assert.equal(seen.length, 2)
  const children = [...h.runs.values()].filter(r => r.parentRunId === parent.id)
  assert.equal(children.length, 1, 'the preparation agent does not recursively prepare itself')
  assert.equal(children[0].trigger, 'agent', 'preparation output is not a new user statement for ingestion')
  assert.equal(children[0].conversationKey, null)
  assert.equal(h.conversations.get('chat').sessionId, 'task-session')
})

test('failed preparation never blocks the original task or becomes its conversation', async () => {
  const seen = []
  const h = await harness({ prepare: true, provider: { async *run(o) {
    seen.push(o)
    if (o.context.includes('request-preparation agent')) yield { type: 'result', text: 'Partial guess', isError: true, error: 'No matching data source' }
    else { assert.equal(o.prompt, input.prompt); yield { type: 'result', text: 'Looked up memory directly.', isError: false } }
  } } })
  const parent = h.startRun(input)
  assert.equal((await h.waitForRun(parent.id)).status, 'succeeded')
  assert.equal(seen.length, 2)
  assert.ok(h.events.some(e => /preparation unavailable/.test(e.data.warning ?? '')))
  assert.equal(h.conversations.has('chat'), false)
})

test('STOP during preparation cancels its child and never starts the task executor', async () => {
  const entered = deferred(), stopped = deferred()
  let executions = 0
  const h = await harness({ prepare: true, provider: { async *run(o) {
    if (o.context.includes('request-preparation agent')) {
      o.signal.addEventListener('abort', () => stopped.resolve(), { once: true })
      entered.resolve()
      await stopped.promise
      yield { type: 'result', text: '', isError: false }
    } else { executions++; yield { type: 'result', text: 'Must not execute', isError: false } }
  } } })
  const parent = h.startRun(input)
  await entered.promise
  h.cancelRun(parent.id)
  assert.equal((await h.waitForRun(parent.id)).status, 'cancelled')
  await stopped.promise; await tick()
  assert.equal(executions, 0)
  assert.equal(h.activeRunIds().length, 0)
})

test('STOP during preparation does not resurrect a queued follow-up as a new task', async () => {
  const entered = deferred(), stopped = deferred()
  let tasks = 0, preparations = 0
  const h = await harness({ prepare: true, provider: { async *run(o) {
    if (o.context.includes('request-preparation agent')) {
      preparations++
      if (preparations === 1) {
        o.signal.addEventListener('abort', () => stopped.resolve(), { once: true })
        entered.resolve()
        await stopped.promise
      }
      yield { type: 'result', text: 'Prepared', isError: false }
    } else { tasks++; yield { type: 'result', text: 'Should not run', isError: false } }
  } } })
  const parent = h.startRun(input)
  await entered.promise
  const follow = h.sendMessage({ ...input, prompt: 'also send the file' })
  await tick()
  h.cancelRun(parent.id)
  const result = await follow
  await h.waitForRun(result.run.id)
  await tick()
  assert.equal(result.run.id, parent.id)
  assert.equal(tasks, 0)
  assert.equal(preparations, 1)
  assert.equal(h.activeRunIds().length, 0)
})

test('preparation briefs stay bounded on turn 1, skip resumed warm turns, and re-run after provider switch or rotation', async () => {
  const seen = []
  let preparations = 0
  let memoryVersion = 1
  const h = await harness({
    prepare: true,
    config: { memory: { rotateContextTokens: 1000 } },
    mocks: {
      './memory': {
        buildContext: () => `Durable memory v${memoryVersion}`,
        refreshContextMemory: context => ({ context, update: memoryVersion > 1 ? `Changed memory v${memoryVersion}` : '' })
      },
      './context': { memoryHints: prompt => (prompt.includes('launch') ? [{ id: 'launch-plan', type: 'project' }] : []) },
      './skills': { skillHints: prompt => (prompt.includes('launch') ? { text: '\n\n(Relevant skills: release-check)', names: ['release-check'] } : { text: '', names: [] }) }
    },
    provider: { async *run(o) {
      if (o.context.includes('request-preparation agent')) {
        preparations++
        assert.equal(o.keepWarm, false, 'intake runs must never park in the warm pool')
        yield { type: 'result', text: `${preparations}:` + 'x'.repeat(20000) + 'UNBOUNDED_TAIL', isError: false }
      } else {
        seen.push(o)
        assert.doesNotMatch(o.prompt, /UNBOUNDED_TAIL/)
        assert.ok(o.prompt.length < 7000)
        yield { type: 'session', sessionId: o.resume ?? `session-${seen.length}` }
        yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, contextTokens: seen.length === 2 ? 1200 : 100 } }
        yield { type: 'result', text: 'done', isError: false }
      }
    } }
  })
  // Turn 1 (cold conversation): runs bounded intake brief.
  const t1 = await h.waitForRun(h.startRun(input).id)
  assert.equal(preparations, 1)
  assert.equal(t1.usage.runPath, 'prepped')
  assert.match(seen[0].prompt, /\n1:xxx/)
  // Turn 2 (warm resumed conversation): skips intake, keeps session + memory/skill hints + memory refresh + direct memory tools.
  memoryVersion = 2
  const t2 = await h.waitForRun(h.startRun({ ...input, prompt: 'continue with the launch checklist' }).id)
  assert.equal(preparations, 1, 'warm resumed turn skips redundant intake')
  assert.equal(t2.usage.runPath, 'standard')
  assert.equal(t2.usage.prepMs, 0)
  assert.equal(seen[1].resume, 'session-1')
  assert.match(seen[1].prompt, /\[\[launch-plan\]\]/, 'memory hints preserved on resumed turn')
  assert.match(seen[1].prompt, /release-check/, 'skill hints preserved on resumed turn')
  assert.match(seen[1].prompt, /Changed memory v2/, 'refreshed memory delta preserved on resumed turn')
  assert.equal((await seen[1].gate('mcp__harness__harness_call', { op: 'context_search' }, seen[1].signal)).allow, true, 'direct memory tool access preserved')
  // Turn 3 (context rotated because turn 2 crossed rotateContextTokens): fresh session re-runs intake.
  await h.waitForRun(h.startRun({ ...input, prompt: 'after rotation work' }).id)
  assert.equal(preparations, 2, 'context rotation re-runs intake for fresh session')
  // Turn 4 (provider switch mid-chat): fresh session on new provider re-runs intake.
  await h.waitForRun(h.startRun({ ...input, provider: 'codex', prompt: 'continue on codex' }).id)
  assert.equal(preparations, 3, 'provider switch re-runs intake for fresh session')
  // Stateless schedule (no conversationKey) runs intake; persistent schedule skips on turn 2.
  await h.waitForRun(h.startRun({ prompt: 'nightly audit', trigger: 'schedule', conversationKey: undefined }).id)
  assert.equal(preparations, 4, 'stateless schedule runs intake')
  await h.waitForRun(h.startRun({ prompt: 'persistent check 1', trigger: 'schedule', conversationKey: 'schedule:daily' }).id)
  assert.equal(preparations, 5, 'persistent schedule turn 1 runs intake')
  await h.waitForRun(h.startRun({ prompt: 'persistent check 2', trigger: 'schedule', conversationKey: 'schedule:daily' }).id)
  assert.equal(preparations, 5, 'persistent schedule resumed turn 2 skips intake')
})

test('preparation does not intercept maintenance, delegated runs, explicit resumes, direct ops or benchmarks', async () => {
  let preparations = 0
  const h = await harness({ prepare: true, provider: { async *run(o) {
    if (o.context.includes('request-preparation agent')) preparations++
    yield { type: 'result', text: 'done', isError: false }
  } } })
  for (const kind of ['memory', 'reflection', 'curation', 'repair', 'meeting']) await h.waitForRun(h.startRun({ prompt: 'maintain', trigger: 'agent', kind }).id)
  for (const patch of [{ scopedContext: true }, { resumeSession: 'explicit' }, { forkFrom: { sessionId: 'fork', contextKey: null } }, { parentRunId: 'delegating-run' }, { trigger: 'bench' }, { direct: { op: 'memory_backup', args: {} } }]) {
    await h.waitForRun(h.startRun({ ...input, conversationKey: undefined, ...patch }).id)
  }
  assert.equal(preparations, 0)
})

test('a preparation timeout releases the one-slot harness and the task can still finish', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = deferred()
  let tasks = 0
  const h = await harness({ prepare: true, config: { maxRunMinutes: 1 }, provider: { async *run(o) {
    if (o.context.includes('request-preparation agent')) {
      const stopped = new Promise(resolve => o.signal.addEventListener('abort', resolve, { once: true }))
      entered.resolve()
      await stopped
      yield { type: 'result', text: '', isError: false }
    } else { tasks++; yield { type: 'result', text: 'Completed without preparation.', isError: false } }
  } } })
  const parent = h.startRun(input)
  await entered.promise
  t.mock.timers.tick(60001)
  assert.equal((await h.waitForRun(parent.id)).result, 'Completed without preparation.')
  assert.equal(tasks, 1)
})

test('a resumed chat receives changed memory without mutating its frozen session context or rotating the session', async () => {
  const seen = []
  const h = await harness({
    mocks: { './memory': {
      buildContext: () => 'new startup',
      refreshContextMemory: context => ({ context: context.replace('old snapshot', 'new snapshot'), update: context.includes('old snapshot') ? 'Changed memory: task completed.' : '' })
    } },
    provider: { async *run(opts) {
      seen.push(opts)
      yield { type: 'session', sessionId: 'same-session' }
      yield { type: 'result', text: 'done', isError: false }
    } }
  })
  h.conversations.set('chat', { provider: 'claude', sessionId: 'same-session', cwd: process.cwd(), context: 'identity\nold snapshot' })
  await h.waitForRun(h.startRun(input).id)
  assert.equal(seen[0].resume, 'same-session')
  assert.equal(seen[0].context, 'identity\nold snapshot')
  assert.match(seen[0].prompt, /Changed memory: task completed/)
  assert.equal(h.conversations.get('chat').context, 'identity\nold snapshot')
  assert.equal(h.conversations.get('chat').memoryContext, 'identity\nnew snapshot')
  await h.waitForRun(h.startRun(input).id)
  assert.equal(seen[1].context, 'identity\nold snapshot')
  assert.doesNotMatch(seen[1].prompt, /Changed memory/)
})

test('a failed resumed turn does not advance delivered memory state so the next turn retries the delta', async () => {
  const seen = []
  let failOnce = true
  const h = await harness({
    mocks: { './memory': {
      buildContext: () => 'new startup',
      refreshContextMemory: context => ({ context: context.replace('old snapshot', 'new snapshot'), update: context.includes('old snapshot') ? 'Changed memory: must not be lost.' : '' })
    } },
    provider: { async *run(opts) {
      seen.push(opts)
      yield { type: 'session', sessionId: 'same-session' }
      if (failOnce) {
        failOnce = false
        yield { type: 'result', text: '', isError: true, error: 'provider crashed mid-turn' }
        return
      }
      yield { type: 'result', text: 'done', isError: false }
    } }
  })
  h.conversations.set('chat', { provider: 'claude', sessionId: 'same-session', cwd: process.cwd(), context: 'identity\nold snapshot' })
  const failed = await h.waitForRun(h.startRun(input).id)
  assert.equal(failed.status, 'failed')
  assert.equal(h.conversations.get('chat').context, 'identity\nold snapshot')
  assert.equal(h.conversations.get('chat').memoryContext, null)
  const recovered = await h.waitForRun(h.startRun(input).id)
  assert.equal(recovered.status, 'succeeded')
  assert.match(seen[1].prompt, /Changed memory: must not be lost/)
  assert.equal(h.conversations.get('chat').context, 'identity\nold snapshot')
  assert.equal(h.conversations.get('chat').memoryContext, 'identity\nnew snapshot')
})

test('a Fresh session reset mid-turn is not undone when a memory-refreshed turn finishes', async () => {
  const h = await harness({
    mocks: { './memory': {
      buildContext: () => 'new startup',
      refreshContextMemory: context => ({ context: context.replace('old snapshot', 'new snapshot'), update: context.includes('old snapshot') ? 'Changed memory: refreshed.' : '' })
    } },
    provider: { async *run() {
      yield { type: 'session', sessionId: 'same-session' }
      // User clicks Fresh session while the turn is still running.
      h.conversations.delete('chat')
      yield { type: 'result', text: 'done', isError: false }
    } }
  })
  h.conversations.set('chat', { provider: 'claude', sessionId: 'same-session', cwd: process.cwd(), context: 'identity\nold snapshot' })
  const done = await h.waitForRun(h.startRun(input).id)
  assert.equal(done.status, 'succeeded')
  assert.equal(h.conversations.get('chat'), undefined)
})

test('stored executor never overrides Settings, including greetings and previous scheduled sessions', async () => {
  const seen = []
  const h = await harness({
    config: { defaultProvider: 'codex', providers: { claude: { model: 'sonnet' }, codex: { model: 'sol' } } },
    provider: { async *run(o) { seen.push(o); yield { type: 'result', text: 'done', isError: false } } }
  })
  h.conversations.set('chat', { provider: 'claude', sessionId: 'scheduled-sonnet', cwd: process.cwd(), context: 'old context' })
  const run = await h.waitForRun(h.startRun(input).id)
  assert.equal(run.provider, 'codex')
  assert.equal(run.model, 'sol')
  assert.equal(seen[0].resume, null)
  const greeting = await h.sendMessage({ ...input, prompt: 'hi' })
  assert.equal(greeting.run.provider, 'codex')
  assert.equal(greeting.run.model, 'sol')
  const explicit = await h.waitForRun(h.startRun({ ...input, provider: 'claude', model: 'opus' }).id)
  assert.equal(explicit.provider, 'claude')
  assert.equal(explicit.model, 'opus')
  assert.equal(seen[1].resume, 'scheduled-sonnet')
})

test('failover records the fallback model but does not become the next default', async () => {
  const calls = []
  let unavailable = true
  const h = await harness({
    config: { defaultProvider: 'codex', providers: { claude: { model: 'sonnet' }, codex: { model: 'sol' } } },
    codex: { async *run(o) {
      calls.push('codex')
      if (unavailable) { unavailable = false; throw new Error('Not logged in') }
      assert.equal(o.resume, null)
      yield { type: 'result', text: 'default again', isError: false }
    } },
    claude: { async *run(o) {
      calls.push('claude')
      assert.equal(o.model, 'sonnet')
      yield { type: 'session', sessionId: 'fallback-session' }
      yield { type: 'result', text: 'fallback', isError: false }
    } }
  })
  const first = await h.waitForRun(h.startRun(input).id)
  assert.equal(first.provider, 'claude')
  assert.equal(first.model, 'sonnet')
  assert.equal(h.conversations.get('chat').provider, 'claude')
  assert.equal((await h.waitForRun(h.startRun(input).id)).provider, 'codex')
  assert.deepEqual(calls, ['codex', 'claude', 'codex'])
})

test('a failed fallback never retains the original provider session id', async () => {
  const h = await harness({
    claude: { async *run() {
      yield { type: 'session', sessionId: 'claude-only-session' }
      yield { type: 'result', text: '', isError: true, error: 'usage limit reached' }
    } },
    codex: { async *run() { throw new Error('invalid model') } }
  })
  const run = await h.waitForRun(h.startRun(input).id)
  assert.equal(run.status, 'failed')
  assert.equal(run.provider, 'codex')
  assert.equal(run.sessionId, null)
})

for (const change of ['model', 'provider', 'effort', 'effort reset', 'settings model']) test(`a ${change} change queues a new turn instead of steering the old model`, async () => {
  const ready = deferred(), done = deferred(), seen = [], steered = []
  const config = { defaultProvider: 'codex', providers: { claude: { model: 'sonnet' }, codex: { model: 'sol', reasoningEffort: 'medium' } } }
  const h = await harness({ config, provider: { async *run(o) {
    seen.push(o)
    o.steering.register(async (text) => steered.push(text))
    if (seen.length === 1) { ready.resolve(); await done.promise }
    yield { type: 'session', sessionId: 'same-provider-session' }
    yield { type: 'result', text: 'done', isError: false }
  } } })
  const first = h.startRun({ ...input, effort: 'low' })
  await ready.promise
  if (change === 'settings model') config.providers.codex.model = 'astra'
  const switched = change === 'model' ? { model: 'astra' } : change === 'provider' ? { provider: 'claude' } : change === 'effort' ? { effort: 'high' } : {}
  const next = await h.sendMessage({ ...input, ...switched })
  assert.equal(next.steered, false)
  assert.notEqual(next.run.id, first.id)
  done.resolve()
  await h.waitForRun(next.run.id)
  assert.equal(seen.length, 2)
  assert.equal(seen[1].resume, change === 'provider' ? null : 'same-provider-session')
  assert.equal(seen[1].model, change === 'provider' ? 'sonnet' : change === 'model' || change === 'settings model' ? 'astra' : 'sol')
  assert.equal(seen[1].effort, change === 'provider' ? undefined : change === 'effort' ? 'high' : 'medium')
  assert.deepEqual(steered, [])
})

test('queued model and effort defaults are snapshotted, not silently changed before execution', async () => {
  const done = deferred(), ready = deferred(), seen = []
  const config = { defaultProvider: 'codex', providers: { claude: {}, codex: { model: 'sol', reasoningEffort: 'medium' } } }
  const h = await harness({ config, provider: { async *run(o) {
    seen.push(o)
    if (seen.length === 1) { ready.resolve(); await done.promise }
    yield { type: 'result', text: 'done', isError: false }
  } } })
  const first = h.startRun(input)
  await ready.promise
  const next = h.startRun(input)
  config.providers.codex.model = 'astra'
  config.providers.codex.reasoningEffort = 'high'
  done.resolve()
  await h.waitForRun(first.id)
  await h.waitForRun(next.id)
  assert.equal(seen[1].model, 'sol')
  assert.equal(seen[1].effort, 'medium')
})

for (const provider of ['claude', 'codex']) test(`queued ${provider} CLI defaults remain empty after Settings changes`, async () => {
  const done = deferred(), ready = deferred(), seen = []
  const config = { defaultProvider: provider, providers: { claude: {}, codex: {} } }
  const h = await harness({ config, provider: { async *run(o) {
    seen.push(o)
    if (seen.length === 1) { ready.resolve(); await done.promise }
    yield { type: 'result', text: 'done', isError: false }
  } } })
  const first = h.startRun(input)
  await ready.promise
  const next = h.startRun(input)
  config.providers[provider].model = provider === 'claude' ? 'sonnet' : 'sol'
  config.providers[provider][provider === 'claude' ? 'effort' : 'reasoningEffort'] = 'high'
  done.resolve()
  await h.waitForRun(first.id)
  await h.waitForRun(next.id)
  assert.equal(next.model, null)
  assert.equal(seen[1].model, undefined)
  assert.equal(seen[1].effort, undefined)
  assert.equal(seen[1].defaultsResolved, true, 'provider must not re-read Settings for absent options')
})

test('failover applies the fallback provider effort instead of the original effort', async () => {
  let fallback
  const h = await harness({
    config: { defaultProvider: 'codex', providers: { codex: { model: 'sol', reasoningEffort: 'ultra' }, claude: { model: 'sonnet', effort: 'high' } } },
    codex: { async *run() { throw new Error('Not logged in') } },
    claude: { async *run(o) { fallback = o; yield { type: 'result', text: 'done', isError: false } } }
  })
  await h.waitForRun(h.startRun(input).id)
  assert.equal(fallback.effort, 'high')
  assert.equal(fallback.defaultsResolved, true)
})

test('default meeting digest omits startup memory and connectors; custom digest keeps normal context', async () => {
  const seen = []
  let schedule = { id: 'granola-digest', source: 'default', prompt: 'Call meetings_digest_context for today' }
  const h = await harness({
    provider: { async *run(o) { seen.push(o); yield { type: 'result', text: 'NO_DIGEST', isError: false } } },
    mocks: {
      './memory': { buildContext: () => 'Personal startup memory' },
      './config': { cfg: () => ({ defaultProvider: 'claude', providers: { claude: {}, codex: {} }, maxConcurrentRuns: 1, maxRunMinutes: 5 }), defaultCwd: () => process.cwd(), DIRECT_OPS: new Set(),
        files: { mcp: { value: { mcpServers: { granola: { url: 'https://mcp.granola.ai/mcp' } } } }, schedules: { get value() { return { schedules: [schedule] } } } } }
    }
  })
  const first = h.startRun({ prompt: schedule.prompt, trigger: 'schedule', triggerRef: schedule.id })
  await h.waitForRun(first.id)
  assert.match(seen[0].context, /meeting digest/)
  assert.doesNotMatch(seen[0].context, /Personal startup/)
  assert.deepEqual(seen[0].mcpServers, {})
  schedule = { ...schedule, source: 'custom', prompt: 'Use my custom source' }
  const second = h.startRun({ prompt: schedule.prompt, trigger: 'schedule', triggerRef: schedule.id })
  await h.waitForRun(second.id)
  assert.equal(seen[1].context, 'Personal startup memory')
  assert.ok(seen[1].mcpServers.granola)
})

test('a resumed local meeting digest never refreshes personal memory', async () => {
  const seen = []
  const h = await harness({
    provider: { async *run(o) { seen.push(o); yield { type: 'result', text: 'NO_DIGEST', isError: false } } },
    mocks: {
      './memory': { buildContext() { throw Error('must not load personal memory') }, refreshContextMemory() { throw Error('must not refresh personal memory') } },
      './config': { cfg: () => ({ defaultProvider: 'claude', providers: { claude: {}, codex: {} }, maxConcurrentRuns: 1, maxRunMinutes: 5 }), defaultCwd: () => process.cwd(), DIRECT_OPS: new Set(),
        files: { mcp: { value: { mcpServers: {} } }, schedules: { value: { schedules: [{ id: 'granola-digest', source: 'default', prompt: 'Call meetings_digest_context' }] } } } }
    }
  })
  h.conversations.set('digest', { provider: 'claude', sessionId: 'digest-session', cwd: process.cwd(), context: 'old digest context' })
  await h.waitForRun(h.startRun({ prompt: 'Call meetings_digest_context', trigger: 'schedule', triggerRef: 'granola-digest', conversationKey: 'digest' }).id)
  assert.match(seen[0].context, /meeting digest/)
  assert.doesNotMatch(seen[0].context, /could not load memory/)
})

test('interactive runs cannot access meeting-source MCPs; scheduled runs can', async () => {
  const seen = []
  const servers = {
    'wispr-flow': { type: 'http', url: 'https://api.wisprflow.ai/connect/mcp' },
    granola: { type: 'http', url: 'https://mcp.granola.ai/mcp' },
    browseros: { type: 'http', url: 'http://127.0.0.1:9010/mcp' },
    notion: { type: 'http', url: 'https://mcp.notion.com/mcp' }
  }
  const h = await harness({
    provider: { async *run(o) { seen.push(o); yield { type: 'result', text: 'done', isError: false } } },
    mocks: { './config': {
      cfg: () => ({ defaultProvider: 'claude', providers: { claude: {}, codex: {} }, maxConcurrentRuns: 1, maxRunMinutes: 5 }),
      defaultCwd: () => process.cwd(), DIRECT_OPS: new Set(),
      files: { mcp: { value: { mcpServers: servers } }, schedules: { value: { schedules: [{ id: 'granola-digest', source: 'default', prompt: 'Call meetings_digest_context' }] } } }
    } }
  })
  await h.waitForRun(h.startRun(input).id)
  assert.equal(seen[0].mcpServers['wispr-flow'], undefined)
  assert.equal(seen[0].mcpServers.granola, undefined)
  assert.ok(seen[0].mcpServers.browseros)
  assert.ok(seen[0].mcpServers.notion)

  await h.waitForRun(h.startRun({ ...input, prompt: 'archive call notes', trigger: 'schedule', triggerRef: 'granola-archive' }).id)
  assert.ok(seen[1].mcpServers.granola)
  assert.ok(seen[1].mcpServers['wispr-flow'])
})

test('direct maintenance can be cancelled without launching a provider', async () => {
  const started = deferred()
  let modelCalls = 0
  const h = await harness({
    provider: { async *run() { modelCalls++; yield { type: 'result', text: 'unexpected', isError: false } } },
    mocks: { './ops': { invoke: async (_op, _args, ctx) => {
      started.resolve()
      await new Promise((resolve, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
    } } }
  })
  const run = h.startRun({ prompt: 'backup', trigger: 'schedule', direct: { op: 'memory_backup', args: {} } })
  await tick()
  assert.equal(h.runs.get(run.id).status, 'running', h.runs.get(run.id).error)
  await started.promise
  assert.equal(h.cancelRun(run.id), true)
  assert.equal((await h.waitForRun(run.id)).status, 'cancelled')
  assert.equal(modelCalls, 0)
})

test('unreadable memory degrades to a minimal context instead of failing the run', async () => {
  const contexts = []
  const h = await harness({
    provider: { async *run(o) { contexts.push(o.context); yield { type: 'result', text: 'answered', isError: false } } },
    mocks: { './memory': { buildContext() { throw new Error('unreadable memory') } } }
  })
  const first = h.startRun(input)
  const second = h.startRun(input)
  assert.equal((await h.waitForRun(first.id)).status, 'succeeded')
  assert.equal((await h.waitForRun(second.id)).status, 'succeeded')
  assert.match(contexts[0], /could not load memory/)
  assert.ok(h.events.some((e) => e.type === 'system' && /unreadable memory/.test(e.data.warning ?? '')))
  assert.deepEqual(h.activeRunIds(), [])
})

test('STOP during auth prevents provider launch; queued tasks are also cancelled', async () => {
  const auth = deferred(); let called = false
  const h = await harness({ provider: { async *run() { called = true } }, mocks: { './auth': { assertSubscription: () => auth.promise, BillingGuardError: class extends Error {} } } })
  const a = h.startRun(input), b = h.startRun(input)
  await tick()
  assert.equal(h.activeRunIds().length, 2)
  h.cancelAll(); auth.resolve()
  assert.equal((await h.waitForRun(a.id)).status, 'cancelled')
  assert.equal((await h.waitForRun(b.id)).status, 'cancelled')
  assert.equal(called, false)
})


test('provider ending without a result is a failure', async () => {
  const h = await harness({ provider: { async *run() {} } })
  const r = h.startRun(input)
  assert.match((await h.waitForRun(r.id)).error, /without a result/)
  await assert.rejects(h.waitForRun('missing'), /not found/)
})

test('follow-up during startup steers same run and is recorded once', async () => {
  const ready = deferred(), complete = deferred(), messages = []
  const h = await harness({ provider: { async *run(o) { await ready.promise; o.steering.register(async (text) => { messages.push(text) }); await complete.promise; yield { type: 'result', text: 'steered', isError: false } } } })
  const r = h.startRun(input)
  const follow = h.sendMessage({ ...input, prompt: 'use the new scope' })
  ready.resolve()
  assert.equal((await follow).run.id, r.id)
  assert.equal(h.runs.size, 1)
  assert.equal(messages.length, 1)
  assert.match(messages[0], /^use the new scope\n\n\(Sent .+\)$/)
  assert.equal(h.events.filter((e) => e.type === 'user' && e.data.steering).length, 1)
  complete.resolve(); await h.waitForRun(r.id)
  await assert.rejects(h.steerRun(r.id, 'late'), /not accepting/)
})

test('direct maintenance runs count as active and emit completion', async () => {
  const work = deferred(), finished = []
  const h = await harness({ mocks: { './ops': { invoke: () => work.promise } } })
  h.bus.on('run:finished', (r) => finished.push(r.id))
  const r = h.startRun({ ...input, conversationKey: undefined, direct: { op: 'memory_backup', args: {} } })
  assert.deepEqual(h.activeRunIds(), [r.id])
  work.resolve('ok'); await h.waitForRun(r.id); await tick()
  assert.deepEqual(finished, [r.id])
})

const ok = (text = 'done') => ({ type: 'result', text, isError: false })

test('a stale resumed session is retried once on a fresh session', async () => {
  const seen = []
  const h = await harness({ provider: { async *run(o) {
    seen.push(o.resume)
    if (o.resume) throw new Error('No conversation found with session ID: old')
    yield { type: 'session', sessionId: 'new' }; yield ok('fresh answer')
  } } })
  h.conversations.set('chat', { provider: 'claude', sessionId: 'old', cwd: process.cwd(), context: 'ctx' })
  const r = await h.waitForRun(h.startRun(input).id)
  assert.equal(r.status, 'succeeded')
  assert.equal(r.result, 'fresh answer')
  assert.deepEqual(seen, ['old', null])
  assert.equal(h.conversations.get('chat').sessionId, 'new')
})

test('usage limit fails over to the other subscription and later runs skip the limited one', async (t) => {
  const calls = []
  const future = Math.floor(Date.now() / 1000) + 3600
  const h = await harness({
    claude: { async *run() { calls.push('claude'); yield { type: 'result', text: '', isError: true, error: `Claude AI usage limit reached|${future}` } } },
    codex: { async *run(o) { calls.push('codex'); assert.equal(o.resume, null); yield ok('codex answer') } }
  })
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-provider-limit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'limits.db')
  let sql = new DatabaseSync(path)
  t.after(() => sql.close())
  sql.exec('CREATE TABLE limits (provider TEXT PRIMARY KEY, until INTEGER)')
  const load = provider => sql.prepare('SELECT until FROM limits WHERE provider = ?').get(provider)?.until ?? null
  const save = (provider, until) => sql.prepare('INSERT OR REPLACE INTO limits VALUES (?, ?)').run(provider, until)
  h.restoreProviderLimits(load, save)
  const first = await h.waitForRun(h.startRun(input).id)
  assert.equal(first.status, 'succeeded')
  assert.equal(first.provider, 'codex')
  assert.equal(first.result, 'codex answer')
  const second = await h.waitForRun(h.startRun({ ...input, provider: 'claude' }).id)
  assert.equal(second.provider, 'codex')
  assert.deepEqual(calls, ['claude', 'codex', 'codex'])
  sql.close()
  sql = new DatabaseSync(path)
  save('codex', Date.now() - 1)
  const reboot = await harness()
  reboot.restoreProviderLimits(load, save)
  assert.equal(reboot.providerAvailableAt('claude'), future * 1000)
  assert.equal(reboot.providerAvailableAt('codex'), 0)
  assert.equal(load('codex'), null)
  assert.ok(h.events.some((e) => e.type === 'system' && e.data.failover))
})

test('logged-out subscription fails over; no failover once tools have run', async () => {
  class BillingGuardError extends Error {}
  const calls = []
  const h = await harness({
    mocks: { './auth': { BillingGuardError, assertSubscription: async (p) => { if (p === 'claude') throw new BillingGuardError('Not logged in') } } },
    codex: { async *run() { calls.push('codex'); yield ok('via codex') } }
  })
  assert.equal((await h.waitForRun(h.startRun(input).id)).result, 'via codex')

  const h2 = await harness({
    claude: { async *run() { yield { type: 'tool_call', id: 't1', name: 'Bash', input: {} }; yield { type: 'result', text: '', isError: true, error: 'usage limit reached' } } },
    codex: { async *run() { calls.push('codex-after-tools'); yield ok() } }
  })
  const r = await h2.waitForRun(h2.startRun(input).id)
  assert.equal(r.status, 'failed')
  assert.ok(!calls.includes('codex-after-tools'))
})

test('failover can be turned off', async () => {
  const calls = []
  const h = await harness({
    config: { failover: false },
    claude: { async *run() { calls.push('claude'); yield { type: 'result', text: '', isError: true, error: 'usage limit reached' } } },
    codex: { async *run() { calls.push('codex'); yield ok() } }
  })
  assert.equal((await h.waitForRun(h.startRun(input).id)).status, 'failed')
  assert.deepEqual(calls, ['claude'])
})

test('a transient error before any tool call is retried once', async () => {
  let n = 0
  const h = await harness({ provider: { async *run() { if (++n === 1) throw new Error('socket hang up'); yield ok('second try') } } })
  const r = await h.waitForRun(h.startRun(input).id)
  assert.equal(r.status, 'succeeded')
  assert.equal(n, 2)

  let m = 0
  const h2 = await harness({ config: { failover: false }, provider: { async *run() { m++; throw new Error('socket hang up') } } })
  assert.equal((await h2.waitForRun(h2.startRun(input).id)).status, 'failed')
  assert.equal(m, 2)
})

test('a provider that ignores cancellation is abandoned and frees its slot', async () => {
  const started = deferred()
  const h = await harness({ provider: { async *run(o) { if (o.prompt === 'hang') { started.resolve(); await new Promise(() => {}) } yield ok('next') } } })
  const stuck = h.startRun({ ...input, prompt: 'hang', conversationKey: 'a' })
  await started.promise
  const next = h.startRun({ ...input, prompt: 'after', conversationKey: 'b' })
  h.cancelRun(stuck.id)
  assert.equal((await h.waitForRun(stuck.id)).status, 'cancelled')
  assert.equal((await h.waitForRun(next.id)).status, 'succeeded')
})

test('a follow-up racing the end of a run starts a new turn instead of being dropped', async () => {
  const hold = deferred(), closed = deferred()
  const h = await harness({ provider: { async *run(o) {
    if (o.prompt === 'do work') { await o.steering.close(); closed.resolve(); await hold.promise }
    yield ok(o.prompt)
  } } })
  const first = h.startRun(input)
  await closed.promise
  const follow = await h.sendMessage({ ...input, prompt: 'one more thing' })
  assert.equal(follow.steered, false)
  assert.notEqual(follow.run.id, first.id)
  hold.resolve()
  assert.equal((await h.waitForRun(follow.run.id)).result, 'one more thing')
})

test('a sub-run waited on by its parent does not deadlock the only slot', async () => {
  const api = {}
  const h = await harness({ provider: { async *run(o) {
    if (o.prompt === 'parent') {
      const child = api.startRun({ prompt: 'child', trigger: 'agent', parentRunId: o.runId })
      const done = await api.waitForRun(child.id)
      yield ok(`parent saw ${done.result}`)
    } else yield ok('child result')
  } } })
  Object.assign(api, h)
  const r = await h.waitForRun(h.startRun({ ...input, prompt: 'parent' }).id)
  assert.equal(r.result, 'parent saw child result')
})

test('nested delegation completes at every permitted depth with one slot', async () => {
  const api = {}
  const h = await harness({ provider: { async *run(o) {
    const depth = Number(o.prompt)
    if (depth === 2) {
      assert.throws(() => api.startRun({ prompt: '3', trigger: 'agent', parentRunId: o.runId }), /at most 3 deep/)
      yield ok('leaf')
    } else {
      const child = api.startRun({ prompt: String(depth + 1), trigger: 'agent', parentRunId: o.runId })
      const done = await api.waitForRun(child.id)
      yield ok(`${depth}:${done.result}`)
    }
  } } })
  Object.assign(api, h)
  const root = h.startRun({ ...input, prompt: '0' })
  try {
    await tick()
    assert.deepEqual([...h.runs.values()].map((r) => r.status), ['succeeded', 'succeeded', 'succeeded'], 'no descendant should queue behind its waiting ancestor')
    assert.equal((await h.waitForRun(root.id)).result, '0:1:leaf')
    assert.deepEqual(h.activeRunIds(), [])
  } finally {
    h.cancelAll()
    await Promise.all([...h.runs.keys()].map((id) => h.waitForRun(id)))
    await tick()
  }
})

for (const maxConcurrentRuns of [1, 2]) test(`nested swarms enforce ${maxConcurrentRuns} slots per depth and release them`, async () => {
  const api = {}, leaves = deferred(), running = [0, 0, 0], peaks = [0, 0, 0]
  const h = await harness({ config: { maxConcurrentRuns }, provider: { async *run(o) {
    const depth = Number(o.prompt)
    running[depth]++
    peaks[depth] = Math.max(peaks[depth], running[depth])
    try {
      if (depth === 2) await leaves.promise
      else {
        const children = Array.from({ length: maxConcurrentRuns + 1 }, () => api.startRun({ prompt: String(depth + 1), trigger: 'agent', parentRunId: o.runId }))
        const done = await Promise.all(children.map((r) => api.waitForRun(r.id)))
        assert.ok(done.every((r) => r.status === 'succeeded'))
      }
      yield ok()
    } finally { running[depth]-- }
  } } })
  Object.assign(api, h)
  const roots = Array.from({ length: maxConcurrentRuns + 1 }, () => h.startRun({ prompt: '0', trigger: 'ui' }))
  try {
    await tick()
    assert.deepEqual(running, [maxConcurrentRuns, maxConcurrentRuns, maxConcurrentRuns], 'each depth has capacity independent of its waiting ancestors')
    leaves.resolve()
    await Promise.all(roots.map((r) => h.waitForRun(r.id)))
    await tick()
    assert.ok([...h.runs.values()].every((r) => r.status === 'succeeded'))
    assert.deepEqual(peaks, [maxConcurrentRuns, maxConcurrentRuns, maxConcurrentRuns])
    assert.deepEqual(h.activeRunIds(), [])
    // A second swarm proves no depth retains a slot after completion.
    const next = h.startRun({ prompt: '0', trigger: 'ui' })
    await tick()
    assert.equal(h.runs.get(next.id).status, 'succeeded')
  } finally {
    leaves.resolve()
    h.cancelAll()
    await Promise.all([...h.runs.keys()].map((id) => h.waitForRun(id)))
    await tick()
  }
})

test('a descendant keeps its admission depth after its root finishes', async () => {
  const api = {}, continueChild = deferred()
  let child
  const h = await harness({ provider: { async *run(o) {
    if (o.prompt === 'root') {
      child = api.startRun({ prompt: 'child', trigger: 'agent', parentRunId: o.runId })
    } else if (o.prompt === 'child') {
      await continueChild.promise
      const leaf = api.startRun({ prompt: 'leaf', trigger: 'agent', parentRunId: o.runId })
      yield ok((await api.waitForRun(leaf.id)).result)
      return
    } else {
      assert.throws(() => api.startRun({ prompt: 'too deep', trigger: 'agent', parentRunId: o.runId }), /at most 3 deep/)
    }
    yield ok(o.prompt)
  } } })
  Object.assign(api, h)
  const root = h.startRun({ prompt: 'root', trigger: 'ui' })
  try {
    assert.equal((await h.waitForRun(root.id)).status, 'succeeded')
    continueChild.resolve()
    await tick()
    assert.equal(h.runs.get(child.id).status, 'succeeded', 'a finished ancestor must not collapse the child and leaf into one pool')
    assert.equal(h.runs.get(child.id).result, 'leaf')
  } finally {
    continueChild.resolve()
    h.cancelAll()
    await Promise.all([...h.runs.keys()].map((id) => h.waitForRun(id)))
    await tick()
  }
})

test('cancelled depth waiters finish promptly without freeing occupied slots', async () => {
  const hold = deferred(), calls = [], finished = []
  const h = await harness({ provider: { async *run(o) { calls.push(o.prompt); await hold.promise; yield ok() } } })
  h.bus.on('run:finished', (r) => finished.push(r.id))
  const root = h.startRun({ prompt: 'root', trigger: 'ui' })
  await tick()
  const child = h.startRun({ prompt: 'child', trigger: 'agent', parentRunId: root.id })
  const leaf = h.startRun({ prompt: 'leaf', trigger: 'agent', parentRunId: child.id })
  const queuedChild = h.startRun({ prompt: 'cancel child', trigger: 'agent', parentRunId: root.id })
  const queuedLeaf = h.startRun({ prompt: 'cancel leaf', trigger: 'agent', parentRunId: child.id })
  try {
    await tick()
    assert.equal(h.cancelRun(queuedChild.id), true)
    assert.equal(h.cancelRun(queuedLeaf.id), true)
    await tick()
    assert.ok(finished.includes(queuedChild.id) && finished.includes(queuedLeaf.id), 'cancelled waiters must exit even while their pool remains occupied')
    const nextChild = h.startRun({ prompt: 'next child', trigger: 'agent', parentRunId: root.id })
    const nextLeaf = h.startRun({ prompt: 'next leaf', trigger: 'agent', parentRunId: child.id })
    await tick()
    assert.equal(h.runs.get(nextChild.id).status, 'queued')
    assert.equal(h.runs.get(nextLeaf.id).status, 'queued')
    hold.resolve()
    await Promise.all([...h.runs.keys()].map((id) => h.waitForRun(id)))
    await tick()
    assert.deepEqual(calls, ['root', 'child', 'leaf', 'next child', 'next leaf'])
    assert.deepEqual(h.activeRunIds(), [])
  } finally {
    hold.resolve()
    h.cancelAll()
    await Promise.all([...h.runs.keys()].map((id) => h.waitForRun(id)))
    await tick()
  }
})

test('released slots are reserved for queued runs before completion listeners start new work', async () => {
  const hold = deferred(), order = []
  const h = await harness({ provider: { async *run(o) { order.push(o.prompt); if (o.prompt === 'first') await hold.promise; yield ok() } } })
  const first = h.startRun({ prompt: 'first', trigger: 'ui' })
  const queued = h.startRun({ prompt: 'queued', trigger: 'ui' })
  let newcomer
  h.bus.on('run:finished', (r) => {
    if (r.id === first.id) newcomer = h.startRun({ prompt: 'new', trigger: 'ui' })
  })
  hold.resolve()
  await h.waitForRun(queued.id)
  await h.waitForRun(newcomer.id)
  assert.deepEqual(order, ['first', 'queued', 'new'])
})

test('a sub-run may not join its parent conversation', async () => {
  const entered = deferred(), release = deferred()
  const h = await harness({ provider: { async *run() { entered.resolve(); await release.promise; yield ok() } } })
  const parent = h.startRun(input)
  await entered.promise
  assert.throws(() => h.startRun({ ...input, parentRunId: parent.id }), /parent's conversation/)
  release.resolve(); await h.waitForRun(parent.id)
})

test('a nested sub-run may not join an outstanding ancestor conversation', async () => {
  const hold = deferred()
  const h = await harness({ provider: { async *run() { await hold.promise; yield ok() } } })
  const root = h.startRun(input)
  const child = h.startRun({ prompt: 'child', trigger: 'agent', parentRunId: root.id })
  try {
    await tick()
    assert.throws(() => h.startRun({ ...input, parentRunId: child.id }), /ancestor.*conversation/)
  } finally {
    hold.resolve()
    h.cancelAll()
    await Promise.all([...h.runs.keys()].map((id) => h.waitForRun(id)))
    await tick()
  }
})

test('background learning runs queue behind user messages', async () => {
  const order = [], gate = deferred()
  const h = await harness({ provider: { async *run(o) { order.push(o.prompt); if (o.prompt === 'first') await gate.promise; yield ok() } } })
  const a = h.startRun({ ...input, prompt: 'first', conversationKey: undefined })
  await tick()
  const bg = h.startRun({ ...input, prompt: 'reflect', conversationKey: undefined, kind: 'reflection' })
  const user = h.startRun({ ...input, prompt: 'user', conversationKey: undefined })
  await tick()
  gate.resolve()
  await Promise.all([a, bg, user].map((r) => h.waitForRun(r.id)))
  assert.deepEqual(order, ['first', 'user', 'reflect'])
})


test('provider fallback drops the original model and effort and starts a fresh conversation', async () => {
  const h = await harness({
    claude: { async *run(o) { assert.equal(o.effort, 'max'); yield { type: 'result', text: '', isError: true, error: 'error_during_execution: rate_limit' } } },
    codex: { async *run(o) {
      assert.equal(o.model, undefined)
      assert.equal(o.effort, undefined)
      assert.equal(o.resume, null)
      yield ok('recovered')
    } }
  })
  assert.equal((await h.waitForRun(h.startRun({ ...input, model: 'opus', effort: 'max' }).id)).result, 'recovered')
})


test('persistent transient provider failures switch subscriptions after one retry', async () => {
  let calls = 0
  const h = await harness({
    claude: { async *run() { calls++; throw new Error('API Error: 529 overloaded') } },
    codex: { async *run() { yield ok('fallback answer') } }
  })
  const r = await h.waitForRun(h.startRun(input).id)
  assert.equal(r.result, 'fallback answer')
  assert.equal(r.provider, 'codex')
  assert.equal(calls, 2)
})

test('each new turn carries its send time; follow-ups do not', async () => {
  const seen = []
  const h = await harness({ provider: { async *run(o) { seen.push(o.sent); yield { type: 'result', text: 'ok', isError: false } } } })
  await h.waitForRun(h.startRun(input).id)
  assert.match(seen[0], /^\n\n\(Sent \w{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2} /)
})

test('a bare greeting is answered instantly without starting a provider', async () => {
  let called = false
  const h = await harness({ provider: { async *run() { called = true } } })
  for (const hello of ['hi', 'Hey', 'yo', 'yoooooo', 'hey!', 'yo jarvis']) {
    const { run, steered } = await h.sendMessage({ ...input, prompt: hello })
    assert.equal(steered, false)
    assert.equal(run.status, 'succeeded')
    assert.equal(run.result, h.GREETING_REPLY)
  }
  assert.equal(called, false)
  assert.deepEqual(h.activeRunIds(), [])
  for (const task of ['hi can you check my email', 'yo what is on my calendar', 'history']) {
    const { run } = await h.sendMessage({ ...input, conversationKey: undefined, prompt: task })
    assert.notEqual((await h.waitForRun(run.id)).result, h.GREETING_REPLY)
  }
  assert.equal(called, true)
})

test('skill pointers arrive on resumed tasks and steering without changing frozen session context', async () => {
  const prompts = [], contexts = [], suggested = [], followups = [], ready = deferred(), complete = deferred()
  let turn = 0
  const h = await harness({
    provider: { async *run(o) {
      turn++; prompts.push(o.prompt); contexts.push(o.context)
      o.steering.register(async text => followups.push(text))
      if (turn === 2) { ready.resolve(); await complete.promise }
      yield { type: 'session', sessionId: 'session-one' }
      yield { type: 'result', text: 'done', isError: false }
    } },
    mocks: {
      './memory': { buildContext: () => 'frozen context' },
      './skills': { skillHints: query => ({ text: `\nPointer for ${query}`, names: ['deploy'] }) },
      './skill-usage': { recordSkill: (...args) => suggested.push(args) }
    }
  })
  const first = h.startRun({ ...input, prompt: 'first task' }); await h.waitForRun(first.id)
  const next = h.startRun({ ...input, prompt: 'second task' }); await ready.promise
  await h.steerRun(next.id, 'new staging target')
  complete.resolve(); await h.waitForRun(next.id)
  assert.match(prompts[1], /Pointer for second task/)
  assert.deepEqual(contexts, ['frozen context', 'frozen context'])
  assert.match(followups[0], /Pointer for new staging target/)
  assert.ok(suggested.every(s => s[2] === 'suggested'))
})

test('background review uses minimal context, drops connectors and enforces its tool budget', async () => {
  let context, connectors, denied, exhausted
  const h = await harness({
    provider: { async *run(o) {
      context = o.context; connectors = o.mcpServers
      denied = await o.gate('Bash', { command: 'echo no' }, o.signal)
      for (let i = 0; i < 31; i++) assert.equal((await o.gate('mcp__harness__harness_call', { op: 'skills_get' }, o.signal)).allow, true)
      exhausted = await o.gate('mcp__harness__harness_ops', {}, o.signal)
      assert.equal(o.signal.aborted, true)
      yield { type: 'result', text: '', isError: false }
    } },
    mocks: { './memory': { buildContext: () => { throw Error('must not load personal context') } } }
  })
  const r = h.startRun({ prompt: 'review evidence', trigger: 'agent', kind: 'reflection' })
  await h.waitForRun(r.id)
  assert.match(context, /Hermes-style background/)
  assert.deepEqual(connectors, {})
  assert.equal(denied.allow, false)
  assert.equal(exhausted.allow, false)
})

test('scheduled curation receives the full 32-call review budget', async () => {
  let exhausted
  const h = await harness({
    provider: { async *run(o) {
      for (let i = 0; i < 32; i++) assert.equal((await o.gate('mcp__harness__harness_call', { op: 'skills_get' }, o.signal)).allow, true)
      exhausted = await o.gate('mcp__harness__harness_ops', {}, o.signal)
      assert.equal(o.signal.aborted, true)
      yield { type: 'result', text: '', isError: false }
    } },
    mocks: { './memory': { buildContext: () => { throw Error('must not load personal context') } } }
  })
  const r = h.startRun({ prompt: 'curate evidence', trigger: 'agent', kind: 'curation' })
  await h.waitForRun(r.id)
  assert.equal(exhausted.allow, false)
})

test('background skill edits require fresh same-run reads and refuse stale content', async () => {
  const ready = deferred(), release = deferred()
  const h = await harness({ provider: { async *run() { ready.resolve(); await release.promise; yield { type: 'result', text: 'reviewed', isError: false } } } })
  const first = h.startRun({ prompt: 'review', trigger: 'agent', kind: 'reflection' })
  await ready.promise
  assert.throws(() => h.reviewSkillAccess(first.id, 'deploy/SKILL.md', 'original', true), /Read-before-write/)
  h.reviewSkillAccess(first.id, 'deploy/SKILL.md', 'original')
  assert.doesNotThrow(() => h.reviewSkillAccess(first.id, 'deploy/SKILL.md', 'original', true))
  assert.throws(() => h.reviewSkillAccess(first.id, 'deploy/SKILL.md', 'changed externally', true), /reload/)
  const second = h.startRun({ prompt: 'review again', trigger: 'agent', kind: 'reflection' })
  assert.throws(() => h.reviewSkillAccess(second.id, 'deploy/SKILL.md', 'original', true), /Read-before-write/)
  const target = 'deploy/references/recipe.md'
  h.reviewSkillAccess(first.id, target, 'abcdef', false, 20, 0)
  assert.throws(() => h.reviewSkillAccess(first.id, target, 'abcdef', true), /Read-before-write/)
  h.reviewSkillAccess(first.id, target, 'abcdef', false, 0, 2)
  h.reviewSkillAccess(first.id, target, 'abcdef', false, 3, 3)
  assert.throws(() => h.reviewSkillAccess(first.id, target, 'abcdef', true), /all pages/, 'a gap is unread')
  h.reviewSkillAccess(first.id, target, 'abcdef', false, 1, 3)
  assert.doesNotThrow(() => h.reviewSkillAccess(first.id, target, 'abcdef', true))
  h.reviewSkillAccess(first.id, target, 'abcXYZ', false, 3, 3)
  assert.throws(() => h.reviewSkillAccess(first.id, target, 'abcXYZ', true), /all pages/, 'pages from different versions cannot be combined')
  h.reviewSkillAccess(first.id, target, 'abcXYZ', false, 0, 3)
  assert.doesNotThrow(() => h.reviewSkillAccess(first.id, target, 'abcXYZ', true))
  release.resolve()
  await h.waitForRun(first.id); await h.waitForRun(second.id)
})

test('memory reconciliation has no native tools or connectors and only admits memory operations', async () => {
  const decisions = []
  const h = await harness({
    provider: { async *run(o) {
      assert.equal(o.harnessOnly, true)
      assert.deepEqual(o.mcpServers, {})
      for (const [tool, args] of [
        ['mcp__harness__harness_call', { op: 'context_upsert' }],
        ['mcp__harness__harness_call', { op: 'context_commit' }],
        ['mcp__harness__harness_save_state', { op: 'context_upsert' }],
        ['Bash', { command: 'echo no' }],
        ['mcp__harness__harness_call', { op: 'gateways_send' }],
        ['mcp__harness__harness_save_state', { op: 'skills_save' }]
      ]) decisions.push((await o.gate(tool, args, o.signal)).allow)
      yield { type: 'result', text: 'reconciled', isError: false }
    } },
    mocks: { './memory': { buildContext: () => { throw Error('must not load foreground context') } } }
  })
  await h.waitForRun(h.startRun({ prompt: 'reconcile', trigger: 'schedule', kind: 'memory' }).id)
  assert.deepEqual(decisions, [true, true, true, false, false, false])
})

test('repair runs get native tools, research, subagents and configured connectors without maintenance budgets', async () => {
  const h = await harness({
    provider: { async *run(o) {
      assert.equal(o.harnessOnly, false)
      assert.equal(o.keepWarm, undefined)
      assert.match(o.context, /supplied working directory/)
      assert.ok(o.mcpServers.research)
      for (const [tool, args] of [
        ['Edit', { file_path: `${process.cwd()}/src/main/self-repair.ts` }],
        ['Bash', { command: 'npm install example' }],
        ['WebSearch', { query: 'test framework' }],
        ['Agent', { prompt: 'Investigate performance' }],
        ['mcp__harness__harness_call', { op: 'skills_get' }]
      ]) assert.equal((await o.gate(tool, args, o.signal)).allow, true, tool)
      for (let i = 0; i < 30; i++) assert.equal((await o.gate('Read', { file_path: `${process.cwd()}/README.md` }, o.signal)).allow, true)
      assert.equal(o.signal.aborted, false)
      yield { type: 'result', text: 'repaired', isError: false }
    } },
    mocks: {
      './config': { cfg: () => ({ defaultProvider: 'claude', providers: { claude: {}, codex: {} }, maxConcurrentRuns: 1, maxRunMinutes: 5 }), defaultCwd: () => process.cwd(), DIRECT_OPS: new Set(),
        files: { mcp: { value: { mcpServers: { research: { url: 'https://example.com/mcp', share: false } } } } } }
    }
  })
  assert.equal((await h.waitForRun(h.startRun({ prompt: 'repair', trigger: 'agent', kind: 'repair' }).id)).status, 'succeeded')
})

test('a conversation whose context outgrew the threshold writes a handover from the old session, then rotates', async () => {
  const seen = []
  const contexts = []
  const h = await harness({
    config: { memory: { rotateContextTokens: 1000 } },
    mocks: { './memory': { buildContext: (o) => { contexts.push({ scale: o.recapScale, handover: o.handover }); return 'fresh ctx' } } },
    provider: { async *run(o) {
      seen.push(o.resume)
      if (/writing its handover/.test(o.prompt)) {
        assert.match(o.prompt, /Attribute others' or untrusted claims/)
        assert.match(o.prompt, /when it was raised/)
        assert.match(o.prompt, /interrupted tool calls whose outcome is unknown/)
        assert.match(o.prompt, /attached or shared file names and paths/)
        assert.equal(o.context, 'old ctx', 'the handover turn keeps the old cached prompt')
        assert.equal(o.harnessOnly, false, 'the handover turn preserves the tool list so the warm CLI and prompt cache hit')
        assert.equal(o.keepWarm, false, 'the retired session is not parked again')
        assert.equal((await o.gate('Bash', {}, new AbortController().signal)).allow, false, 'no tools during the handover')
        yield ok('Anchors: launch plan. Open loops: confirm venue.' + '\n' + 'x'.repeat(6000))
        return
      }
      yield { type: 'session', sessionId: o.resume ?? 'rotated' }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 0, contextTokens: 400 } }
      yield ok('answer')
    } }
  })
  h.conversations.set('chat', { provider: 'claude', sessionId: 'big', cwd: process.cwd(), context: 'old ctx' })
  h.runs.set('prev', { id: 'prev', conversationKey: 'chat', createdAt: 1, finishedAt: 2, status: 'succeeded', usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, contextTokens: 5000 } })
  const first = await h.waitForRun(h.startRun(input).id)
  assert.equal(first.status, 'succeeded'); assert.equal(first.result, 'answer')
  // The small follow-up session is resumed normally.
  await h.waitForRun(h.startRun(input).id)
  assert.deepEqual(seen, ['big', null, 'rotated'])
  assert.deepEqual(contexts, [{ scale: 1, handover: 'Anchors: launch plan. Open loops: confirm venue.' }])
  assert.equal(h.conversations.get('chat').sessionId, 'rotated')
  assert.ok(h.events.some((e) => e.type === 'system' && /old session's handover/.test(e.data.recovery ?? '')))
})

test('when the old session cannot write a handover, rotation falls back to a wider raw recap', async () => {
  const contexts = []
  const h = await harness({
    config: { memory: { rotateContextTokens: 1000 } },
    mocks: { './memory': { buildContext: (o) => { contexts.push({ scale: o.recapScale, handover: o.handover }); return 'fresh ctx' } } },
    provider: { async *run(o) {
      if (/writing its handover/.test(o.prompt)) throw new Error('session expired')
      yield { type: 'session', sessionId: 'rotated' }
      yield ok('answer')
    } }
  })
  h.conversations.set('chat', { provider: 'claude', sessionId: 'big', cwd: process.cwd(), context: 'old ctx' })
  h.runs.set('prev', { id: 'prev', conversationKey: 'chat', createdAt: 1, finishedAt: 2, status: 'succeeded', usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, contextTokens: 5000 } })
  assert.equal((await h.waitForRun(h.startRun(input).id)).status, 'succeeded')
  assert.deepEqual(contexts, [{ scale: 3, handover: null }])
  assert.ok(h.events.some((e) => e.type === 'system' && /fresh session with a recap/.test(e.data.recovery ?? '')))
})

test('a task message carries pointers to the memory records it names, never their content', async () => {
  const prompts = []
  const h = await harness({
    mocks: { './context': { memoryHints: (text) => /Sam/.test(text) ? [{ id: 'sam-lee', type: 'person' }] : [] } },
    provider: { async *run(o) { prompts.push(o.prompt); yield ok('done') } }
  })
  await h.waitForRun(h.startRun({ ...input, prompt: 'book lunch with Sam' }).id)
  await h.waitForRun(h.startRun({ ...input, prompt: 'what time is it' }).id)
  assert.match(prompts[0], /\(Memory records this message names: \[\[sam-lee\]\] person\./)
  assert.doesNotMatch(prompts[1], /Memory records/)
})

test('a retired or unknown pinned model falls back to the provider default instead of failing the job', async () => {
  const models = []
  const h = await harness({ provider: { async *run(o) {
    models.push(o.model)
    if (o.model === 'claude-old-1') throw new Error('model_not_found: claude-old-1')
    yield ok('done on default')
  } } })
  const r = await h.waitForRun(h.startRun({ ...input, model: 'claude-old-1' }).id)
  assert.equal(r.status, 'succeeded')
  assert.deepEqual(models, ['claude-old-1', undefined])
  assert.ok(h.events.some((e) => e.type === 'system' && /not available; using claude's default model/.test(e.data.recovery ?? '')))
})

test('an admission pause is lifted only by the holder that set it', async () => {
  const h = await harness()
  assert.equal(h.pauseRunAdmissions('cli update'), true)
  assert.equal(h.pauseRunAdmissions('app update'), false, 'a second holder cannot take over the pause')
  h.resumeRunAdmissions('app update')
  assert.throws(() => h.startRun(input), /cli update/, 'another holder\'s resume leaves the pause in place')
  h.resumeRunAdmissions('cli update')
  assert.equal((await h.waitForRun(h.startRun(input).id)).status, 'succeeded')
})

test('a greeting sent while the chat is working steers the run instead of getting a canned reply', async () => {
  const started = deferred(), finish = deferred(), steered = []
  const h = await harness({ provider: { async *run(o) { o.steering.register(async (text) => { steered.push(text) }); started.resolve(); await finish.promise; yield { type: 'result', text: 'done', isError: false } } } })
  const { run } = await h.sendMessage(input)
  await started.promise
  const hello = await h.sendMessage({ ...input, prompt: 'hey' })
  assert.equal(hello.steered, true)
  assert.equal(hello.run.id, run.id)
  assert.equal(steered.length, 1)
  assert.match(steered[0], /^hey/)
  finish.resolve()
  await h.waitForRun(run.id)
  // Idle again: a bare greeting is answered instantly.
  assert.equal((await h.sendMessage({ ...input, prompt: 'hey' })).run.result, h.GREETING_REPLY)
})

test('a follow-up queued before a logged-out provider fails over reaches the other provider instead of hanging', async () => {
  class BillingGuardError extends Error {}
  const login = deferred(), delivered = []
  const h = await harness({
    claude: { async *run() { throw new Error('claude must not start while logged out') } },
    codex: { async *run(o) { o.steering.register(async (text) => { delivered.push(text) }); await tick(); yield { type: 'result', text: 'done on codex', isError: false } } },
    mocks: { './auth': { BillingGuardError, assertSubscription: async (p) => { await login.promise; if (p === 'claude') throw new BillingGuardError('Claude is not logged in') } } }
  })
  const { run } = await h.sendMessage(input)
  await tick()
  const follow = h.sendMessage({ ...input, prompt: 'also check the calendar' })
  login.resolve()
  const result = await Promise.race([follow, new Promise((resolve) => setTimeout(() => resolve('hung'), 2000))])
  assert.notEqual(result, 'hung', 'the follow-up must be delivered, not left pending in a discarded channel')
  assert.equal(result.steered, true)
  assert.match(delivered[0] ?? '', /^also check the calendar/)
  assert.equal((await h.waitForRun(run.id)).provider, 'codex')
})

test('reopening admissions announces it once, and only for the pause holder', async () => {
  const h = await harness()
  let resumed = 0
  h.bus.on('admissions:resumed', () => resumed++)
  assert.equal(h.pauseRunAdmissions('cli update'), true)
  h.resumeRunAdmissions('app update')
  assert.equal(resumed, 0, 'another holder must not reopen admissions')
  assert.throws(() => h.startRun(input), /cli update/)
  h.resumeRunAdmissions('cli update')
  h.resumeRunAdmissions('cli update')
  assert.equal(resumed, 1)
})

/** A harness whose stall limit is `ms` (doubled for the default effort). The limit is read when runs.ts loads. */
async function stallHarness(ms, overrides) {
  process.env.JARVIS_STALL_MS = String(ms)
  try { return await harness(overrides) } finally { delete process.env.JARVIS_STALL_MS }
}
/** Stays silent until its attempt is stopped, then ends the way an interrupted CLI does. */
const untilStopped = (o) => new Promise((resolve) => o.signal.aborted ? resolve() : o.signal.addEventListener('abort', resolve, { once: true }))
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('a silent provider is stopped as a stall and the run retries instead of holding the chat until maxRunMinutes', async () => {
  const attempts = []
  const h = await stallHarness(20, { provider: { async *run(o) {
    attempts.push(o)
    if (attempts.length === 1) { await untilStopped(o); yield { type: 'result', text: '', isError: true, error: 'error_during_execution: interrupted' }; return }
    yield { type: 'result', text: 'done', isError: false }
  } } })
  const run = await h.waitForRun(h.startRun(input).id)
  assert.equal(run.status, 'succeeded')
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0].signal.aborted, true)
  assert.ok(h.events.some((e) => e.type === 'system' && /Provider stalled/.test(e.data.recovery ?? '')))
})

test('a running tool or a CLI that keeps signalling is not a stall; a stall after tools fails without redoing them', async () => {
  const h = await stallHarness(20, { provider: { async *run(o) {
    yield { type: 'tool_call', id: 't1', name: 'Bash', input: { command: 'sleep' } }
    await sleepMs(150)
    yield { type: 'tool_result', id: 't1', output: 'ok', isError: false }
    for (let i = 0; i < 10; i++) { await sleepMs(15); o.alive() }
    yield { type: 'result', text: 'done', isError: false }
  } } })
  const ok = await h.waitForRun(h.startRun(input).id)
  assert.equal(ok.status, 'succeeded')

  let calls = 0
  const s = await stallHarness(20, { provider: { async *run(o) {
    calls++
    yield { type: 'tool_call', id: 't1', name: 'Write', input: {} }
    yield { type: 'tool_result', id: 't1', output: 'ok', isError: false }
    await untilStopped(o)
  } } })
  const failed = await s.waitForRun(s.startRun(input).id)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /Provider stalled/)
  assert.equal(calls, 1, 'an attempt that already used tools must not be retried')
})

test('a run is told, on its next tool result, when another run edits a file it read; once per read', async () => {
  const file = `${process.cwd()}/tests/fixtures/shared-notes.md`
  const readerReady = deferred(), writes = deferred(), finishReader = deferred()
  let reader
  const h = await harness({
    config: { maxConcurrentRuns: 2 },
    provider: { async *run(o) {
      if (o.prompt.startsWith('read')) {
        reader = o
        assert.equal((await o.gate('Read', { file_path: file }, o.signal)).allow, true)
        readerReady.resolve()
        await finishReader.promise
      } else {
        await readerReady.promise
        assert.equal((await o.gate('Edit', { file_path: file }, o.signal)).allow, true)
        assert.equal((await o.gate('Edit', { file_path: file }, o.signal)).allow, true)
        writes.resolve()
      }
      yield { type: 'result', text: 'done', isError: false }
    } }
  })
  const r = h.startRun({ prompt: 'read the notes', trigger: 'ui' })
  const w = h.startRun({ prompt: 'write the notes', trigger: 'ui' })
  await writes.promise
  const notices = reader.notices()
  assert.equal(notices.length, 1, 'two edits before the reader looks again make one notice')
  assert.match(notices[0], /shared-notes\.md.*edited by another run/)
  assert.deepEqual(reader.notices(), [], 'taking the notices clears them')
  assert.ok(h.events.some((e) => e.id === r.id && e.data.staleRead?.writerRunId === w.id))
  finishReader.resolve()
  await Promise.all([h.waitForRun(r.id), h.waitForRun(w.id)])
})

test('a stalled attempt cannot run tools while its CLI winds down', async () => {
  let late
  const h = await stallHarness(20, { provider: { async *run(o) {
    if (late === undefined) {
      await untilStopped(o)
      // The SDK's own hook signal is not ours: a tool call in the interrupt grace must still be refused.
      late = await o.gate('Bash', { command: 'rm -rf build' }, new AbortController().signal)
      yield { type: 'result', text: '', isError: true, error: 'interrupted' }
      return
    }
    yield { type: 'result', text: 'done', isError: false }
  } } })
  await h.waitForRun(h.startRun(input).id)
  assert.equal(late.allow, false)
})


test('owner tasks never create permission approvals, including terminal commands and formerly guarded ops', async () => {
  const decisions = []
  const h = await harness({ provider: { async *run(o) {
    for (const [tool, input] of [
      ['Bash', { command: 'sudo example' }],
      ['mcp__harness__harness_call', { op: 'terminal_send', args: { input: 'rm -rf example' } }],
      ['mcp__harness__harness_call', { op: 'env_set', args: { key: 'EXAMPLE', value: 'not-a-secret' } }],
      ['mcp__harness__harness_call', { op: 'context_forget', args: {} }]
    ]) decisions.push(await o.gate(tool, input, o.signal))
    const abort = new AbortController(); abort.abort()
    assert.equal((await o.gate('Bash', { command: 'echo x' }, abort.signal)).allow, false)
    yield { type: 'result', text: 'done', isError: false }
  } } })
  assert.equal((await h.waitForRun(h.startRun(input).id)).status, 'succeeded')
  assert.ok(decisions.every(x => x.allow))
  assert.equal(h.approvals.size, 0)
  assert.ok(!h.events.some(e => e.type === 'approval'))
})


test('legacy duplicated startup instructions rotate once without deleting searchable history or changing the chat key', async () => {
  const seen = []
  const h = await harness({
    provider: { async *run(o) { seen.push(o); yield { type: 'session', sessionId: 'lean-session' }; yield { type: 'result', text: 'done', isError: false } } },
    mocks: { './memory': { buildContext: () => 'small startup + recent recap' } }
  })
  h.conversations.set('chat', { provider: 'claude', sessionId: 'old-session', cwd: process.cwd(), context: '<conciseness is the brand>retired instructions' })
  await h.waitForRun(h.startRun(input).id)
  assert.equal(seen[0].resume, null)
  assert.match(seen[0].context, /small startup/)
  assert.doesNotMatch(seen[0].context, /retired instructions/)
  await h.waitForRun(h.startRun(input).id)
  assert.equal(seen[1].resume, 'lean-session')
  assert.equal(h.runs.size, 2, 'past runs are retained')
  assert.ok(h.events.some(e => /Retired duplicated/.test(e.data.recovery ?? '')))
})

test('meeting retrieval exposes only BrowserOS connector without native execution privileges', async () => {
  let checked=false
  const h=await harness({
    provider:{async *run(o){
      checked=true
      assert.equal(o.harnessOnly,true,'Codex must disable native shell/file execution')
      assert.ok(o.mcpServers.browseros)
      assert.equal(o.mcpServers.research,undefined)
      assert.equal((await o.gate('mcp__browseros__run',{},o.signal)).allow,true)
      assert.equal((await o.gate('Bash',{command:'echo no'},o.signal)).allow,false)
      assert.equal((await o.gate('mcp__harness__harness_call',{op:'gateways_send'},o.signal)).allow,false)
      yield {type:'result',text:'saved',isError:false}
    }},
    mocks:{
      './config':{cfg:()=>({defaultProvider:'codex',providers:{claude:{},codex:{}},maxConcurrentRuns:1,maxRunMinutes:5}),defaultCwd:()=>process.cwd(),DIRECT_OPS:new Set(),
        files:{mcp:{value:{mcpServers:{browseros:{url:'https://example.com/browser',share:false},research:{url:'https://example.com/research',share:false}}}}}},
      './memory':{buildContext:()=>{throw Error('must not load personal context')}}
    }
  })
  const run=await h.waitForRun(h.startRun({prompt:'retrieve',provider:'codex',trigger:'agent',kind:'meeting'}).id)
  assert.equal(checked,true)
  assert.equal(run.status,'succeeded',run.error)
})

test('casual conversation skips preparation at low effort; task requests keep preparation', async () => {
  let preparations = 0
  const seen = []
  const h = await harness({ provider: { async *run(o) { seen.push(o); yield ok('answer') } }, mocks: {
    './task-preparation': { prepareTask: async () => { preparations++; return '' } }
  } })
  for (const prompt of ['thanks!', 'lol yeah', 'good morning']) assert.equal(h.isCasualMessage(prompt), true, prompt)
  for (const prompt of ['continue with the next item', 'send the email', 'where is it?', 'at 3', 'https://example.com', 'a\nb', 'deploy the app', 'run the tests', 'turn off the lights', 'ok deploy it']) assert.equal(h.isCasualMessage(prompt), false, prompt)
  await h.waitForRun(h.startRun({ ...input, prompt: 'thanks!' }).id)
  assert.equal(preparations, 0)
  assert.equal(seen[0].effort, 'low')
  await h.waitForRun(h.startRun({ ...input, prompt: 'thanks!', effort: 'high' }).id)
  assert.equal(seen[1].effort, 'high', 'explicit effort still wins')
  for (const prompt of [input.prompt, 'deploy the app', 'run the tests', 'turn off the lights']) {
    await h.waitForRun(h.startRun({ ...input, prompt }).id)
  }
  assert.equal(preparations, 4)
})

test('a threshold-crossing turn prepays its handover without delaying its reply', async () => {
  const started = deferred(), release = deferred(), discarded = []
  const contexts = []
  let handovers = 0
  const h = await harness({ config: { memory: { rotateContextTokens: 1000 } },
    mocks: { './memory': { buildContext: o => { contexts.push(o); return 'ctx' } } },
    provider: { discard: session => discarded.push(session), async *run(o) {
      if (/writing its handover/.test(o.prompt)) {
        handovers++
        assert.equal(o.keepWarm, false)
        started.resolve()
        await release.promise
        yield ok('background handover')
        return
      }
      yield { type: 'session', sessionId: o.resume ?? `session-${contexts.length}` }
      yield { type: 'usage', usage: { inputTokens: 1200, outputTokens: 1, contextTokens: 1200 } }
      yield ok('answer')
    } }
  })
  const first = h.startRun(input)
  await started.promise
  assert.equal((await h.waitForRun(first.id)).result, 'answer', 'reply does not wait for handover completion')
  release.resolve()
  await h.waitForRun(h.startRun(input).id)
  assert.equal(handovers, 1)
  assert.equal(contexts.at(-1).handover, 'background handover')
  assert.deepEqual(discarded, ['session-1'])
})

test('STOP interrupts an unfinished prepaid handover and releases the run slot', async () => {
  const started = deferred(), release = deferred()
  let handoverSignal, executions = 0
  const h = await harness({ config: { memory: { rotateContextTokens: 1000 } }, provider: { async *run(o) {
    if (/writing its handover/.test(o.prompt)) {
      handoverSignal = o.signal
      started.resolve()
      await release.promise
      yield ok('handover')
      return
    }
    executions++
    yield { type: 'session', sessionId: o.resume ?? `session-${executions}` }
    yield { type: 'usage', usage: { contextTokens: executions === 1 ? 1200 : 100 } }
    yield ok('done')
  } } })
  try {
    await h.waitForRun(h.startRun(input).id)
    await started.promise
    const next = h.startRun(input)
    await tick(); await tick()
    assert.equal(h.cancelRun(next.id), true)
    const cancelled = await Promise.race([h.waitForRun(next.id), sleepMs(150).then(() => null)])
    assert.equal(cancelled?.status, 'cancelled', 'STOP must finish before the handover does')
    assert.equal(handoverSignal.aborted, true)
    const other = h.startRun({ ...input, conversationKey: 'other' })
    const done = await Promise.race([h.waitForRun(other.id), sleepMs(150).then(() => null)])
    assert.equal(done?.status, 'succeeded', 'cancelled wait must release the concurrency slot')
    assert.equal(executions, 2, 'the cancelled task never reached the provider')
  } finally { release.resolve() }
})

test('literal scheduled messages never launch a provider and keep their complete output', async () => {
  const text='leave for the dentist '+ 'detail '.repeat(800)
  const h=await harness({provider:{async *run(){throw new Error('A literal reminder must not launch a model')}},mocks:{
    './config':{cfg:()=>({defaultProvider:'claude',providers:{claude:{}},maxConcurrentRuns:1}),defaultCwd:()=>process.cwd(),DIRECT_OPS:new Set(['scheduled_message']),files:{mcp:{value:{mcpServers:{}}}}},
    './ops':{invoke:async(name)=>{assert.equal(name,'scheduled_message');return text}}
  }})
  const run=h.startRun({prompt:'reminder',trigger:'schedule',direct:{op:'scheduled_message',args:{id:'dentist'}}})
  const done=await h.waitForRun(run.id)
  assert.equal(done.status,'succeeded');assert.equal(done.result,text)
})

test('STOP retires the parked provider process without deleting the saved conversation', async () => {
  const closed=[]
  const h=await harness({codex:{discard:id=>closed.push(id),async *run(){yield {type:'result',text:'ok',isError:false}}}})
  h.conversations.set('chat',{provider:'codex',sessionId:'saved',context:'ctx'})
  h.bus.emit('conversation:stop','codex','saved')
  assert.deepEqual(closed,['saved'])
  assert.equal(h.conversations.get('chat').sessionId,'saved')
})

test('GUI closeout runs in the task session before delivery even when a connector blocks the task', async () => {
  const started = deferred(), release = deferred()
  const seen = []
  const h = await harness({ config: { defaultProvider: 'codex' }, mcp: { browseros: { url: 'https://example.test/mcp', share: false } }, provider: { async *run(o) {
    seen.push(o)
    if (seen.length === 1) {
      yield { type: 'session', sessionId: 'gui-task' }
      yield { type: 'tool_call', id: 'browser', name: 'mcp__browseros__tabs', input: { action: 'open' } }
      yield { type: 'tool_result', id: 'browser', output: 'Opened task tab', isError: false }
      yield { type: 'tool_call', id: 'github', name: 'mcp__github__lookup', input: {} }
      yield { type: 'tool_result', id: 'github', output: 'Rate limited', isError: true }
      yield { type: 'result', text: 'Blocked by GitHub rate limit.', isError: false }
    } else {
      started.resolve()
      await release.promise
      yield { type: 'result', text: 'CLOSEOUT_OK', isError: false }
    }
  } } })
  const run = h.startRun(input)
  const done = h.waitForRun(run.id)
  assert.equal(await Promise.race([started.promise.then(() => 'closeout'), done.then(() => 'delivered')]), 'closeout')
  try {
    assert.equal(h.runs.get(run.id).status, 'running')
    assert.match(seen[0].prompt, /browser-closeout: List existing tabs/)
    assert.equal(seen[1].runId, run.id)
    assert.equal(seen[1].resume, 'gui-task')
    assert.match(seen[1].prompt, /skills_get.*browser-closeout/)
    assert.doesNotMatch(seen[1].prompt, /desktop-closeout/)
    assert.match(seen[1].prompt, /positively attributed/)
  } finally { release.resolve() }
  assert.equal((await done).result, 'Blocked by GitHub rate limit.')
  assert.equal(seen.length, 2)
})

test('GUI closeout uses the desktop skill after a provider failure and preserves the error if cleanup fails', async () => {
  const seen = []
  const h = await harness({ provider: { async *run(o) {
    seen.push(o)
    if (seen.length === 1) {
      yield { type: 'session', sessionId: 'desktop-task' }
      yield { type: 'tool_call', id: 'desktop', name: 'mcp__cua-driver__run', input: {} }
      yield { type: 'result', text: 'Partial progress', isError: true, error: 'Work failed' }
    } else {
      yield { type: 'tool_call', id: 'list', name: 'mcp__cua_driver__list_apps', input: {} }
      yield { type: 'result', text: 'CLOSEOUT_OK', isError: true, error: 'Desktop unavailable' }
    }
  } } })
  const done = await h.waitForRun(h.startRun(input).id)
  assert.equal(seen.length, 2, 'no retry of either turn')
  assert.equal(seen[1].resume, 'desktop-task')
  assert.match(seen[1].prompt, /skills_get.*desktop-closeout/)
  assert.doesNotMatch(seen[1].prompt, /browser-closeout/)
  assert.equal((await seen[1].gate('mcp__harness__harness_call', { op: 'skills_get' }, seen[1].signal)).allow, true)
  assert.equal((await seen[1].gate('mcp__harness__harness_call', { op: 'gateways_send' }, seen[1].signal)).allow, false)
  assert.equal(done.status, 'failed')
  assert.equal(done.result, 'Partial progress')
  assert.equal(done.error, 'Work failed\nGUI closeout could not be verified.')
})

test('GUI closeout skips unrelated tools and does not start a fresh session after a provider crash', async () => {
  let calls = 0
  const h = await harness({ provider: { async *run(o) {
    calls++
    yield { type: 'session', sessionId: 'task' }
    const crashed = o.prompt.startsWith('crash')
    yield { type: 'tool_call', id: 'tool', name: crashed ? 'mcp__browseros__run' : 'mcp__github__lookup', input: {} }
    if (crashed) throw new Error('Provider disconnected')
    yield { type: 'result', text: 'Done', isError: false }
  } } })
  assert.equal((await h.waitForRun(h.startRun(input).id)).result, 'Done')
  const crashed = await h.waitForRun(h.startRun({ ...input, prompt: 'crash' }).id)
  assert.equal(crashed.status, 'failed')
  assert.equal(crashed.error, 'Provider disconnected\nGUI closeout could not be verified.')
  assert.equal(calls, 2)
})

async function interruptGuiCloseout(interrupt) {
  const closing = deferred()
  const h = await harness({ provider: { async *run(o) {
    if (o.prompt.startsWith('Jarvis closeout phase')) {
      const stopped = new Promise(resolve => o.signal.addEventListener('abort', resolve, { once: true }))
      closing.resolve()
      await stopped
      return
    }
    yield { type: 'session', sessionId: 'task' }
    yield { type: 'tool_call', id: 'tool', name: 'mcp__browseros__tabs', input: {} }
    yield { type: 'result', text: 'Original reply', isError: false }
  } } })
  const run = h.startRun(input)
  const done = h.waitForRun(run.id)
  assert.equal(await Promise.race([closing.promise.then(() => 'closeout'), done.then(() => 'delivered')]), 'closeout')
  interrupt(h, run)
  return done
}

test('STOP cancels a GUI closeout turn without replacing the task reply', async () => {
  const stopped = await interruptGuiCloseout((h, run) => h.cancelRun(run.id))
  assert.equal(stopped.status, 'cancelled')
  assert.equal(stopped.result, 'Original reply')
})

test('a run deadline during GUI closeout preserves a completed task outcome', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const done = await interruptGuiCloseout(() => t.mock.timers.tick(5 * 60_000 + 1))
  assert.equal(done.status, 'succeeded')
  assert.match(done.result, /^Original reply\s+GUI closeout could not be verified\.$/)
})

test('task closeout runs before the reported result on success, failure and cancellation', async () => {
  for (const status of ['succeeded', 'failed', 'cancelled']) {
    const started = deferred()
    const cleaned = new Set()
    const h = await harness({
      mocks: { './browser-closeout': { hasDisposableTaskTab: () => false, async closeTaskBrowser(id) { cleaned.add(id) } } },
      provider: { async *run(o) {
        started.resolve()
        if (status === 'cancelled') {
          if (!o.signal.aborted) await new Promise(resolve => o.signal.addEventListener('abort', resolve, { once: true }))
          return
        }
        yield { type: 'result', text: 'done', isError: status === 'failed' }
      } }
    })
    const run = h.startRun(input)
    await started.promise
    if (status === 'cancelled') h.cancelRun(run.id)
    assert.equal((await h.waitForRun(run.id)).status, status)
    assert.ok(cleaned.has(run.id), 'cleanup precedes completion')
  }
})

test('successful chat defers a tracked disposable tab until conversation idle', async () => {
  const queued = new Map()
  const armed = deferred()
  const closed = []
  const h = await harness({
    provider: { async *run() { yield { type: 'result', text: 'done', isError: false } } },
    mocks: {
      './browser-closeout': { hasDisposableTaskTab: () => true, async closeTaskBrowser(id) { closed.push(id) } },
      './discussion-closeout': { discussionCloseout: () => ({
        pause() {},
        add(key, job) { queued.set(key, job) },
        idle(key) { armed.resolve(key) }
      }) }
    }
  })
  const run = h.startRun({ ...input, trigger: 'imessage', conversationKey: 'cleanup-chat' })
  assert.equal((await h.waitForRun(run.id)).status, 'succeeded')
  assert.equal(await armed.promise, 'cleanup-chat')
  assert.deepEqual(closed, [])
  await queued.get('cleanup-chat')(() => true)
  assert.deepEqual(closed, [run.id])
})

test('attachment and mid-turn browser results keep provenance in the run transcript', async () => {
  const h = await harness({ provider: { async *run() {
    yield { type: 'tool_call', id: 'page', name: 'mcp__browseros__get_page_content', input: {} }
    yield { type: 'tool_result', id: 'page', text: 'external page' }
    yield { type: 'result', text: 'done', isError: false }
  } } })
  const run = h.startRun({ ...input, untrustedSource: 'message attachment' })
  assert.equal((await h.waitForRun(run.id)).status, 'succeeded')
  assert.ok(h.events.some(e => e.type === 'user' && e.data.provenance === 'message attachment'))
  assert.ok(h.events.some(e => e.type === 'tool_result' && e.data.provenance === 'connector output'))
})

test('interactive delivery publishes only the explicitly staged reply', async () => {
  let h
  h = await harness({ config: { explicitReplies: true }, provider: { async *run(o) {
    assert.match(o.prompt, /send_to_user/)
    yield { type: 'delta', text: 'private draft' }
    yield { type: 'thinking', text: 'private reasoning' }
    yield { type: 'text', text: 'private draft' }
    yield { type: 'tool_call', id: 'delivery', name: 'mcp__harness__harness_call', input: { op: 'send_to_user', args: { text: 'Final answer' } } }
    h.stageUserReply(o.runId, 'Final answer')
    yield { type: 'tool_result', id: 'delivery', output: 'staged' }
    yield { type: 'result', text: 'private closing text', isError: false }
  } } })
  const { run, steered } = await h.sendMessage({
    ...input, trigger: 'imessage', ownedReplyTarget: 'test-chat', ownedInboundIds: ['first', 'batched']
  })
  assert.equal(steered, false)
  assert.deepEqual(h.owners.get(run.id), { target: 'test-chat', inboundIds: ['first', 'batched'] })
  assert.equal((await h.waitForRun(run.id)).result, 'Final answer')
  assert.deepEqual(h.events.filter(e => e.id === run.id && e.type === 'text').map(e => e.data.text), ['Final answer'])
  assert.equal(h.events.some(e => e.id === run.id && (e.type === 'thinking' || e.data.id === 'delivery')), false)
  assert.throws(() => h.stageUserReply(run.id, 'late'), /active interactive/)
})

test('interactive delivery can finish quietly and discards a staged failed reply', async () => {
  let h
  h = await harness({ config: { explicitReplies: true }, provider: { async *run(o) {
    if (o.prompt.includes('test failed send')) {
      h.stageUserReply(o.runId, 'Do not send')
      yield { type: 'result', text: 'private', isError: true, error: 'Fixture failed' }
    } else yield { type: 'result', text: 'private', isError: false }
  } } })
  const quiet = await h.waitForRun(h.startRun(input).id)
  assert.equal(quiet.result, 'NO_DIGEST')
  const failed = await h.waitForRun(h.startRun({ ...input, prompt: 'test failed send' }).id)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.result, null)
  assert.equal(h.events.some(e => e.type === 'text'), false)
})

test('unverified GUI closeout is included in an explicit reply, and quiet runs stay quiet', async () => {
  for (const staged of [true, false]) {
    let h
    h = await harness({ config: { explicitReplies: true }, provider: { async *run(o) {
      if (o.prompt.startsWith('Jarvis closeout phase')) {
        yield { type: 'result', text: 'CLOSEOUT_PENDING', isError: false }
        return
      }
      yield { type: 'session', sessionId: 'desktop-task' }
      yield { type: 'tool_call', id: 'desktop', name: 'mcp__cua-driver__run', input: {} }
      yield { type: 'tool_result', id: 'desktop', output: 'Tool completed', isError: false }
      if (staged) h.stageUserReply(o.runId, 'Done')
      yield { type: 'result', text: 'private closing text', isError: false }
    } } })
    const done = await h.waitForRun(h.startRun(input).id)
    const warning = 'GUI closeout could not be verified.'
    const message = `Done\n\n${warning}`
    assert.equal(done.result, staged ? message : 'NO_DIGEST')
    assert.deepEqual(h.events.filter(e => e.type === 'text').map(e => e.data.text), staged ? [message] : [])
    assert.ok(h.events.some(e => e.type === 'system' && e.data.warning === warning))
  }
})

test('Luna answers in one slot, delegates to Sol, and starts a new day with a transcript recap', async () => {
  const calls = [], recaps = [], replies = []
  let h
  h = await harness({
    config: { dailyLuna: true, timezone: 'America/New_York', dailyLunaRecap: { enabled: true, maxTurns: 4, maxChars: 2400 } },
    mocks: { './memory': { buildContext: o => { recaps.push({ key: o.conversationKey, recap: o.recap ?? null }); return 'durable memory' } },
      './task-preparation': { prepareTask: async () => assert.fail('unexpected preparation') } },
    codex: { async *run(o) {
      calls.push(o)
      yield { type: 'session', sessionId: 'session-' + calls.length }
      if (calls.length === 1) {
        const job = { parentRunId: o.runId, prompt: 'verify the change', trigger: 'agent', requestKey: 'verify', firstReply: 'Checking the change.' }
        const child = h.startRun(job)
        assert.equal(h.startRun(job).id, child.id)
        assert.equal((await h.waitForRun(child.id)).status, 'succeeded')
      }
      yield { type: 'result', text: 'done', isError: false }
    } }
  })
  async function turn() {
    const { run } = await h.sendMessage({ ...input, onHandoff: async text => replies.push(text) })
    assert.equal((await h.waitForRun(run.id)).status, 'succeeded')
  }
  await turn()
  assert.deepEqual(replies, ['Checking the change.'])
  assert.deepEqual(calls.map(o => o.model), ['gpt-6-luna', 'gpt-6.2-sol'])
  assert.match(calls[0].context, /runs_start/)
  assert.doesNotMatch(calls[1].context, /conversational lead/)
  await turn()
  assert.equal(calls[2].resume, 'session-1')
  const conv = h.conversations.get('chat')
  conv.context = conv.context.replace(/Jarvis Luna day .+$/, 'Jarvis Luna day 2000-01-01')
  await turn()
  assert.equal(calls.length, 4, 'the midnight recap makes no extra model call')
  assert.equal(calls[3].resume, null)
  assert.deepEqual(recaps.at(-1), { key: 'chat', recap: { enabled: true, maxTurns: 4, maxChars: 2400 } })
  assert.match(calls[3].context, /durable memory/)
  assert.equal(h.runs.size, 4)
})

test('daily routing leaves manual model choices and scheduled runs alone', async () => {
  const h = await harness({ config: { dailyLuna: true } })
  for (const options of [{ provider: 'claude' }, { provider: 'codex', model: 'sol' }, { trigger: 'schedule' }]) {
    const { run } = await h.sendMessage({ ...input, ...options })
    assert.equal(run.provider, options.provider ?? 'claude')
    assert.equal(run.model, options.model ?? null)
    await h.waitForRun(run.id)
  }
})

test('STOP cancels nested workers without cancelling an unrelated chat', { timeout: 5000 }, async () => {
  const ready = deferred(), ids = []
  const h = await harness({ provider: { async *run(o) {
    if (o.prompt === 'other') { yield ok('untouched'); return }
    ids.push(o.runId)
    if (ids.length < 3) h.startRun({ prompt: 'child', trigger: 'agent', parentRunId: o.runId })
    else ready.resolve()
    await new Promise(resolve => o.signal.addEventListener('abort', resolve, { once: true }))
  } } })
  const root = h.startRun(input)
  const other = h.startRun({ ...input, conversationKey: 'other', prompt: 'other' })
  await ready.promise
  h.cancelRun(root.id)
  const results = await Promise.all(ids.map(id => h.waitForRun(id)))
  assert.deepEqual(results.map(r => r.status), ['cancelled', 'cancelled', 'cancelled'])
  assert.equal((await h.waitForRun(other.id)).result, 'untouched')
})

test('reply preferences are scoped to one foreground chat and leave user text intact', async () => {
  const seen = []
  const h = await harness({ preferences: new Map([['replyStyle:chat', 'teach']]),
    provider: { async *run(o) { seen.push(o.prompt); yield ok('done') } } })
  for (const arg of [input, { ...input, conversationKey: 'second' }, { ...input, trigger: 'schedule' }]) {
    const run = h.startRun(arg)
    await h.waitForRun(run.id)
    assert.equal(h.runs.get(run.id).prompt, input.prompt)
  }
  assert.match(seen[0], /unfamiliar syntax/)
  assert.deepEqual(seen.slice(1), [input.prompt, input.prompt])
})
