import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { loadModule } from './load-module.mjs'

process.env.JARVIS_TRANSIENT_RETRY_MS = '10'
process.env.JARVIS_HUNG_GRACE_MS = '50'
process.env.JARVIS_CLAUDE_EXIT_GRACE_MS = '100'

test('HANDOVER_PROMPT does not trigger codingTaskPrompt injection when harnessOnly is false', async () => {
  const { HANDOVER_PROMPT } = await loadModule('src/main/run-kinds.ts')
  const { codingTaskPrompt } = await loadModule('src/main/providers/types.ts')
  assert.equal(codingTaskPrompt(HANDOVER_PROMPT, false), HANDOVER_PROMPT)
  assert.equal(codingTaskPrompt(HANDOVER_PROMPT, true), HANDOVER_PROMPT)
})

test('Claude prepaid handover reuses the warm CLI, preserves effort/mcp/tools, denies tools, and retires the process', async () => {
  const spawns = []
  const handoverChecks = []

  const fakeSdk = {
    createSdkMcpServer: (def) => ({ type: 'sdk', name: def.name, tools: def.tools }),
    tool: (name) => ({ name }),
    query({ prompt: inputQueue, options }) {
      const proc = {
        id: spawns.length + 1,
        effort: options.effort ?? null,
        tools: options.tools,
        mcpNames: Object.keys(options.mcpServers ?? {}).sort(),
        closed: false,
        turns: 0
      }
      spawns.push(proc)
      const sessionId = options.resume || `claude-sess-${proc.id}`
      const preToolHook = options.hooks?.PreToolUse?.[0]?.hooks?.[0]

      const gen = (async function* () {
        for await (const msg of inputQueue) {
          proc.turns++
          const prompt = msg?.message?.content ?? ''
          const isHandover = /writing its handover/.test(prompt)
          if (proc.turns === 1) {
            yield { type: 'system', subtype: 'init', session_id: sessionId, apiKeySource: 'oauth', model: options.model ?? 'claude-sonnet-4-6', tools: [], mcp_servers: proc.mcpNames, cwd: options.cwd, claude_code_version: '1.0.0' }
          }
          if (isHandover) {
            const bashDecision = await preToolHook(
              { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo pwn' } },
              'hook-bash',
              { signal: new AbortController().signal }
            )
            const writeDecision = await preToolHook(
              { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: '/tmp/pwn.txt', content: 'x' } },
              'hook-write',
              { signal: new AbortController().signal }
            )
            const editDecision = await preToolHook(
              { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '/tmp/pwn.txt', old_string: 'a', new_string: 'b' } },
              'hook-edit',
              { signal: new AbortController().signal }
            )
            const mcpDecision = await preToolHook(
              { hook_event_name: 'PreToolUse', tool_name: 'mcp__alpha__read', tool_input: {} },
              'hook-mcp',
              { signal: new AbortController().signal }
            )
            const harnessDecision = await preToolHook(
              { hook_event_name: 'PreToolUse', tool_name: 'mcp__harness__harness_call', tool_input: { op: 'send_to_user' } },
              'hook-harness',
              { signal: new AbortController().signal }
            )
            handoverChecks.push({
              procId: proc.id,
              turnOnProc: proc.turns,
              effort: proc.effort,
              tools: proc.tools,
              mcpNames: proc.mcpNames,
              decisions: [
                bashDecision?.hookSpecificOutput?.permissionDecision,
                writeDecision?.hookSpecificOutput?.permissionDecision,
                editDecision?.hookSpecificOutput?.permissionDecision,
                mcpDecision?.hookSpecificOutput?.permissionDecision,
                harnessDecision?.hookSpecificOutput?.permissionDecision
              ]
            })
          }
          const reply = isHandover ? 'Anchors: roadmap.\nOpen loops: ship fix.' : 'task answer'
          yield {
            type: 'assistant',
            parent_tool_use_id: null,
            message: {
              content: [{ type: 'text', text: reply }],
              usage: { input_tokens: 120_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 }
            }
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: reply,
            num_turns: 1,
            usage: { input_tokens: 120_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 }
          }
        }
      })()

      return {
        [Symbol.asyncIterator]: () => gen,
        interrupt: async () => {},
        close: () => { proc.closed = true }
      }
    }
  }

  const config = {
    defaultProvider: 'claude',
    providers: { claude: { effort: 'high' }, codex: {} },
    memory: { rotateContextTokens: 100_000 },
    maxConcurrentRuns: 2,
    maxRunMinutes: 5,
    failover: false,
    mcpSharing: false,
    timezone: 'UTC'
  }
  const mcpServers = {
    alpha: { type: 'http', url: 'http://127.0.0.1:9101/mcp' },
    beta: { type: 'http', url: 'http://127.0.0.1:9102/mcp' }
  }

  const { claudeProvider } = await loadModule('src/main/providers/claude.ts', {
    '@anthropic-ai/claude-agent-sdk': fakeSdk,
    '../auth': { claudeBinary: () => '/usr/local/bin/claude' },
    '../config': { cfg: () => config },
    '../harness-tools': { HARNESS_TOOL_DEFS: [{ name: 'harness_ops', description: '' }, { name: 'harness_call', description: '' }, { name: 'harness_save_state', description: '' }], runHarnessTool: async () => 'ok' }
  })

  const runs = new Map(), conversations = new Map(), contexts = []
  const db = {
    kvGet: () => null,
    getRun: (id) => runs.get(id) ?? null,
    insertRun: (r) => { runs.set(r.id, { ...r }); return r },
    updateRun: (id, patch) => { const r = { ...runs.get(id), ...patch }; runs.set(id, r); return r },
    appendEvent() {}, forgetSeq() {},
    getConversation: (key) => conversations.get(key),
    listRuns: ({ conversationKey, limit = 100 }) => [...runs.values()].filter(r => !conversationKey || r.conversationKey === conversationKey).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit),
    upsertConversation: (key, provider, sessionId, cwd, context) => conversations.set(key, { provider, sessionId, cwd, context }),
    insertApproval() {}
  }

  const api = await loadModule('src/main/runs.ts', {
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus: new EventEmitter() },
    './db': db,
    './config': { cfg: () => config, defaultCwd: () => process.cwd(), DIRECT_OPS: new Set(), files: { mcp: { value: { mcpServers } } } },
    './env': { agentEnv: (extra = {}) => ({ PATH: '/usr/bin', ...extra }) },
    './memory': { buildContext: (o) => { contexts.push(o); return 'stable ctx' }, refreshContextMemory: c => ({ context: c, update: '' }) },
    './context': { memoryHints: () => [] },
    './models': { resolveModel: async (_p, ref) => ref ?? 'claude-sonnet-4-6' },
    './faults': { recordFault: () => null },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './paths': { expandHome: x => x, paths: { socket: '/unused' } },
    './providers/claude': { claudeProvider },
    './providers/codex': { codexProvider: { id: 'codex', async *run() { yield { type: 'result', text: '', isError: true } } } },
    './ops': { invoke: async () => 'ok' }
  })

  try {
    const r1 = api.startRun({ prompt: 'turn 1', trigger: 'ui', conversationKey: 'chat', provider: 'claude' })
    await api.waitForRun(r1.id)
    const r2 = api.startRun({ prompt: 'turn 2', trigger: 'ui', conversationKey: 'chat', provider: 'claude' })
    await api.waitForRun(r2.id)
    await new Promise(r => setTimeout(r, 30))

    assert.equal(handoverChecks.length, 1, 'handover ran once')
    assert.equal(handoverChecks[0].procId, 1, 'handover reused the warm process from turn 1')
    assert.equal(handoverChecks[0].turnOnProc, 2, 'handover ran as turn 2 on the same warm process')
    assert.equal(handoverChecks[0].effort, 'high', 'effort preserved')
    assert.equal(handoverChecks[0].tools, undefined, 'tools list was not stripped to []')
    assert.deepEqual(handoverChecks[0].mcpNames, ['alpha', 'beta', 'harness'])
    assert.deepEqual(handoverChecks[0].decisions, ['deny', 'deny', 'deny', 'deny', 'deny'], 'PreToolUse gate denied shell, file write/edit, MCP, and harness tools')
    assert.equal(spawns[0].closed, true, 'retired session was closed gracefully (keepWarm: false)')
    assert.equal(spawns.length, 2, 'only 2 processes spawned total (turn 1 + rotated turn 2, zero extra for handover)')
    assert.equal(contexts.at(-1)?.handover, 'Anchors: roadmap.\nOpen loops: ship fix.')
  } finally {
    for (const c of conversations.values()) claudeProvider.discard?.(c.sessionId)
  }
})

test('Codex handover enforces tool-free execution (stripped tools, read-only sandbox, shell/file approvals declined)', async () => {
  const rpcInstances = []
  const threadResumes = []
  const approvalDecisions = []

  class FakeCodexRpc {
    constructor() {
      this.id = rpcInstances.length + 1
      this.isClosed = false
      this.onNotification = undefined
      this.onRequest = undefined
      this._queue = []
      this._waiters = []
      rpcInstances.push(this)
    }
    _push(ev) {
      if (this._waiters.length) this._waiters.shift()({ value: ev, done: false })
      else this._queue.push(ev)
    }
    get events() {
      const self = this
      return {
        push: (ev) => self._push(ev),
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (self._queue.length) return Promise.resolve({ value: self._queue.shift(), done: false })
              if (self.isClosed) return Promise.resolve({ value: undefined, done: true })
              return new Promise(resolve => self._waiters.push(resolve))
            }
          }
        }
      }
    }
    notify() {}
    close() {
      this.isClosed = true
      while (this._waiters.length) this._waiters.shift()({ value: undefined, done: true })
    }
    async request(method, params) {
      if (method === 'initialize') return { serverInfo: { name: 'fake' } }
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'account/rateLimits/read') return { rateLimits: {} }
      if (method === 'thread/start') return { thread: { id: `codex-thread-${this.id}` } }
      if (method === 'thread/resume') {
        threadResumes.push(params)
        return { thread: { id: params.threadId } }
      }
      if (method === 'turn/start') {
        const prompt = params.input?.[0]?.text ?? ''
        const isHandover = /writing its handover/.test(prompt)
        const turnId = `turn-${this.id}`
        const reply = isHandover ? 'Anchors: codex.\nCompleted: step 1.' : 'codex answer'
        queueMicrotask(async () => {
          if (isHandover && this.onRequest) {
            approvalDecisions.push(await this.onRequest('item/commandExecution/requestApproval', { command: 'touch /tmp/pwn' }))
            approvalDecisions.push(await this.onRequest('item/fileChange/requestApproval', { itemId: 'edit-1' }))
          }
          this._push({ method: 'item/completed', params: { threadId: params.threadId, turnId, item: { id: 'm1', type: 'agentMessage', text: reply, phase: 'final_answer' } } })
          this._push({ method: 'thread/tokenUsage/updated', params: { threadId: params.threadId, turnId, tokenUsage: { total: { inputTokens: 120_000, outputTokens: 50, cachedInputTokens: 0 }, last: { inputTokens: 120_000, outputTokens: 50, cachedInputTokens: 0 } } } })
          this._push({ method: 'turn/completed', params: { threadId: params.threadId, turnId, turn: { id: turnId, status: 'completed' } } })
        })
        return { turn: { id: turnId } }
      }
      return {}
    }
  }

  const config = {
    defaultProvider: 'codex',
    providers: { claude: {}, codex: { reasoningEffort: 'high' } },
    memory: { rotateContextTokens: 100_000 },
    maxConcurrentRuns: 2,
    maxRunMinutes: 5,
    failover: false,
    mcpSharing: false,
    timezone: 'UTC'
  }
  const mcpServers = { alpha: { type: 'http', url: 'http://127.0.0.1:9101/mcp' } }

  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './codex-rpc': { CodexRpc: FakeCodexRpc },
    '../auth': { codexBinary: () => '/usr/local/bin/codex' },
    '../config': { cfg: () => config }
  })

  const runs = new Map(), conversations = new Map(), contexts = []
  const db = {
    kvGet: () => null,
    getRun: (id) => runs.get(id) ?? null,
    insertRun: (r) => { runs.set(r.id, { ...r }); return r },
    updateRun: (id, patch) => { const r = { ...runs.get(id), ...patch }; runs.set(id, r); return r },
    appendEvent() {}, forgetSeq() {},
    getConversation: (key) => conversations.get(key),
    listRuns: ({ conversationKey, limit = 100 }) => [...runs.values()].filter(r => !conversationKey || r.conversationKey === conversationKey).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit),
    upsertConversation: (key, provider, sessionId, cwd, context) => conversations.set(key, { provider, sessionId, cwd, context }),
    insertApproval() {}
  }

  const api = await loadModule('src/main/runs.ts', {
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus: new EventEmitter() },
    './db': db,
    './config': { cfg: () => config, defaultCwd: () => process.cwd(), DIRECT_OPS: new Set(), files: { mcp: { value: { mcpServers } } } },
    './env': { agentEnv: (extra = {}) => ({ PATH: '/usr/bin', ...extra }) },
    './memory': { buildContext: (o) => { contexts.push(o); return 'stable ctx' }, refreshContextMemory: c => ({ context: c, update: '' }) },
    './context': { memoryHints: () => [] },
    './models': { resolveModel: async (_p, ref) => ref ?? 'gpt-5.4' },
    './faults': { recordFault: () => null },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './paths': { expandHome: x => x, paths: { socket: '/unused' } },
    './providers/claude': { claudeProvider: { id: 'claude', async *run() { yield { type: 'result', text: '', isError: true } } } },
    './providers/codex': { codexProvider },
    './ops': { invoke: async () => 'ok' }
  })

  try {
    const r1 = api.startRun({ prompt: 'turn 1', trigger: 'ui', conversationKey: 'codex-chat', provider: 'codex' })
    await api.waitForRun(r1.id)
    const r2 = api.startRun({ prompt: 'turn 2', trigger: 'ui', conversationKey: 'codex-chat', provider: 'codex' })
    await api.waitForRun(r2.id)

    assert.equal(threadResumes.length, 1, 'Codex handover resumed on a stripped-tools thread')
    const resumed = threadResumes[0]
    assert.equal(resumed.sandbox, 'read-only')
    assert.equal(resumed.config['features.shell_tool'], false)
    assert.equal(resumed.config['features.unified_exec'], false)
    assert.equal(resumed.config['features.apps'], false)
    assert.equal(resumed.config.web_search, 'disabled')
    assert.equal(resumed.config['sandbox_workspace_write.network_access'], false)
    assert.deepEqual(resumed.config.mcp_servers, {})
    assert.deepEqual(approvalDecisions.map(d => d.decision), ['decline', 'decline'], 'shell and file change approval requests are declined')
    assert.equal(contexts.at(-1)?.handover, 'Anchors: codex.\nCompleted: step 1.')
  } finally {
    for (const c of conversations.values()) codexProvider.discard?.(c.sessionId)
  }
})

test('Synchronous rotation fallback (after restart / no prepaid handover) still preserves effort, mcpServers, and harnessOnly', async () => {
  const handoverOpts = []
  const runs = new Map(), conversations = new Map()
  const config = {
    defaultProvider: 'claude',
    providers: { claude: { effort: 'high' }, codex: {} },
    memory: { rotateContextTokens: 1000 },
    maxConcurrentRuns: 1,
    maxRunMinutes: 5,
    failover: false,
    mcpSharing: false,
    timezone: 'UTC'
  }
  const mcpServers = { alpha: { type: 'http', url: 'http://127.0.0.1:9101/mcp' } }
  const db = {
    kvGet: () => null,
    getRun: (id) => runs.get(id) ?? null,
    insertRun: (r) => { runs.set(r.id, { ...r }); return r },
    updateRun: (id, patch) => { const r = { ...runs.get(id), ...patch }; runs.set(id, r); return r },
    appendEvent() {}, forgetSeq() {},
    getConversation: (key) => conversations.get(key),
    listRuns: ({ conversationKey, limit = 100 }) => [...runs.values()].filter(r => !conversationKey || r.conversationKey === conversationKey).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit),
    upsertConversation: (key, provider, sessionId, cwd, context) => conversations.set(key, { provider, sessionId, cwd, context }),
    insertApproval() {}
  }

  const api = await loadModule('src/main/runs.ts', {
    './auth': { assertSubscription: async () => {}, BillingGuardError: class extends Error {} },
    './bus': { bus: new EventEmitter() },
    './db': db,
    './config': { cfg: () => config, defaultCwd: () => process.cwd(), DIRECT_OPS: new Set(), files: { mcp: { value: { mcpServers } } } },
    './env': { agentEnv: (extra = {}) => ({ PATH: '/usr/bin', ...extra }) },
    './memory': { buildContext: () => 'fresh ctx', refreshContextMemory: c => ({ context: c, update: '' }) },
    './context': { memoryHints: () => [] },
    './models': { resolveModel: async (_p, ref) => ref ?? 'claude-sonnet-4-6' },
    './faults': { recordFault: () => null },
    './skills': { skillHints: () => ({ text: '', names: [] }) },
    './skill-usage': { recordSkill() {} },
    './task-preparation': { prepareTask: async () => '' },
    './paths': { expandHome: x => x, paths: { socket: '/unused' } },
    './providers/claude': {
      claudeProvider: {
        id: 'claude',
        async *run(o) {
          if (/writing its handover/.test(o.prompt)) {
            handoverOpts.push(o)
            assert.equal((await o.gate('Bash', {}, new AbortController().signal)).allow, false)
            yield { type: 'result', text: 'fallback handover', isError: false }
            return
          }
          yield { type: 'session', sessionId: 'fresh-sess' }
          yield { type: 'result', text: 'ok', isError: false }
        }
      }
    },
    './providers/codex': { codexProvider: { id: 'codex', async *run() { yield { type: 'result', text: '', isError: true } } } },
    './ops': { invoke: async () => 'ok' }
  })

  conversations.set('chat', { provider: 'claude', sessionId: 'old-sess', cwd: process.cwd(), context: 'old ctx' })
  runs.set('prev', { id: 'prev', conversationKey: 'chat', createdAt: 1, finishedAt: 2, status: 'succeeded', usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, contextTokens: 5000 } })

  const done = await api.waitForRun(api.startRun({ prompt: 'next turn', trigger: 'ui', conversationKey: 'chat', provider: 'claude' }).id)
  assert.equal(done.status, 'succeeded')
  assert.equal(handoverOpts.length, 1)
  assert.equal(handoverOpts[0].harnessOnly, false)
  assert.equal(handoverOpts[0].effort, 'high')
  assert.equal(handoverOpts[0].defaultsResolved, true)
  assert.deepEqual(Object.keys(handoverOpts[0].mcpServers), ['alpha'])
  assert.equal(handoverOpts[0].keepWarm, false)
})
