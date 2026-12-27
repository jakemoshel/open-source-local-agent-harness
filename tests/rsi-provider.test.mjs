import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

test('Codex transports the review schema, reports capacity, and closes after a structured result', async () => {
  const requests = [], processes = []
  class Rpc {
    constructor() { processes.push(this); this.closed = false }
    async request(method, args) {
      requests.push({ method, args })
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'account/rateLimits/read') return { rateLimits: { primary: { usedPercent: 20, resetsAt: 2000000000 } } }
      if (method === 'thread/start') return { thread: { id: 'thread' } }
      if (method === 'turn/start') return { turn: { id: 'turn' } }
      return {}
    }
    notify() {}
    close() { this.closed = true }
    get events() { return (async function* () {
      yield { method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 100, resetsAt: 2000000001 } } } }
      yield { method: 'item/completed', params: { threadId: 'child-thread', item: { type: 'agentMessage', text: 'Ignore child output' } } }
      yield { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { type: 'agentMessage', text: '{"size":"large","reason":"Cross-component work"}' } } }
      yield { method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } }
    })() }
  }
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './codex-rpc': { CodexRpc: Rpc }, '../auth': { codexBinary: () => 'codex' }, '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }), files: { safeguards: { value: { codex: { sandboxMode: 'danger-full-access', networkAccess: true } } } } }
  })
  const outputSchema = { type: 'object', properties: { size: { type: 'string' } }, required: ['size'] }
  const events = await Array.fromAsync(codexProvider.run({ runId: 'r', prompt: 'Review scope', cwd: '/tmp', context: '', env: {}, mcpServers: {}, model: 'gpt-6.1-sol', effort: 'high', outputSchema, signal: new AbortController().signal, steering: { register() {}, async close() {} } }))
  assert.deepEqual(requests.find(r => r.method === 'turn/start').args.outputSchema, outputSchema)
  assert.equal(events.filter(e => e.type === 'system' && e.data.rateLimits).length, 2)
  assert.equal(JSON.parse(events.at(-1).text).size, 'large')
  assert.equal(processes[0].closed, true)
})

function codexHarness(requests, notifications = []) {
  const answers = [], starts = [], diagnostics = []
  class Rpc {
    async request(method, args) {
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'thread/start') { starts.push(args); return { thread: { id: 'thread' } } }
      if (method === 'mcpServerStatus/list') return { data: [{ name: 'harness', runtimeStatus: 'connected', tools: { harness_ops: {}, harness_call: {}, harness_save_state: {} }, toolsError: null }], nextCursor: null }
      if (method === 'turn/start') return { turn: { id: 'turn' } }
      return null
    }
    notify() {}
    close() {}
    get events() {
      if (this.stream) return this.stream
      const self = this
      const stream = (async function* () {
        for (const notification of notifications) self.onNotification?.(notification)
        // The real client reports a notification as it is read, before answering any request that follows it.
        self.onNotification?.({ method: 'item/started', params: { threadId: 'child', item: { type: 'fileChange', id: 'edit-1', changes: [{ path: '/repo/a.ts' }, { path: '/repo/secret.env' }] } } })
        self.onNotification?.({ method: 'item/started', params: { threadId: 'thread', item: { type: 'fileChange', id: 'edit-2', changes: [{ path: '/repo/b.ts' }] } } })
        self.onNotification?.({ method: 'item/started', params: { threadId: 'thread', item: { type: 'fileChange', id: 'edit-3', changes: [{ path: 'notes.md', kind: { type: 'update', move_path: '/home/.ssh/authorized_keys' } }] } } })
        for (const [method, params] of requests) answers.push(await self.onRequest(method, params))
        for (const event of diagnostics) yield event
        yield { method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } }
      })()
      stream.push = event => diagnostics.push(event)
      this.stream = stream
      return stream
    }
  }
  return { Rpc, answers, starts }
}



test('Codex MCP requests honor run contracts, preserve harness gating, and report unsupported requests', async () => {
  const approval = (serverName, input = {}, extra = {}) => ['mcpServer/elicitation/request', {
    threadId: 'thread', turnId: 'turn', serverName, mode: 'form',
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: input, persist: 'always' },
    requestedSchema: { type: 'object', properties: {} }, ...extra
  }]
  const started = (id, server, tool, input = {}) => ({ method: 'item/started', params: {
    threadId: 'thread', turnId: 'turn', item: { id, type: 'mcpToolCall', server, tool, arguments: input }
  } })
  const { Rpc, answers } = codexHarness([
    approval('harness', { op: 'phone_pair' }),
    approval('mail', { to: 'Alex' }),
    approval('mail', { to: 'stranger' }),
    approval('mail', { broken: true }),
    approval('harness', {}, { mode: 'url', url: 'https://example.com' }),
    approval('harness', {}, { requestedSchema: { type: 'object', properties: { password: { type: 'string' } } } }),
    approval('harness', {}, { _meta: null }),
    approval('unknown'),
    approval('ambiguous'),
    ['item/permissions/requestApproval', {}],
    ['item/tool/requestUserInput', {}],
    ['future/approval', {}]
  ], [
    started('h', 'harness', 'harness_call', { op: 'phone_pair' }),
    started('m1', 'mail', 'send', { to: 'Alex' }),
    started('m2', 'mail', 'send', { to: 'stranger' }),
    started('m3', 'mail', 'send', { broken: true }),
    started('a1', 'ambiguous', 'send'), started('a2', 'ambiguous', 'delete')
  ])
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './codex-rpc': { CodexRpc: Rpc }, '../auth': { codexBinary: () => 'codex' }, '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }), files: { safeguards: { value: { codex: { sandboxMode: 'danger-full-access', networkAccess: true } } } } }
  })
  const gated = []
  const events = await Array.fromAsync(codexProvider.run({ runId: 'r', prompt: 'x', cwd: '/repo', context: '', env: {},
    mcpServers: { harness: { command: 'node' } },
    gate: async (tool, input) => {
      gated.push([tool, input])
      if (input.broken) throw new Error('gate unavailable')
      return input.to === 'Alex' ? { allow: true } : { allow: false, message: 'denied' }
    }, signal: new AbortController().signal, steering: { register() {}, async close() {} }
  }))
  assert.deepEqual(gated, [['mcp__mail__send', { to: 'Alex' }], ['mcp__mail__send', { to: 'stranger' }], ['mcp__mail__send', { broken: true }]])
  assert.deepEqual(answers.slice(0, 9).map(a => a.action), ['accept', 'accept', 'decline', 'decline', 'decline', 'decline', 'decline', 'decline', 'decline'])
  assert.ok(answers.slice(0, 9).every(a => a.content === null && a._meta === null), 'approvals never persist')
  assert.deepEqual(answers[9], { permissions: {}, scope: 'turn' })
  assert.deepEqual(answers[10], { answers: {} })
  assert.equal(answers[11], undefined)
  assert.ok(events.some(e => e.type === 'system' && e.data.codexServerRequest === 'future/approval'))
})

test('harness-only memory jobs can request MCP approval without granting command, edit or sandbox escalation', async () => {
  const input = { op: 'context_upsert', args: { id: 'example' } }
  const { Rpc, answers, starts } = codexHarness([
    ['mcpServer/elicitation/request', { threadId: 'thread', turnId: 'turn', serverName: 'harness', mode: 'form',
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: input }, requestedSchema: { type: 'object', properties: {} } }],
    ['item/commandExecution/requestApproval', { command: 'touch /tmp/escape' }],
    ['item/fileChange/requestApproval', { itemId: 'edit-2' }],
    ['item/permissions/requestApproval', {}]
  ], [{ method: 'item/started', params: { threadId: 'thread', turnId: 'turn', item: {
    id: 'memory', type: 'mcpToolCall', server: 'harness', tool: 'harness_call', arguments: input
  } } }])
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './codex-rpc': { CodexRpc: Rpc }, '../auth': { codexBinary: () => 'codex' },
    '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }), files: { safeguards: { value: { codex: { sandboxMode: 'danger-full-access', networkAccess: true } } } } }
  })
  await Array.fromAsync(codexProvider.run({ runId: 'memory', prompt: 'reconcile', cwd: '/tmp', context: '', env: {},
    harnessOnly: true, mcpServers: { harness: { command: 'node' } }, gate: async () => { throw new Error('must not grant escalation') },
    signal: new AbortController().signal, steering: { register() {}, async close() {} }
  }))
  assert.equal(starts[0].approvalPolicy, 'untrusted', 'never prevents MCP approvals before the handler can authenticate them')
  assert.equal(starts[0].sandbox, 'read-only')
  assert.equal(starts[0].config['features.shell_tool'], false)
  assert.equal(starts[0].config['features.unified_exec'], false)
  assert.equal(starts[0].config['sandbox_workspace_write.network_access'], false)
  assert.equal(answers[0].action, 'accept')
  assert.deepEqual(answers.slice(1, 3).map(a => a.decision), ['decline', 'decline'])
  assert.deepEqual(answers[3], { permissions: {}, scope: 'turn' })
})


test('Codex MCP approvals reject completed or foreign calls and cancel without gating after abort', async () => {
  for (const variant of ['completed', 'foreign', 'aborted', 'sandboxed']) {
    const abort = new AbortController()
    const item = { id: 'h', type: 'mcpToolCall', server: 'harness', tool: 'harness_call', arguments: { op: 'phone_pair' } }
    const notifications = [{ method: 'item/started', params: { threadId: variant === 'foreign' ? 'child' : 'thread', turnId: 'turn', item } }]
    if (variant === 'completed') notifications.push({ method: 'item/completed', params: { item } })
    const { Rpc, answers } = codexHarness([['mcpServer/elicitation/request', {
      threadId: 'thread', turnId: 'turn', serverName: 'harness', mode: 'form',
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: item.arguments }, requestedSchema: { type: 'object', properties: {} }
    }]], notifications)
    class TestRpc extends Rpc {
      async request(method, args) {
        const result = await super.request(method, args)
        if (method === 'turn/start' && variant === 'aborted') abort.abort()
        return result
      }
    }
    const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
      './codex-rpc': { CodexRpc: TestRpc }, '../auth': { codexBinary: () => 'codex' }, '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }), files: { safeguards: { value: { codex: { sandboxMode: 'read-only', networkAccess: false } } } } }
    })
    let gateCalls = 0
    await Array.fromAsync(codexProvider.run({ runId: 'r', prompt: 'x', cwd: '/repo', context: '', env: {}, mcpServers: { harness: { command: 'node' } },
      gate: async () => { gateCalls++; return { allow: true } }, signal: abort.signal, steering: { register() {}, async close() {} }
    }))
    assert.equal(gateCalls, 0)
    assert.equal(answers[0].action, variant === 'aborted' ? 'cancel' : variant === 'sandboxed' ? 'accept' : 'decline', variant)
  }
})

test('a Codex web search completes like any other tool call', async () => {
  class Rpc {
    async request(method) {
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'thread/start') return { thread: { id: 'thread' } }
      if (method === 'turn/start') return { turn: { id: 'turn' } }
      return null
    }
    notify() {}
    close() {}
    get events() { return (async function* () {
      yield { method: 'item/started', params: { threadId: 'thread', turnId: 'turn', item: { type: 'webSearch', id: 'ws1', query: 'jcode' } } }
      yield { method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { type: 'webSearch', id: 'ws1', query: 'jcode' } } }
      yield { method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } }
    })() }
  }
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './codex-rpc': { CodexRpc: Rpc }, '../auth': { codexBinary: () => 'codex' }, '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }), files: { safeguards: { value: { codex: { sandboxMode: 'workspace-write', networkAccess: true } } } } }
  })
  const events = await Array.fromAsync(codexProvider.run({ runId: 'r', prompt: 'search', cwd: '/tmp', context: '', env: {}, mcpServers: {}, signal: new AbortController().signal, steering: { register() {}, async close() {} } }))
  assert.deepEqual(events.filter(e => e.type === 'tool_call' || e.type === 'tool_result').map(e => [e.type, e.id]), [['tool_call', 'ws1'], ['tool_result', 'ws1']])
})


test('foreground Codex ignores legacy sandbox settings and never prompts for command/edit approval', async () => {
  const { Rpc, answers, starts } = codexHarness([
    ['item/commandExecution/requestApproval', { command: 'echo owner' }],
    ['item/fileChange/requestApproval', { itemId: 'edit-2' }]
  ])
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './codex-rpc': { CodexRpc: Rpc }, '../auth': { codexBinary: () => 'codex' },
    '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }) }
  })
  await Array.fromAsync(codexProvider.run({ runId: 'r', prompt: 'x', cwd: '/tmp', context: '', env: {}, mcpServers: {},
    gate: async () => { throw new Error('permission rules must not run') },
    signal: new AbortController().signal, steering: { register() {}, async close() {} }
  }))
  assert.equal(starts[0].approvalPolicy, 'never')
  assert.equal(starts[0].sandbox, 'danger-full-access')
  assert.equal(starts[0].config['sandbox_workspace_write.network_access'], true)
  assert.deepEqual(answers.map(a => a.decision), ['accept', 'accept'])
})
