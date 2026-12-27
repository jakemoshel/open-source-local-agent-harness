import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

const family = await loadModule('src/shared/model-family.ts')

test('families and versions come from the ids themselves, so new releases and new lines need no code', () => {
  assert.equal(family.modelFamily('claude-opus-5-5'), 'opus')
  assert.equal(family.modelFamily('claude-haiku-4-5-20251001'), 'haiku')
  assert.equal(family.modelFamily('gpt-6.1-sol'), 'sol')
  assert.equal(family.modelFamily('gpt-6-astra'), 'astra')
  assert.equal(family.modelFamily('gpt-7-nova-mini'), 'nova-mini')
  assert.equal(family.modelFamily('opus[1m]'), 'opus[1m]')
  assert.deepEqual(family.modelVersion('gpt-6.1-sol'), [6, 1])
  const newest = (ids) => [...ids].sort((a, b) => family.compareVersions(family.modelVersion(b), family.modelVersion(a)))[0]
  assert.equal(newest(['gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.2-sol']), 'gpt-6.2-sol')
  assert.equal(newest(['claude-sonnet-4-5-20250929', 'claude-sonnet-5-5', 'claude-sonnet-6']), 'claude-sonnet-6')
  assert.equal(family.familyRef('claude-sonnet-5-5'), 'sonnet')
  assert.equal(family.familyRef('gpt-6.1-sol'), 'sol')
  assert.equal(family.familyRef('opus'), 'opus')
  assert.equal(family.followsLatest('sol'), true); assert.equal(family.followsLatest('gpt-6.1-sol'), false)
})

async function models(kv = new Map(), lists = {}) {
  let codexList = lists.codex ?? []
  const calls = { codex: 0 }
  const m = await loadModule('src/main/models.ts', {
    '@anthropic-ai/claude-agent-sdk': { query: () => ({ supportedModels: async () => lists.claude ?? [] }) },
    './providers/codex-rpc': { CodexRpc: class {
      async request(method) { if (method === 'model/list') { calls.codex++; return { data: codexList, nextCursor: null } } return {} }
      notify() {} close() {}
    } },
    './auth': { claudeBinary: () => '/bin/claude', codexBinary: () => '/bin/codex' },
    './env': { agentEnv: () => ({}) },
    './paths': {},
    './db': { kvGet: (k) => kv.get(k), kvSet: (k, v) => kv.set(k, v) }
  })
  return { m, calls, setCodex: (list) => { codexList = list } }
}
const codex = (id, label) => ({ model: id, displayName: label, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] })

test('a model line resolves to its newest release, and moves when a new one ships', async () => {
  const { m, setCodex } = await models(new Map(), { codex: [codex('gpt-6-sol', 'GPT-6 Sol'), codex('gpt-6.1-sol', 'GPT-6.1 Sol'), codex('gpt-6-astra', 'GPT-6 Astra')] })
  const { models: list } = await m.listModels('codex')
  assert.deepEqual(list.slice(0, 2).map((o) => [o.id, o.latest, o.tracksLatest]), [['sol', 'gpt-6.1-sol', true], ['astra', 'gpt-6-astra', true]])
  assert.equal(await m.resolveModel('codex', 'sol'), 'gpt-6.1-sol')
  assert.equal(await m.resolveModel('codex', 'gpt-6-sol'), 'gpt-6-sol', 'an exact id stays pinned')
  assert.equal(await m.resolveModel('codex', undefined), undefined)
  setCodex([codex('gpt-6.1-sol', 'GPT-6.1 Sol'), codex('gpt-6.2-sol', 'GPT-6.2 Sol')])
  await m.listModels('codex', true)
  assert.equal(await m.resolveModel('codex', 'sol'), 'gpt-6.2-sol', 'release day: the same ref now runs the new model')
})

test('Claude aliases already follow releases and pass straight through', async () => {
  const { m } = await models(new Map(), { claude: [{ value: 'opus', displayName: 'Opus', supportedEffortLevels: ['high'] }, { value: 'claude-fable-5-1', displayName: 'Fable 5.1' }] })
  const { models: list } = await m.listModels('claude')
  assert.deepEqual(list.map((o) => [o.id, !!o.tracksLatest]), [['opus', true], ['fable', true], ['claude-fable-5-1', false]])
  assert.equal(await m.resolveModel('claude', 'opus'), 'opus')
  assert.equal(await m.resolveModel('claude', 'fable'), 'claude-fable-5-1')
})

test('a failed model refresh after restart preserves the durable catalog', async () => {
  const saved = [{ id: 'astra', label: 'Astra', tracksLatest: true, latest: 'gpt-6-astra', efforts: ['high'] }]
  const { m } = await models(new Map([['models:last:codex', { at: 0, models: saved }]]))
  const result = await m.listModels('codex')
  assert.equal(result.live, false)
  assert.deepEqual(result.models, saved)
  assert.equal(await m.resolveModel('codex', 'astra'), 'gpt-6-astra')
})

test('resolving uses the last known list without waiting on the CLI, then refreshes it in the background', async () => {
  const kv = new Map([['models:last:codex', { at: 0, models: [{ id: 'sol', latest: 'gpt-6.1-sol', tracksLatest: true, label: '', description: '', efforts: [], defaultEffort: null, recommended: false }] }]])
  const { m, calls } = await models(kv, { codex: [codex('gpt-6.2-sol', 'GPT-6.2 Sol')] })
  assert.equal(await m.resolveModel('codex', 'sol'), 'gpt-6.1-sol', 'answered from the saved list')
  await new Promise((r) => setImmediate(r))
  assert.equal(calls.codex, 1, 'a stale list triggers one background refresh')
  assert.equal(await m.resolveModel('codex', 'sol'), 'gpt-6.2-sol')
  assert.equal(kv.get('models:last:codex').models[0].latest, 'gpt-6.2-sol', 'and is saved for the next start')
})

test('listModels serves fresh persisted cache without spawning CLIs or importing Claude SDK', async () => {
  const saved = [{ id: 'opus', label: 'Opus', description: '', efforts: ['high'], defaultEffort: null, recommended: true, tracksLatest: true }]
  let sdkLoaded = 0
  const kv = new Map([['models:last:claude', { at: Date.now() - 30_000, models: saved }]])
  const m = await loadModule('src/main/models.ts', {
    '@anthropic-ai/claude-agent-sdk': { get query() { sdkLoaded++; return () => ({ supportedModels: async () => [] }) } },
    './providers/codex-rpc': { CodexRpc: class { constructor() { throw new Error('should not spawn codex') } } },
    './auth': { claudeBinary: () => '/bin/claude', codexBinary: () => '/bin/codex' },
    './env': { agentEnv: () => ({}) },
    './paths': { loadLoginEnv: async () => {} },
    './db': { kvGet: (k) => kv.get(k), kvSet: (k, v) => kv.set(k, v) }
  })
  const res = await m.listModels('claude')
  assert.equal(res.live, true)
  assert.deepEqual(res.models, saved)
  assert.equal(sdkLoaded, 0, 'fresh persisted cache must not load Claude SDK')
})

test('listModels stale-while-revalidate returns persisted list immediately, deduplicates refresh, and emits models:updated', async () => {
  const { EventEmitter } = await import('node:events')
  const bus = new EventEmitter()
  const updates = []
  bus.on('models:updated', (e) => updates.push(e))
  const saved = [{ id: 'sol', latest: 'gpt-6.1-sol', tracksLatest: true, label: 'Sol · latest', description: '', efforts: ['low', 'high'], defaultEffort: null, recommended: false }]
  const kv = new Map([['models:last:codex', { at: Date.now() - 20 * 60_000, models: saved }]])
  let codexCalls = 0
  const m = await loadModule('src/main/models.ts', {
    './providers/codex-rpc': { CodexRpc: class {
      async request(method) {
        if (method === 'model/list') { codexCalls++; return { data: [codex('gpt-6.2-sol', 'GPT-6.2 Sol')], nextCursor: null } }
        return {}
      }
      notify() {} close() {}
    } },
    './auth': { claudeBinary: () => '/bin/claude', codexBinary: () => '/bin/codex' },
    './env': { agentEnv: () => ({}) },
    './paths': { loadLoginEnv: async () => {} },
    './db': { kvGet: (k) => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    './bus': { bus }
  })
  const [r1, r2] = await Promise.all([m.listModels('codex'), m.listModels('codex')])
  assert.equal(r1.live, false)
  assert.deepEqual(r1.models, saved)
  assert.deepEqual(r2.models, saved)
  await new Promise((r) => setImmediate(r))
  assert.equal(codexCalls, 1, 'concurrent stale callers share one background refresh')
  assert.equal(updates.length, 1)
  assert.equal(updates[0].provider, 'codex')
  assert.equal(updates[0].models[0].latest, 'gpt-6.2-sol')
  const after = await m.listModels('codex')
  assert.equal(after.live, true)
  assert.equal(after.models[0].latest, 'gpt-6.2-sol')
})

test('listModels stale-while-revalidate emits models:updated with live:true even when refreshed catalog is unchanged', async () => {
  const saved = [
    { id: 'sol', label: 'Sol · latest', description: 'Follows new Sol releases; now GPT-6.1 Sol.', efforts: ['low', 'high'], defaultEffort: null, recommended: false, tracksLatest: true, latest: 'gpt-6.1-sol' },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', description: '', efforts: ['low', 'high'], defaultEffort: null, recommended: false }
  ]
  const kv = new Map([['models:last:codex', { at: Date.now() - 20 * 60_000, models: saved }]])
  const updates = []
  const m = await loadModule('src/main/models.ts', {
    '@anthropic-ai/claude-agent-sdk': { query: () => { throw new Error('unexpected') } },
    './providers/codex-rpc': { CodexRpc: class {
      async request(method) {
        if (method === 'model/list') return { data: [codex('gpt-6.1-sol', 'GPT-6.1 Sol')], nextCursor: null }
        return {}
      }
      notify() {} close() {}
    } },
    './auth': { claudeBinary: () => '/bin/claude', codexBinary: () => '/bin/codex' },
    './env': { agentEnv: () => ({}) },
    './paths': { loadLoginEnv: async () => {} },
    './db': { kvGet: (k) => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    './bus': { bus: { emit: (ch, payload) => { if (ch === 'models:updated') updates.push(payload) } } }
  })
  const first = await m.listModels('codex')
  assert.equal(first.live, false)
  await new Promise((r) => setImmediate(r))
  assert.equal(updates.length, 1, 'identical live refresh still promotes renderer from live:false to live:true')
  assert.equal(updates[0].live, true)
  assert.deepEqual(updates[0].models, saved)
})

test('corrupt persisted models cache safely falls back to live CLI fetch', async () => {
  const kv = new Map([['models:last:codex', { at: 'bad', models: null }]])
  const { m, calls } = await models(kv, { codex: [codex('gpt-6.1-sol', 'GPT-6.1 Sol')] })
  const res = await m.listModels('codex')
  assert.equal(res.live, true)
  assert.equal(calls.codex, 1)
  assert.equal(res.models[0].latest, 'gpt-6.1-sol')
})

async function commands(kv = new Map(), dailyLuna = false) {
  const list = { claude: [{ id: 'opus', label: 'Opus', efforts: ['low', 'high', 'max'], tracksLatest: true }, { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'high'], tracksLatest: true }], codex: [{ id: 'sol', label: 'Sol · latest', latest: 'gpt-6.1-sol', efforts: ['low', 'high'], tracksLatest: true }, { id: 'astra', label: 'Astra · latest', latest: 'gpt-6-astra', efforts: ['low'], tracksLatest: true }, { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', efforts: ['low', 'high'] }] }
  return loadModule('src/main/model-commands.ts', {
    './config': { cfg: () => ({ dailyLuna, defaultProvider: 'claude', providers: { claude: { model: 'sonnet' }, codex: {} } }) },
    './db': { kvGet: (k) => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    './models': { listModels: async (p) => ({ models: list[p], live: true }), pickModel: (ref, models) => models.find((m) => m.id === ref)?.latest ?? ref }
  })
}

test('chat model commands parse only in capitals or slash form, with an optional effort', async () => {
  const c = await commands()
  assert.deepEqual(c.parseModelCommand('CLAUDE'), { kind: 'set', provider: 'claude' })
  assert.deepEqual(c.parseModelCommand('CLAUDE OPUS'), { kind: 'set', provider: 'claude', model: 'opus' })
  assert.deepEqual(c.parseModelCommand('CODEX SOL HIGH'), { kind: 'set', provider: 'codex', model: 'sol', effort: 'high' })
  assert.deepEqual(c.parseModelCommand('CODEX HIGH'), { kind: 'set', provider: 'codex', effort: 'high' })
  assert.deepEqual(c.parseModelCommand('/model codex gpt-6.1-sol low'), { kind: 'set', provider: 'codex', model: 'gpt-6.1-sol', effort: 'low' })
  assert.deepEqual(c.parseModelCommand('/claude sonnet'), { kind: 'set', provider: 'claude', model: 'sonnet' })
  for (const [text, kind] of [['MODEL', 'show'], ['/model', 'show'], ['MODELS', 'list'], ['DEFAULT', 'default'], ['/model default', 'default']]) assert.equal(c.parseModelCommand(text)?.kind, kind, text)
  for (const text of ['claude opus', 'Claude is great', 'CLAUDE what do you think', 'CODEX SOL FAST', 'model', 'default']) assert.equal(c.parseModelCommand(text), null, text)
})

test('a switch is saved per chat, follows the line, and validates the model and effort', async () => {
  const kv = new Map()
  const c = await commands(kv)
  const reply = await c.runModelCommand('chat', { kind: 'set', provider: 'codex', model: 'sol', effort: 'high' })
  assert.match(reply, /Codex, Sol, always the newest \(now gpt-6\.1-sol\), high effort/)
  assert.deepEqual(c.chatModel('chat'), { provider: 'codex', model: 'sol', effort: 'high' })
  assert.equal(c.chatModel('other'), null, 'other chats are unaffected')
  assert.match(await c.runModelCommand('chat', { kind: 'set', provider: 'codex', model: 'nova' }), /no "NOVA" models.*SOL, ASTRA/)
  assert.match(await c.runModelCommand('chat', { kind: 'set', provider: 'codex', model: 'astra', effort: 'high' }), /does not support high/)
  assert.deepEqual(c.chatModel('chat'), { provider: 'codex', model: 'sol', effort: 'high' }, 'a refused switch changes nothing')
  assert.match(await c.runModelCommand('chat', { kind: 'set', provider: 'codex', model: 'gpt-6.1-sol' }), /gpt-6\.1-sol \(pinned\)/)
  assert.match(await c.runModelCommand('chat', { kind: 'list' }), /Claude: OPUS, SONNET\nCodex: SOL, ASTRA/)
  assert.match(await c.runModelCommand('chat', { kind: 'default' }), /back to the default \(Claude/)
  assert.equal(c.chatModel('chat'), null)
})

test('an explicitly effortless model refuses an effort without changing the chat', async () => {
  const kv = new Map()
  const c = await loadModule('src/main/model-commands.ts', {
    './config': { cfg: () => ({ defaultProvider: 'claude', providers: { claude: { model: 'haiku' }, codex: {} } }) },
    './db': { kvGet: k => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    './models': { listModels: async () => ({ live: true, models: [{ id: 'haiku', label: 'Haiku', efforts: [] }] }), pickModel: ref => ref }
  })
  const result = await c.applyModelCommand('chat', { kind: 'set', provider: 'claude', model: 'haiku', effort: 'high' })
  assert.equal(result.switched, false)
  assert.match(result.text, /Supported: none/)
  assert.equal(c.chatModel('chat'), null)
})

test('applyModelCommand revalidates unfamiliar model family when cached catalog is stale', async () => {
  const kv = new Map()
  const calls = []
  const c = await loadModule('src/main/model-commands.ts', {
    './config': { cfg: () => ({ defaultProvider: 'claude', providers: { claude: {}, codex: {} } }) },
    './db': { kvGet: k => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    './models': {
      listModels: async (_p, refresh = false) => {
        calls.push(refresh)
        return { live: !!refresh, models: [{ id: 'sol', label: 'Sol · latest', latest: 'gpt-6.1-sol', efforts: ['high'], tracksLatest: true }] }
      },
      pickModel: ref => ref
    }
  })
  const refused = await c.applyModelCommand('chat', { kind: 'set', provider: 'codex', model: 'nova' })
  assert.equal(refused.switched, false)
  assert.match(refused.text, /no "NOVA" models/)
  assert.deepEqual(calls, [false, true], 'revalidates live before saving an unknown family from a stale catalog')
  assert.equal(c.chatModel('chat'), null)
})

test('a chat switch is applied to that chat\'s next message, and the command itself never reaches a model', async () => {
  const sent = [], replies = []
  let pref = null
  const m = await loadModule('src/main/gateways/commands.ts', {
    '../accountability': { handleAccountabilityCommand: () => null },
    '../updater': { applyUpdate() {} },
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: 0 } }) },
    '../db': { recordReplyLatency() {}, listRuns: () => [], getConversation() {}, deleteConversation() {}, kvGet: () => null, kvSet() {} },
    '../context': { markExplicitReset() {} },
    './approvals': { rememberChat() {}, answerApproval() {} },
    '../provider-login': { waitingForClaudeCode: () => false, normalizeLoginCode() {}, cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, startLogin() {}, submitLoginCode() {} },
    '../model-commands': {
      parseModelCommand: (t) => t === 'CODEX SOL' ? { kind: 'set', provider: 'codex', model: 'sol' } : null,
      runModelCommand: async () => { pref = { provider: 'codex', model: 'sol' }; return 'Switched.' },
      splitModelPrefix: async (t) => t.startsWith('CLAUDE OPUS ') ? { command: { kind: 'set', provider: 'claude', model: 'opus' }, prompt: t.slice(12) } : null,
      applyModelCommand: async () => { pref = { provider: 'claude', model: 'opus' }; return { text: 'Switched to Opus. It applies from your next message.', switched: true } },
      chatModel: () => pref
    },
    '../runs': { cancelRun() {}, sendMessage: async (input) => { sent.push(input); return { run: { id: 'r' }, steered: false } }, waitForRun: async () => ({ status: 'succeeded', result: 'done' }) }
  })
  const inbound = (text) => ({ key: 'imessage:chat', text, trigger: 'imessage', triggerRef: 'g', provider: 'claude', reply: async (t) => replies.push(t) })
  await m.handleInbound(inbound('CODEX SOL'))
  assert.deepEqual(replies, ['Switched.']); assert.equal(sent.length, 0)
  await m.handleInbound(inbound('plan my week'))
  assert.equal(sent[0].provider, 'codex', 'the switch outranks the gateway default'); assert.equal(sent[0].model, 'sol')
  await m.handleInbound(inbound('CLAUDE OPUS do a bug bash'))
  assert.equal(replies.at(-2), 'Switched to Opus. It applies from this message.')
  assert.deepEqual([sent[1].prompt, sent[1].provider, sent[1].model], ['do a bug bash', 'claude', 'opus'], 'a switch in front of a request runs it on the new model')
})

test('NEW and idle resets discard overrides, but an explicit fresh-session prefix wins', async () => {
  const kv = new Map(), c = await commands(kv), sent = []
  let idle = false
  const m = await loadModule('src/main/gateways/commands.ts', {
    '../accountability': { handleAccountabilityCommand: () => null },
    '../updater': { applyUpdate() {} },
    '../config': { cfg: () => ({ defaultProvider: 'claude', gateways: { idleResetMinutes: 120 } }) },
    '../db': { recordReplyLatency() {}, listRuns: ({ status }) => status ? [] : [{ finishedAt: Date.now() - (idle ? 3 * 3600000 : 1000) }], getConversation: () => ({}), kvGet: k => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    './approvals': { rememberChat() {}, answerApproval() {} },
    '../provider-login': { waitingForClaudeCode: () => false, normalizeLoginCode() {}, cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, startLogin() {}, submitLoginCode() {} },
    '../model-commands': c,
    '../runs': { cancelRun() {}, sendMessage: async input => { sent.push(input); return { run: { id: 'r' } } }, waitForRun: async () => ({ status: 'succeeded', result: 'done' }) }
  })
  const chat = 'imessage:test'
  const send = text => m.handleInbound({ key: chat, text, trigger: 'imessage', triggerRef: 'g', reply: async () => {} })
  for (const reset of ['NEW', 'NEW hello', 'idle']) {
    const old = m.currentThread(chat)
    await c.runModelCommand(old, { kind: 'set', provider: 'codex', model: 'sol', effort: 'high' })
    idle = reset === 'idle'
    await send(idle ? 'hello' : reset)
    if (reset === 'NEW') await send('hello')
    assert.notEqual(m.currentThread(chat), old)
    assert.equal(c.chatModel(m.currentThread(chat)), null)
    assert.deepEqual([sent.at(-1).provider, sent.at(-1).model, sent.at(-1).effort], [undefined, undefined, undefined], 'no old override reaches the run resolver')
    assert.equal(c.chatModel(old).model, 'sol', 'historical session is unchanged')
  }
  await send('NEW CODEX SOL HIGH hello')
  assert.deepEqual([sent.at(-1).provider, sent.at(-1).model, sent.at(-1).effort], ['codex', 'sol', 'high'])
})

test('a model command after an idle gap applies to the new session', async () => {
  const kv = new Map(), c = await commands(kv)
  const m = await loadModule('src/main/gateways/commands.ts', {
    '../accountability': { handleAccountabilityCommand: () => null },
    '../updater': { applyUpdate() {} },
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: 120 } }) },
    '../db': { recordReplyLatency() {}, listRuns: ({ status }) => status ? [] : [{ finishedAt: Date.now() - 3 * 3600000 }], getConversation: key => key === 'imessage:idle' ? {} : null, kvGet: k => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    './approvals': { rememberChat() {}, answerApproval() {} },
    '../provider-login': { waitingForClaudeCode: () => false, normalizeLoginCode() {}, cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, startLogin() {}, submitLoginCode() {} },
    '../model-commands': c,
    '../runs': { cancelRun() {}, sendMessage() {}, waitForRun() {} }
  })
  const first = await m.interpretChat({ key: 'imessage:idle', text: 'CODEX SOL HIGH', trigger: 'imessage', reply: async () => {} })
  assert.ok(first.key)
  assert.deepEqual(c.chatModel(first.key), { provider: 'codex', model: 'sol', effort: 'high' })
  assert.equal(c.chatModel('imessage:idle'), null)
  const next = await m.interpretChat({ key: first.key, text: 'hello', trigger: 'imessage', reply: async () => {} })
  assert.equal(next.key, undefined, 'next prompt must not immediately rotate away the new switch')
})

test('a switch can lead a message; only real model lines and efforts are taken from it', async () => {
  const c = await commands()
  assert.deepEqual(await c.splitModelPrefix('CLAUDE OPUS please do a bug bash'), { command: { kind: 'set', provider: 'claude', model: 'opus' }, prompt: 'please do a bug bash' })
  assert.deepEqual(await c.splitModelPrefix('CODEX\n\nplease make me a doc\nwith two lines'), { command: { kind: 'set', provider: 'codex' }, prompt: 'please make me a doc\nwith two lines' })
  assert.deepEqual(await c.splitModelPrefix('CODEX SOL HIGH: fix it'), { command: { kind: 'set', provider: 'codex', model: 'sol', effort: 'high' }, prompt: 'fix it' })
  assert.deepEqual(await c.splitModelPrefix('CLAUDE OK why?'), { command: { kind: 'set', provider: 'claude' }, prompt: 'OK why?' }, 'an unknown capitalized word stays in the message')
  for (const text of ['CLAUDE', 'CLAUDE OPUS', 'Claude is great', 'CLAUDE\'s take?', 'CLAUDECODE rocks']) assert.equal(await c.splitModelPrefix(text), null, text)
})

test('MODEL and DEFAULT describe Luna without changing explicit chat selections', async () => {
  const c = await commands(new Map(), true)
  const say = text => c.runModelCommand('chat', c.parseModelCommand(text))
  assert.match(await say('MODEL'), /gpt-6-luna/)
  await say('CLAUDE OPUS')
  assert.match(await say('MODEL'), /Opus/)
  assert.match(await say('DEFAULT'), /gpt-6-luna/)
})
