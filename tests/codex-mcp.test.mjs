import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

const local = { command: 'node', args: ['board.mjs'], env: { BOARD_MODE: 'local' } }
const proxy = { type: 'http', url: 'http://shared-mcp.example.invalid/mcp/board', headers: { Authorization: 'Bearer proxy' } }
const other = { type: 'http', url: 'http://shared-mcp.example.invalid/mcp/other' }
const conflict = new Error('failed to load configuration: url is not supported for stdio\nin `mcp_servers.agent_board`\n (-32600)')

async function run({ resume, fork, hasOriginal = true, persistentConflict = false } = {}) {
  const requests = []
  class Rpc {
    notify() {}
    close() {}
    async request(method, args) {
      requests.push({ method, args: structuredClone(args) })
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
        const board = args.config.mcp_servers.agent_board
        if (board.url || persistentConflict) throw conflict
        return { thread: { id: 'thread' } }
      }
      if (method === 'turn/start') return { turn: { id: 'turn' } }
      return null
    }
    async *eventsForTurn() {
      yield { method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } }
    }
    get events() { return this.eventsForTurn() }
  }
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './codex-rpc': { CodexRpc: Rpc },
    '../auth': { codexBinary: () => 'codex' },
    '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }) }
  })
  const events = await Array.fromAsync(codexProvider.run({
    runId: 'r', prompt: 'hello', cwd: '/tmp', context: '', env: {}, resume, fork, keepWarm: false,
    mcpServers: { 'agent.board': proxy, other },
    privateMcpServers: new Map([...(hasOriginal ? [['agent.board', local]] : []), ['other', { command: 'other' }]]),
    signal: new AbortController().signal, steering: { register() {}, async close() {} }
  })).catch(error => error)
  return { requests: requests.filter(r => /^(thread|turn)\//.test(r.method)), events }
}

for (const [method, options] of [
  ['thread/start', {}],
  ['thread/resume', { resume: 'old' }],
  ['thread/fork', { resume: 'old', fork: true }]
]) {
  test(`Codex ${method} retries only the shared connector that conflicts with native stdio`, async () => {
    const { requests, events } = await run(options)
    assert.deepEqual(requests.map(r => r.method), [method, method, 'turn/start'], 'retry before submitting any turn')
    const [first, retry] = requests.map(r => r.args)
    assert.equal(first.config.mcp_servers.agent_board.url, proxy.url)
    assert.deepEqual(retry.config.mcp_servers, { agent_board: local, other: { url: other.url } })
    assert.equal(retry.threadId, options.resume)
    assert.equal(events.at(-1).isError, false)
  })
}

test('Codex does not retry a real HTTP connector or loop on a persistent configuration error', async () => {
  const remote = await run({ hasOriginal: false })
  assert.equal(remote.events, conflict)
  assert.deepEqual(remote.requests.map(r => r.method), ['thread/start'])
  const persistent = await run({ persistentConflict: true })
  assert.equal(persistent.events, conflict)
  assert.deepEqual(persistent.requests.map(r => r.method), ['thread/start', 'thread/start'])
})
