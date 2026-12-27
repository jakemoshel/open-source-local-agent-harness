import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { loadModule, deferred, tick } from './load-module.mjs'

// Keep hook state and effect dependencies across renders, unlike one-render UI fixtures.
function renderer() {
  const cells = [], effects = []
  let cursor = 0, pending = []
  const react = { ...React,
    useState(initial) {
      const index = cursor++
      cells[index] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [cells[index].value, value => { cells[index].value = value }]
    },
    useEffect(fn, deps) {
      const index = cursor++, old = effects[index]
      if (!old || deps.some((value, i) => !Object.is(value, old.deps[i]))) {
        pending.push(() => { old?.cleanup?.(); effects[index] = { deps, cleanup: fn() } })
      }
    }
  }
  return { react, render(component, props) {
    cursor = 0; pending = []
    const tree = component(props)
    for (const effect of pending) effect()
    return tree
  } }
}

async function fixture() {
  const r = renderer(), requests = [], busHandlers = new Map()
  const components = await loadModule('src/renderer/src/components/ModelPicker.tsx', {
    react: r.react,
    '@/lib/api': {
      call: (op, args) => {
        assert.equal(op, 'models_list')
        const request = { ...deferred(), provider: args.provider }
        requests.push(request)
        return request.promise
      },
      useBus: (channels, fn) => {
        for (const c of channels) busHandlers.set(c, fn)
      }
    },
    './ui': { Select: 'select', Input: 'input' }
  })
  return { ...r, ...components, requests, emitBus: (ch, payload) => busHandlers.get(ch)?.(ch, payload) }
}

test('external default reset leaves Custom mode even when provider/catalog are unchanged', async () => {
  const f = await fixture()
  const props = { provider: 'codex', value: 'custom-model', onChange() {}, defaultLabel: 'Default' }
  f.render(f.ModelSelect, props)
  f.requests[0].resolve({ models: [{ id: 'astra', efforts: ['high'] }] })
  await tick()
  f.render(f.ModelSelect, props)
  assert.equal(f.render(f.ModelSelect, props).type, 'div')
  f.render(f.ModelSelect, { ...props, value: '' })
  const reset = f.render(f.ModelSelect, { ...props, value: '' })
  assert.equal(reset.type, 'select')
  assert.equal(reset.props.value, '')
})

test('provider switch never clears saved effort using the previous provider catalog', async () => {
  const f = await fixture(), cleared = []
  const props = { provider: 'codex', model: 'astra', value: 'ultra', onChange: value => cleared.push(value), defaultLabel: 'Default' }
  f.render(f.EffortSelect, props)
  f.requests[0].resolve({ models: [{ id: 'astra', efforts: ['ultra'] }] })
  await tick()
  f.render(f.EffortSelect, props)
  const restored = { ...props, provider: 'claude', model: 'opus', value: 'max' }
  f.render(f.EffortSelect, restored)
  f.render(f.EffortSelect, restored)
  assert.deepEqual(cleared, [])
  f.requests[1].resolve({ models: [{ id: 'opus', efforts: ['max'] }] })
  await tick()
  f.render(f.EffortSelect, restored)
  assert.deepEqual(cleared, [])
  f.render(f.EffortSelect, { ...restored, value: 'ultra' })
  assert.deepEqual(cleared, [''], 'the current provider still rejects unsupported effort')
})

test('late catalog response from the departed provider is ignored', async () => {
  const f = await fixture(), cleared = []
  const props = { provider: 'codex', model: 'astra', value: 'ultra', onChange: value => cleared.push(value), defaultLabel: 'Default' }
  f.render(f.EffortSelect, props)
  const restored = { ...props, provider: 'claude', model: 'opus', value: 'max' }
  f.render(f.EffortSelect, restored)
  f.requests[1].resolve({ models: [{ id: 'opus', efforts: ['max'] }] })
  await tick()
  f.render(f.EffortSelect, restored)
  f.requests[0].resolve({ models: [{ id: 'astra', efforts: ['ultra'] }] })
  await tick()
  f.render(f.EffortSelect, restored)
  assert.deepEqual(cleared, [])
})

test('models:updated bus push updates ModelSelect catalog without an extra IPC call', async () => {
  const f = await fixture()
  const props = { provider: 'codex', value: 'gpt-6.2-sol', onChange() {}, defaultLabel: 'Default' }
  f.render(f.ModelSelect, props)
  f.requests[0].resolve({ models: [{ id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', efforts: ['high'] }] })
  await tick()
  assert.equal(f.render(f.ModelSelect, props).type, 'div', 'unknown model opens custom input')
  f.emitBus('models:updated', { provider: 'codex', models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['high'] }] })
  f.render(f.ModelSelect, props)
  assert.equal(f.render(f.ModelSelect, props).type, 'select', 'pushed catalog resolves model without new IPC')
  assert.equal(f.requests.length, 1)
})

test('stale non-live catalog does not erase saved thinking effort before live refresh arrives', async () => {
  const f = await fixture(), cleared = []
  const props = { provider: 'codex', model: 'astra', value: 'xhigh', onChange: v => cleared.push(v), defaultLabel: 'Default' }
  f.render(f.EffortSelect, props)
  f.requests[0].resolve({ models: [{ id: 'astra', efforts: ['high'] }], live: false })
  await tick()
  f.render(f.EffortSelect, props)
  assert.deepEqual(cleared, [], 'stale catalog must not clear saved effort')
  f.emitBus('models:updated', { provider: 'codex', models: [{ id: 'astra', efforts: ['high', 'xhigh'] }], live: true })
  f.render(f.EffortSelect, props)
  assert.deepEqual(cleared, [], 'live catalog supporting the effort keeps it intact')
  f.emitBus('models:updated', { provider: 'codex', models: [{ id: 'astra', efforts: ['high'] }], live: true })
  f.render(f.EffortSelect, props)
  assert.deepEqual(cleared, [''], 'live catalog omitting the effort still clears it')
})

test('api.call deduplicates concurrent config_get, models_list, and auth_status calls unless refresh:true', async () => {
  const invoked = []
  const pending = []
  globalThis.window = {
    ea: {
      invoke: (op, args) => {
        invoked.push([op, args])
        const d = deferred()
        pending.push(d)
        return d.promise
      },
      on: () => () => {},
      onNavigate: () => () => {}
    }
  }
  const api = await loadModule('src/renderer/src/lib/api.ts', {})
  const p1 = api.call('models_list', { provider: 'claude' })
  const p2 = api.call('models_list', { provider: 'claude' })
  const p3 = api.call('models_list', { provider: 'claude', refresh: true })
  const c1 = api.call('config_get', {})
  const c2 = api.call('config_get', {})
  const a1 = api.call('auth_status', {})
  const a2 = api.call('auth_status', {})
  assert.equal(invoked.length, 4, 'two concurrent models_list + two config_get + two auth_status coalesce, while refresh:true bypasses')
  pending[0].resolve({ models: ['a'] })
  pending[1].resolve({ models: ['b'] })
  pending[2].resolve({ ok: 1 })
  pending[3].resolve({ claude: { ok: true } })
  assert.deepEqual(await p1, { models: ['a'] })
  assert.deepEqual(await p2, { models: ['a'] })
  assert.deepEqual(await p3, { models: ['b'] })
  assert.deepEqual(await c1, { ok: 1 })
  assert.deepEqual(await c2, { ok: 1 })
  assert.deepEqual(await a1, { claude: { ok: true } })
  assert.deepEqual(await a2, { claude: { ok: true } })
})
