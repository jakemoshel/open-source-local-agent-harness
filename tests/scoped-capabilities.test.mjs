import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule, deferred } from './load-module.mjs'

const ready = () => ({ data: [{ name: 'harness', runtimeStatus: 'connected', tools: { harness_ops: {}, harness_call: {}, harness_save_state: {} }, toolsError: null }], nextCursor: null })

async function fixture(status, { harnessOnly = true, resume, signal = new AbortController().signal } = {}) {
  const requests = [], processes = []
  class Rpc {
    constructor() { processes.push(this) }
    async request(method, args) {
      requests.push({ method, args })
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method.startsWith('thread/')) return { thread: { id: 'memory-thread' } }
      if (method === 'mcpServerStatus/list') return await status()
      if (method === 'turn/start') return { turn: { id: 'turn' } }
      return null
    }
    notify() {}
    close() { this.closed = true }
    get events() { return (async function* () {
      yield { method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } }
    })() }
  }
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './codex-rpc': { CodexRpc: Rpc }, '../auth': { codexBinary: () => 'codex' },
    '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }) }
  })
  const run = () => Array.fromAsync(codexProvider.run({
    runId: 'memory', prompt: 'reconcile memory', cwd: '/tmp', context: '', env: {},
    harnessOnly, resume, mcpServers: { harness: { command: 'node' } },
    gate: async () => ({ allow: true }), signal, steering: { register() {}, async close() {} }
  }))
  return { requests, processes, run }
}

test('scoped jobs fail before the model turn when harness startup or tool discovery fails', async () => {
  for (const status of [
    { data: [], nextCursor: null },
    { data: [{ name: 'other', runtimeStatus: 'connected', tools: ready().data[0].tools }], nextCursor: null },
    { data: [{ name: 'harness', runtimeStatus: 'failed', tools: {}, toolsError: 'MCP startup failed: connection closed' }], nextCursor: null },
    { data: [{ ...ready().data[0], tools: { harness_ops: {} } }], nextCursor: null },
    { data: [{ ...ready().data[0], toolsError: 'catalog unavailable' }], nextCursor: null }
  ]) {
    const f = await fixture(async () => status)
    await assert.rejects(f.run, /Required harness tools unavailable before turn/)
    assert.equal(f.requests.some(r => r.method === 'turn/start'), false)
    assert.equal(f.processes[0].closed, true)
  }
})

test('scoped jobs wait for their own thread catalog before starting, including resumed sessions', async () => {
  for (const resume of [undefined, 'old-thread']) {
    const status = deferred(), requested = deferred()
    const f = await fixture(() => { requested.resolve(); return status.promise }, { resume })
    const running = f.run()
    // Bound the wait so the original implementation fails an assertion rather than hanging.
    await Promise.race([requested.promise, running])
    assert.equal(f.requests.some(r => r.method === 'mcpServerStatus/list'), true)
    assert.equal(f.requests.some(r => r.method === 'turn/start'), false)
    status.resolve(ready())
    await running
    assert.deepEqual(f.requests.find(r => r.method === 'mcpServerStatus/list').args, { threadId: 'memory-thread', serverName: 'harness' })
    assert.equal(f.requests.some(r => r.method === 'turn/start'), true)
    assert.equal(f.processes[0].closed, true)
  }
})

test('catalog errors fail closed with capability context and close the provider', async () => {
  const f = await fixture(async () => { throw new Error('status RPC failed') })
  await assert.rejects(f.run, /Required harness tools unavailable before turn: status RPC failed/)
  assert.equal(f.requests.some(r => r.method === 'turn/start'), false)
  assert.equal(f.processes[0].closed, true)
})

test('cancelling during capability discovery never starts a model turn', async () => {
  const abort = new AbortController(), requested = deferred(), status = deferred()
  const f = await fixture(() => { requested.resolve(); return status.promise }, { signal: abort.signal })
  const running = f.run()
  await Promise.race([requested.promise, running])
  abort.abort()
  status.resolve(ready())
  await assert.rejects(running, { name: 'AbortError' })
  assert.equal(f.requests.some(r => r.method === 'turn/start'), false)
  assert.equal(f.processes[0].closed, true)
})

test('foreground jobs do not require a scoped capability preflight', async () => {
  const f = await fixture(async () => { throw new Error('must not probe') }, { harnessOnly: false })
  await f.run()
  assert.equal(f.requests.some(r => r.method === 'mcpServerStatus/list'), false)
  assert.equal(f.requests.some(r => r.method === 'turn/start'), true)
})
