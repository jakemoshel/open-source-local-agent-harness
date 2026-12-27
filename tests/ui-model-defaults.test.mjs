import test from 'node:test'
import assert from 'node:assert/strict'
import { bothPaths, loadModule, OPS, opsMocks, tick } from './load-module.mjs'
import React from 'react'

function hooks() {
  const states = [], effects = []
  return { states, effects, react: { ...React, useState(initial) { const cell = { value: typeof initial === 'function' ? initial() : initial }; states.push(cell); return [cell.value, value => { cell.value = value }] }, useRef: current => ({ current }), useEffect: fn => effects.push(fn) } }
}
function find(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of [node.props?.children].flat()) { const found = find(child, predicate); if (found) return found }
  return null
}

test('bare NEW applies returned default provider and clears pickers before navigating', async () => {
  const h = hooks(), navigated = []
  const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
    react: h.react,
    'react-router-dom': { useNavigate: () => path => navigated.push(path), useParams: () => ({ key: 'ui:old' }), Link: () => null },
    '@/lib/api': { ea: {}, useOp: () => ({ data: null }), useBus() {}, call: async () => ({ run: null, conversationKey: 'ui:new', chatModel: { provider: 'codex' } }) },
    '@/components/toast': { useAction: () => fn => fn(), useToast: () => () => {} }
  })
  const composer = find(Chat(), node => node.props?.onSend)
  h.states[4].value = 'sonnet'; h.states[5].value = 'high'
  await composer.props.onSend('NEW')
  assert.deepEqual(h.states.slice(3, 6).map(cell => cell.value), ['codex', '', ''])
  assert.deepEqual(navigated, ['/chat/ui%3Anew'])
})

test('opening NewRun resets old model and effort along with the default provider', async () => {
  const h = hooks()
  const { NewRunModal } = await loadModule('src/renderer/src/components/NewRun.tsx', {
    react: h.react,
    'react-router-dom': { useNavigate: () => () => {} },
    '@/lib/api': { useOp: () => ({ data: { defaultProvider: 'codex', providers: { claude: {}, codex: {} } } }), useBus() {}, call() {} },
    './toast': { useAction: () => fn => fn() }
  })
  NewRunModal({ open: true, onClose() {} })
  h.states[2].value = 'sonnet'; h.states[3].value = 'max'
  const cleanup = h.effects[0]()
  assert.deepEqual(h.states.slice(1, 4).map(cell => cell.value), ['codex', '', ''])
  cleanup()
})

async function opsFixture({ dailyLuna = false, pref = null, turn = { reply: 'Default restored' } } = {}) {
  const config = await loadModule('src/main/config.ts', { './db': { audit() {} } })
  const mocks = opsMocks()
  delete mocks['./chat-defaults'] // Exercise real chat defaults through the operations layer.
  const schedules = { value: { schedules: [] }, write(value) { this.value = value } }, writes = [], replies = [], selected = []
  const api = await loadModule(OPS, bothPaths({
    ...mocks, electron: { shell: {} },
    './config': { ...config, files: { schedules }, cfg: () => ({ dailyLuna, defaultProvider: 'codex' }) },
    './db': { ...mocks['./db'], audit() {}, deleteConversation() {}, kvSet: (...args) => { writes.push(args); pref = args[1] } },
    './context': { ...mocks['./context'], markExplicitReset() {} },
    './scheduler': { ...mocks['./scheduler'], scheduleError: () => null },
    './provider-login': { ...mocks['./provider-login'], normalizeLoginCode: () => null },
    './model-commands': { chatModel: () => pref, parseModelCommand: text => text === 'DEFAULT' ? { kind: 'default' } : null },
    './gateways/commands': { ...mocks['./gateways/commands'], interpretChat: async () => turn, selectGatewayThread: key => selected.push(key) },
    './runs': { ...mocks['./runs'], instantReply: args => { replies.push(args); return args }, sendMessage: async args => { replies.push(args); return { run: args } } },
    './faults': { ...mocks['./faults'], recordFault() {} },
    './models': { ...mocks['./models'], listModels: async () => ({ models: [], live: false }) },
    './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
  }))
  return { writes, replies, selected, call: (name, args) => api.invoke(name, args, { actor: 'user', admin: true }) }
}

test('accepted app sends and bare continuation select the shared gateway thread', async () => {
  const key = 'imessage:any;-;+1555#old'
  const f = await opsFixture({ turn: { prompt: 'hello', notices: [] } })
  await f.call('chat_send', { prompt: 'hello', conversationKey: key })
  assert.deepEqual(f.selected, [key])
  const bare = await opsFixture({ turn: { reply: 'Continuing this chat.', notice: true, resumed: true } })
  await bare.call('chat_send', { prompt: 'CONTINUE', conversationKey: key })
  assert.deepEqual(bare.selected, [key])
})

test('Fresh session clears durable model override', async () => {
  const f = await opsFixture()
  await f.call('conversation_reset', { key: 'ui:old' })
  assert.deepEqual(f.writes, [['chat:model:ui:old', null]])
})

test('explicit continuation uses restored preferences rather than stale app pickers', async () => {
  const pref = { provider: 'claude', model: 'opus', effort: 'high' }
  const f = await opsFixture({ pref, turn: { prompt: 'finish', notices: [], resumed: true } })
  const sent = await f.call('chat_send', { prompt: 'CONTINUE finish', conversationKey: 'ui:old', provider: 'codex', model: 'sol' })
  assert.deepEqual(sent.chatModel, pref)
  for (const [key, value] of Object.entries(pref)) assert.equal(f.replies[0][key], value)
  assert.deepEqual(f.writes, [], 'resuming must not overwrite preferences with stale pickers')
})

test('DEFAULT reply is not mislabeled with stale request provider/model', async () => {
  const f = await opsFixture()
  const sent = await f.call('chat_send', { prompt: 'DEFAULT', conversationKey: 'ui:old', provider: 'claude', model: 'sonnet' })
  assert.equal(f.replies[0].provider, 'codex')
  assert.equal(f.replies[0].model, undefined)
  assert.deepEqual(sent.chatModel, { provider: 'codex' })
})

test('schedule-specific model and effort pin their provider against later global changes', async () => {
  const f = await opsFixture()
  for (const choice of [{ model: 'astra' }, { effort: 'high' }]) {
    const job = await f.call('schedules_upsert', { name: 'test', cron: '0 9 * * *', prompt: 'hello', ...choice })
    assert.equal(job.provider, 'codex')
  }
})

test('chat_send without pickers respects saved provider, alias and effort', async () => {
  const pref = { provider: 'claude', model: 'opus', effort: 'high' }
  const f = await opsFixture({ pref, turn: { prompt: 'hi', notices: [] } })
  await f.call('chat_send', { prompt: 'hi', conversationKey: 'ui:old' })
  for (const [key, value] of Object.entries(pref)) assert.equal(f.replies[0][key], value)
  assert.deepEqual(await f.call('chat_model_get', { key: 'ui:old' }), pref)
  assert.deepEqual(f.writes, [])
})

test('explicit picker provider overrides old preferences and persists unpinned selection', async () => {
  const f = await opsFixture({ pref: { provider: 'claude', model: 'opus', effort: 'max' }, turn: { prompt: 'hi', notices: [] } })
  await f.call('chat_send', { prompt: 'hi', conversationKey: 'ui:old', provider: 'codex' })
  assert.equal(f.replies[0].provider, 'codex')
  assert.equal(f.replies[0].model, undefined)
  assert.equal(f.replies[0].effort, undefined)
  assert.deepEqual(f.writes, [['chat:model:ui:old', null]], 'untouched Settings defaults do not become an override')
})

test('Fresh session button resets all pickers only after successful reset', async () => {
  const h = hooks()
  const original = h.react.useState
  let index = 0
  h.react.useState = initial => original(index++ === 0 ? [{ id: 'r', trigger: 'ui', cwd: '/', title: 'old', status: 'succeeded' }] : initial)
  const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
    react: h.react,
    'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ key: 'ui:old' }), Link: () => null },
    '@/lib/api': { ea: {}, useOp: () => ({ data: { defaultProvider: 'codex', providers: { claude: {}, codex: {} } } }), useBus() {}, call: async () => ({ reset: 'ui:old' }) },
    '@/components/toast': { useAction: () => fn => fn(), useToast: () => () => {} }
  })
  const button = find(Chat(), node => node.props?.title === 'Keep this thread but start a fresh agent session')
  h.states[4].value = 'opus'; h.states[5].value = 'max'
  await button.props.onClick()
  assert.deepEqual(h.states.slice(3, 6).map(cell => cell.value), ['codex', '', ''])
})

test('saved picker alias and effort survive reading again, then reset reads current defaults', async () => {
  const f = await opsFixture({ turn: { prompt: 'hi', notices: [] } })
  const choice = { provider: 'claude', model: 'opus', effort: 'high' }
  await f.call('chat_send', { prompt: 'hi', conversationKey: 'ui:old', ...choice })
  assert.deepEqual(await f.call('chat_model_get', { key: 'ui:old' }), choice)
  await f.call('conversation_reset', { key: 'ui:old' })
  assert.deepEqual(await f.call('chat_model_get', { key: 'ui:old' }), { provider: 'codex' })
})

test('reopening chat uses saved selection rather than last executor or failover history', async () => {
  const h = hooks()
  const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
    react: h.react,
    'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ key: 'ui:old' }), Link: () => null },
    '@/lib/api': { ea: {}, useOp: () => ({ data: null }), useBus() {}, call: async name => name === 'runs_list' ? [{ id: 'r', provider: 'claude', model: 'claude-opus-5-5', createdAt: 1, cwd: '/' }] : name === 'chat_model_get' ? { provider: 'codex', model: 'astra', effort: 'high' } : {} },
    '@/components/toast': { useAction: () => fn => fn(), useToast: () => () => {} }
  })
  Chat()
  h.effects[1]()
  await tick()
  assert.deepEqual(h.states.slice(3, 6).map(cell => cell.value), ['codex', 'astra', 'high'])
})

test('daily chat default is visible when opening and resetting a desktop conversation', async () => {
  const f = await opsFixture({ dailyLuna: true })
  const choice = { provider: 'codex', model: 'gpt-6-luna' }
  assert.deepEqual(await f.call('chat_model_get', { key: 'ui:test' }), choice)
  const reset = await f.call('chat_send', { conversationKey: 'ui:test', prompt: 'DEFAULT' })
  assert.deepEqual(reset.chatModel, choice)
})
