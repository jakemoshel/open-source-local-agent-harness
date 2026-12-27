import test from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { loadModule } from './load-module.mjs'

test('a failed catalog refresh keeps the durable catalog and resolves family refs from it', async () => {
  const catalog = [{ id: 'astra', latest: 'gpt-6-astra', tracksLatest: true, efforts: ['high'] }]
  const writes = []
  const m = await loadModule('src/main/models.ts', {
    '@anthropic-ai/claude-agent-sdk': { query: () => ({ supportedModels: async () => [] }) },
    './providers/codex-rpc': { CodexRpc: class {
      async request(method) { if (method === 'model/list') throw new Error('offline'); return {} }
      notify() {} close() {}
    } },
    './auth': { claudeBinary: () => '/bin/claude', codexBinary: () => '/bin/codex' },
    './env': { agentEnv: () => ({}) },
    './db': {
      kvGet: key => key === 'models:last:codex' ? { at: Date.now(), models: catalog } : null,
      kvSet: (...args) => writes.push(args)
    }
  })
  const [first, second] = await Promise.all([m.listModels('codex', true), m.listModels('codex', true)])
  assert.equal(first.live, false)
  assert.deepEqual(first.models, catalog)
  assert.deepEqual(second.models, catalog)
  assert.equal(await m.resolveModel('codex', 'astra'), 'gpt-6-astra')
  assert.deepEqual(writes, [], 'failed refresh cannot overwrite the durable catalog')
})
