import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

const models = await loadModule('src/main/models.ts', {
  '@anthropic-ai/claude-agent-sdk': { query() {} },
  './auth': { claudeBinary: () => null, codexBinary: () => null },
  './env': { agentEnv: () => ({}) },
  './providers/codex-rpc': { CodexRpc: class {} },
  './db': { kvGet: () => null, kvSet() {} }
})
const failures = await loadModule('src/main/providers/failures.ts')
const terminal = await loadModule('src/main/terminal.ts', {
  './config': { defaultCwd: () => process.cwd() },
  './env': { agentEnv: () => ({}) },
  './paths': { expandHome: (x) => x }
})
const recovery = await loadModule('src/main/recovery.ts', {
  './config': { files: { schedules: { value: { schedules: [] }, write() {} } } },
  './db': { audit() {}, INTERRUPTED_ERROR: 'x', kvGet() {}, kvSet() {}, takeInterruptedRuns: () => [], listEvents: () => [] },
  './gateways/commands': { deliverRunReply: async () => {}, suppressRunReply() {} },
  './gateways': { gatewayReplies() {}, deliver: async () => {} },
  './faults': { recordFault: () => null },
  './runs': { startRun() {}, waitForRun() {} }
})

test('provider failures are classified for recovery', () => {
  const { classifyFailure } = failures
  assert.equal(classifyFailure('Claude AI usage limit reached|1759500000'), 'unavailable')
  assert.equal(classifyFailure("You've hit your usage limit. Upgrade or try again at 3:00 PM"), 'unavailable')
  assert.equal(classifyFailure('OAuth token has expired. Please run /login'), 'unavailable')
  assert.equal(classifyFailure('API Error: 529 overloaded_error'), 'transient')
  assert.equal(classifyFailure('Codex app-server exited (1) before the turn completed'), 'transient')
  assert.equal(classifyFailure('Tests failed: expected 3, got 4'), null)
})

test('usage-limit reset times are parsed, with a safe default', () => {
  const { limitResetAt } = failures
  const now = Date.UTC(2026, 8, 26, 12, 0, 0)
  assert.equal(limitResetAt(`limit reached|${now / 1000 + 7200}`, now), now + 7_200_000)
  assert.equal(limitResetAt('usage limit reached', now), now + 30 * 60_000)
  assert.ok(limitResetAt('limit reached, resets 3pm', now) > now)
})

test('restart recovery rebuilds where a reply goes', () => {
  const { replyTarget } = recovery
  assert.deepEqual(replyTarget({ trigger: 'slack', conversationKey: 'slack:D123' }), { gateway: 'slack', target: 'D123' })
  assert.deepEqual(replyTarget({ trigger: 'slack', conversationKey: 'slack:C1:1759500000.123' }), { gateway: 'slack', target: 'C1:1759500000.123' })
  assert.deepEqual(replyTarget({ trigger: 'slack', conversationKey: 'slack:D9:U0MEMBER' }), { gateway: 'slack', target: 'D9' })
  assert.deepEqual(replyTarget({ trigger: 'imessage', conversationKey: 'imessage:iMessage;-;+15551234567' }), { gateway: 'imessage', target: 'iMessage;-;+15551234567' })
  assert.deepEqual(replyTarget({ trigger: 'imessage', conversationKey: 'imessage:iMessage;-;+15551234567:+15551234567' }), { gateway: 'imessage', target: 'iMessage;-;+15551234567' })
  assert.equal(replyTarget({ trigger: 'ui', conversationKey: 'chat' }), null)
})

test('restart recovery re-arms an interrupted one-off and resumes chats on their model', async () => {
  const now = Date.now()
  const runs = [
    { id: 'r1', trigger: 'schedule', triggerRef: 'reminder', error: 'x', createdAt: now - 60_000 },
    { id: 'r2', trigger: 'schedule', triggerRef: 'imported', error: 'x', createdAt: now - 60_000 },
    { id: 'r3', trigger: 'ui', conversationKey: 'ui:a', provider: 'codex', model: 'gpt-sol', prompt: 'p', title: 't', cwd: '/', error: 'x', createdAt: now - 60_000 }
  ]
  const schedules = { value: { schedules: [
    { id: 'reminder', runAt: new Date(now - 60_000).toISOString(), enabled: false },
    { id: 'imported', runAt: new Date(now - 60_000).toISOString(), enabled: false, pendingEnable: true }
  ] }, write(v) { this.value = v } }
  const chat = { ...runs[2], trigger: 'imessage', conversationKey: 'imessage:iMessage;-;+15551234567' }
  runs.push({ ...chat, id: 'old', createdAt: now - 61 * 60_000 }, { ...chat, id: 'again', triggerRef: 'recovered:r3' },
    { ...chat, id: 'background', trigger: 'agent', createdAt: now - 61 * 60_000 })
  const started = [], cleared = [], delivered = []
  const r = await loadModule('src/main/recovery.ts', {
    './config': { files: { schedules } },
    './db': { audit() {}, INTERRUPTED_ERROR: 'x', kvGet() {}, kvSet: (k) => cleared.push(k), takeInterruptedRuns: () => runs, ownedReplyDestination: () => undefined, listEvents: () => [
      { type: 'tool_call', data: { id: 'one', name: 'Read' } },
      { type: 'tool_result', data: { id: 'one', provenance: 'connector output' } },
      { type: 'tool_call', data: { id: 'two', name: 'mcp__harness__harness_call', input: { op: 'files_save', token: 'never-copy-this' } } }
    ] },
    './gateways/commands': { deliverRunReply: async () => {}, suppressRunReply() {} },
  './gateways': { gatewayReplies() {}, deliver: async (...args) => { delivered.push(args) } },
    './faults': { recordFault: () => null },
    './runs': { startRun: (input) => { started.push(input); return { id: 'n' } }, waitForRun: async () => ({ status: 'cancelled' }) }
  })
  r.recoverInterruptedRuns([])
  assert.deepEqual(schedules.value.schedules.map((s) => s.enabled), [true, false])
  assert.deepEqual(cleared, ['schedule:last:reminder', 'schedule:last:imported'])
  assert.equal(started.length, 1)
  assert.equal(started[0].model, 'gpt-sol')
  assert.equal(started[0].untrustedSource, 'connector output')
  assert.match(started[0].prompt, /outcome unknown: mcp__harness__harness_call \(files_save\)/)
  assert.doesNotMatch(started[0].prompt, /Read|never-copy-this/)
  assert.equal(delivered.length, 2)
  assert.match(delivered[0][2], /too old/)
  assert.match(delivered[1][2], /restarted twice/)
})

test('terminal output is cleaned for reading', () => {
  const { cleanOutput } = terminal
  assert.equal(cleanOutput('\x1b[1m\x1b[31mred\x1b[0m\r\nnext'), 'red\nnext')
  assert.equal(cleanOutput('progress 10%\rprogress 100%\r\n'), 'progress 100%\n')
  assert.equal(cleanOutput('e\x08echo hi'), 'echo hi')
  assert.equal(cleanOutput('\x1b]7;file://host/dir\x07prompt %'), 'prompt %')
})

test('model lists come from the CLIs, with a fallback when a CLI cannot answer', async () => {
  let claudeCalls = 0, failCodex = false
  const m = await loadModule('src/main/models.ts', {
    '@anthropic-ai/claude-agent-sdk': { query: ({ options }) => {
      claudeCalls++
      assert.equal(options.settingSources.length, 0)
      return { supportedModels: async () => [
        { value: 'default', displayName: 'Default', description: '' },
        { value: 'opus', displayName: 'Opus', description: 'Most capable', supportedEffortLevels: ['low', 'max'] },
        { value: 'haiku', displayName: 'Haiku', description: 'Fast' }
      ] }
    } },
    './providers/codex-rpc': { CodexRpc: class {
      async request(method) {
        if (failCodex) throw new Error('not logged in')
        return method === 'model/list' ? { data: [
          { model: 'gpt-a', displayName: 'A', isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }] },
          { model: 'hidden', hidden: true }
        ], nextCursor: null } : {}
      }
      notify() {}
      close() {}
    } },
    './auth': { claudeBinary: () => '/bin/claude', codexBinary: () => '/bin/codex' },
    './env': { agentEnv: () => ({}) },
    './db': { kvGet: () => null, kvSet() {} }
  })
  const claude = await m.listModels('claude')
  assert.equal(claude.live, true)
  assert.deepEqual(claude.models.map((x) => [x.id, x.efforts]), [['opus', ['low', 'max']], ['haiku', []]])
  await m.listModels('claude')
  assert.equal(claudeCalls, 1, 'cached')
  const codex = await m.listModels('codex')
  assert.deepEqual(codex.models, [{ id: 'gpt-a', label: 'A', description: '', efforts: ['low', 'ultra'], defaultEffort: 'low', recommended: true, tracksLatest: true }])
  failCodex = true
  const down = await m.listModels('codex', true)
  assert.equal(down.live, false)
  assert.match(down.detail, /not logged in/)
  assert.equal(down.models[0].id, 'gpt-a', 'a CLI that cannot answer falls back to the last list it reported')
})

test('durations never read "60s" or go negative', async () => {
  const { duration } = await loadModule('src/renderer/src/lib/format.ts')
  assert.equal(duration(1000, 900), '0ms')
  assert.equal(duration(0 + 1, 1 + 59_600), '1m 0s')
  assert.equal(duration(1, 1 + 119_600), '2m 0s')
  assert.equal(duration(1, 1 + 3_599_600), '1h 0m')
  assert.equal(duration(1, 1 + 9_960), '10s')
})

test('withRetry never resends a delivery that may already have gone out', async () => {
  const { withRetry, DeliveryUncertain } = await loadModule('src/main/gateways/types.ts')
  let calls = 0
  await assert.rejects(withRetry(async () => { calls++; throw new DeliveryUncertain('timeout') }, [1, 1]))
  assert.equal(calls, 1)
  calls = 0
  assert.equal(await withRetry(async () => { if (++calls < 2) throw new Error('ECONNREFUSED'); return 'ok' }, [1, 1]), 'ok')
  assert.equal(calls, 2)
})

test('withRetry honors permanent errors and retryAfterMs overrides without sleeping after the last attempt', async (t) => {
  const { withRetry } = await loadModule('src/main/gateways/types.ts')
  const waits = []
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    waits.push(delay)
    return setImmediate(fn, ...args)
  })
  let calls = 0
  await assert.rejects(withRetry(async () => {
    calls++
    throw Object.assign(new Error('channel_not_found'), { permanent: true })
  }, [2000, 10_000]))
  assert.equal(calls, 1)
  assert.deepEqual(waits, [])

  calls = 0
  await assert.rejects(withRetry(async () => {
    calls++
    throw Object.assign(new Error('rate limited'), { retryAfterMs: 1000 })
  }, [2000, 10_000]))
  assert.equal(calls, 3)
  assert.deepEqual(waits, [1000, 1000])
})

test('skills load on demand: startup omits the catalog and search ranks by keyword', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'skills-'))
  const add = (name, description) => { mkdirSync(join(dir, name)); writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nbody`) }
  add('granola-api', 'Use when reading or searching Granola meeting notes.')
  add('imessage', 'Send and receive iMessages via BlueBubbles.')
  add('meeting-action-items', 'Turn meeting notes into decisions and owners.')
  const skills = await loadModule('src/main/skills.ts', { './config': { cfg: () => ({ skillsDir: dir }) }, './paths': { expandHome: (x) => x } })
  const idx = skills.skillsIndex()
  assert.doesNotMatch(idx, /Categories:/)
  assert.doesNotMatch(idx, /granola-api|imessage|meeting-action-items|BlueBubbles/)
  assert.deepEqual(skills.searchSkills('granola meeting notes').map((s) => s.name), ['granola-api', 'meeting-action-items'])
  assert.deepEqual(skills.searchSkills('zzz'), [])
})

test('system prompt is Jarvis context plus runtime basics, with nothing that changes by the day', async () => {
  const { systemPrompt } = await loadModule('src/main/providers/types.ts')
  const p = systemPrompt('IDENTITY', '/tmp/x', 'America/New_York')
  assert.ok(p.startsWith('IDENTITY\n\n## Operating basics'))
  assert.match(p.split('\n').at(-1), /Working directory: \/tmp\/x\. macOS\. Time zone: America\/New_York;/)
  assert.match(p, /If blocked, try supported paths, never bypass/)
  assert.match(p, /Act without re-asking for ordinary steps/)
  assert.match(p, /Websites: use BrowserOS, not shell/)
  assert.match(p, /load the browser-closeout or desktop-closeout skill before opening anything, and run it before the final reply/)
  assert.doesNotMatch(p, /Before opening an app, note whether/)
  assert.match(p, /never ask for or retain secrets/)
  assert.match(p, /Calls: local meetings_search\/read\/text/)
  assert.match(p, /MCP only in scheduled runs/)
  assert.doesNotMatch(p, /\d{4}-\d{2}-\d{2}/)
})

test('coding requests get execute-first guidance without changing unrelated prompts', async () => {
  const { codingTaskPrompt } = await loadModule('src/main/providers/types.ts')
  assert.match(codingTaskPrompt('fix the harness coding bug'), /Carry out the requested work in this turn/)
  assert.match(codingTaskPrompt('fix the harness coding bug'), /Respect local-only requests, failed checks, and approval gates/)
  assert.equal(codingTaskPrompt('Prepare context for fixing the harness coding bug', true), 'Prepare context for fixing the harness coding bug', 'read-only preparation must not receive execution instructions')
  assert.match(codingTaskPrompt('audit this repository'), /For an audit or request for recommendations, do not edit unless asked/)
  assert.equal(codingTaskPrompt('summarize tomorrow’s meeting'), 'summarize tomorrow’s meeting')
})

test('tool discovery reveals categories, then operations, then one schema', async () => {
  const { z } = await import('zod')
  const catalog = await loadModule('src/main/harness-tools.ts', {
    './paths': { paths: { home: '/profile' } },
    './memory': { writeAtomic() {} },
    './runs': { runKind: () => 'task' },
    './ops': { invoke() {}, ops: {
      meetings_search: { description: 'Find notes', agent: true, input: z.object({ query: z.string() }) },
      config_update: { description: 'Change config', agent: true, input: z.object({ patch: z.object({}) }) },
      hidden: { description: 'Internal', agent: false, input: z.object({}) }
    } }
  })
  assert.equal(catalog.describeOps(), 'meetings: Search and read meeting notes and transcripts\nsystem: Configuration, diagnostics, services and updates')
  assert.equal(catalog.describeOps(undefined, 'meetings'), 'meetings_search: Find notes')
  assert.equal(JSON.parse(catalog.describeOps('meetings_search')).args.properties.query.type, 'string')
  assert.throws(() => catalog.describeOps(undefined, 'missing'), /Unknown category/)
  assert.throws(() => catalog.describeOps('hidden'), /Unknown op/)
})

test('planModelChange validates efforts and clears stranded ones', () => {
  const list = [
    { id: 'opus', label: 'Opus', efforts: ['low', 'high'] },
    { id: 'haiku', label: 'Haiku', efforts: [] }
  ]
  const set = models.planModelChange('claude', {}, { model: 'opus', effort: 'high' }, list, true)
  assert.deepEqual([set.model, set.effort, set.effortKey], ['opus', 'high', 'effort'])
  assert.throws(() => models.planModelChange('claude', {}, { model: 'haiku', effort: 'high' }, list, true), /does not support/)
  const stranded = models.planModelChange('claude', { model: 'opus', effort: 'high' }, { model: 'haiku' }, list, true)
  assert.equal(stranded.effort, undefined)
  assert.match(stranded.notes[0], /Cleared effort/)
  const reset = models.planModelChange('codex', { model: 'x', reasoningEffort: 'low' }, { model: null, effort: null }, list, true)
  assert.deepEqual([reset.model, reset.effort, reset.effortKey], [undefined, undefined, 'reasoningEffort'])
  const custom = models.planModelChange('claude', {}, { model: 'brand-new' }, list, true)
  assert.equal(custom.model, 'brand-new')
  assert.match(custom.notes[0], /custom id/)
  assert.equal(models.planModelChange('claude', { model: 'opus' }, { effort: 'low' }, [], false).effort, 'low')
})

test('run failures are described without quoting raw provider or tool errors', async () => {
  const { runFailureReply } = await loadModule('src/main/run-failure-copy.ts')
  for (const [error, copy] of [
    ['429 private-provider-output', /provider limit/],
    [`usage limit reached|${Math.floor(Date.now() / 1000) + 3600}`, /resets around/],
    ['Provider stalled: no output for 60 seconds', /stopped responding/],
    ['Harness restarted while run was active', /restarted/],
    ['Tool failed with secret payload', /tool failed/],
    ['Unknown error with secret payload', /details are in Jarvis/]
  ]) {
    const result = runFailureReply(error)
    assert.match(result, copy)
    assert.doesNotMatch(result, /private-provider-output|secret payload|\n/)
  }
})
