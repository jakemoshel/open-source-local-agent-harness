import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

/** A stand-in Claude Code process in streaming-input mode: answers each pushed message until its input ends or it is killed. */
class FakeProcess {
  constructor(prompt, options, id) {
    Object.assign(this, { options, sessionId: options.resume ?? `S${id}`, prompts: [], modelUpdates: [], flagUpdates: [], out: [], waiters: [], done: false, closed: false })
    void this.pump(prompt)
  }
  async setModel(model) { this.modelUpdates.push(model) }
  async applyFlagSettings(settings) { this.flagUpdates.push(settings) }
  emit(value) { const w = this.waiters.shift(); if (w) w({ value, done: false }); else this.out.push(value) }
  kill() { this.done = true; for (const w of this.waiters.splice(0)) w({ value: undefined, done: true }) }
  next() {
    if (this.out.length) return Promise.resolve({ value: this.out.shift(), done: false })
    if (this.done) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve) => this.waiters.push(resolve))
  }
  [Symbol.asyncIterator]() { return this }
  close() { this.closed = true; this.killedBeforeExit ||= !this.exited; this.kill() }
  interrupt() { this.interrupted = true; this.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['interrupted'], usage: { input_tokens: 0, output_tokens: 0 }, num_turns: 1, session_id: this.sessionId }) }
  async pump(prompt) {
    let first = true
    for await (const m of prompt) {
      if (this.done) return
      const text = m.message.content
      this.prompts.push(text)
      if (first) this.emit({ type: 'system', subtype: 'init', apiKeySource: 'oauth', session_id: this.sessionId, model: 'm', tools: [], mcp_servers: [], cwd: '/', claude_code_version: 'test' })
      first = false
      await this.onTurn?.(m)
      this.emit({ type: 'assistant', session_id: this.sessionId, message: { content: [{ type: 'text', text: `echo ${text}` }] } })
      this.emit({ type: 'result', subtype: 'success', is_error: false, result: `echo ${text}`, ...(this.options.outputFormat ? { structured_output: { size: 'small', reason: 'Local fault' } } : {}), usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1, user_message_uuids: [m.uuid], session_id: this.sessionId })
    }
    // Input ended: the CLI exits by itself, as the real one does in streaming-input mode.
    this.exited = true
    this.kill()
  }
}

async function provider(config = {}) {
  const procs = []
  const harnessCalls = []
  const mod = await loadModule('src/main/providers/claude.ts', {
    '@anthropic-ai/claude-agent-sdk': {
      query: ({ prompt, options }) => { const p = new FakeProcess(prompt, options, procs.length + 1); procs.push(p); return p },
      createSdkMcpServer: (s) => s, tool: (name, description, schema, handler) => ({ name, handler })
    },
    '../auth': { claudeBinary: () => '/unused' },
    '../config': { cfg: () => ({ providers: { claude: {} }, timezone: 'UTC', ...config }), files: { safeguards: { value: { approvalTimeoutSec: 1 } } } },
    '../harness-tools': { HARNESS_TOOL_DEFS: [{ name: 'ops' }, { name: 'call' }, { name: 'save_state' }], runHarnessTool: async (...args) => { harnessCalls.push(args); return 'ok' } }
  })
  const steering = () => ({ register() {}, async close() {} })
  // The process is closed in the background once it has exited, so the reply never waits on it.
  const run = async (o) => {
    const events = await Array.fromAsync(mod.claudeProvider.run({
      runId: 'r', cwd: process.cwd(), context: 'ctx', env: {}, mcpServers: {}, gate: async () => ({ allow: true }),
      signal: new AbortController().signal, steering: steering(), ...o
    }))
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    return events
  }
  return { ...mod, procs, run, harnessCalls }
}

const sessionOf = (events) => events.find((e) => e.type === 'session').sessionId

test('captured CLI-default effort does not adopt current Settings, while uncaptured calls still do', async () => {
  const p = await provider({ providers: { claude: { effort: 'high' } } })
  await p.run({ prompt: 'captured', defaultsResolved: true })
  assert.equal(p.procs[0].options.effort, undefined)
  await p.run({ prompt: 'uncaptured' })
  assert.equal(p.procs[1].options.effort, 'high')
  await p.run({ prompt: 'explicit', defaultsResolved: true, effort: 'low' })
  assert.equal(p.procs[2].options.effort, 'low')
})

test('resumed jobs reuse the process and bind tools and hooks to their own run', async () => {
  const p = await provider()
  const first = await p.run({ prompt: 'one', runId: 'old' })
  const options = p.procs[0].options
  let decision
  p.procs[0].onTurn = async () => {
    await options.mcpServers.harness.tools[1].handler({ op: 'test' })
    decision = await options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: 'PreToolUse', tool_name: 'test' }, '', { signal: new AbortController().signal })
  }
  const second = await p.run({ prompt: 'two', runId: 'new', resume: sessionOf(first), gate: async () => ({ allow: false, message: 'new gate' }) })
  assert.equal(p.procs.length, 1)
  assert.equal(p.procs[0].closed, false)
  assert.equal(second.at(-1).text, 'echo two')
  assert.ok(second.some(e => e.type === 'system' && e.data.warmSession))
  assert.deepEqual(p.procs[0].prompts, ['one', 'two'])
  assert.equal(p.harnessCalls[0][2], 'new')
  assert.equal(decision.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(decision.hookSpecificOutput.permissionDecisionReason, 'new gate')
  const parked = await options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: 'PreToolUse', tool_name: 'test' }, '', { signal: new AbortController().signal })
  assert.equal(parked.hookSpecificOutput.permissionDecision, 'deny', 'a parked session cannot run tools')
  p.claudeProvider.discard(sessionOf(second))
})

test('keepWarm false retires the same process gracefully after a handover', async () => {
  const p = await provider()
  const first = await p.run({ prompt: 'one' })
  await p.run({ prompt: 'handover', resume: sessionOf(first), keepWarm: false })
  assert.equal(p.procs.length, 1)
  assert.equal(p.procs[0].closed, true)
  assert.equal(p.procs[0].killedBeforeExit, false)
  await p.run({ prompt: 'fresh', resume: sessionOf(first) })
  assert.equal(p.procs.length, 2)
  p.claudeProvider.discard(sessionOf(first))
})

for (const changed of [{ cwd: '/different' }, { mcpServers: { research: { url: 'https://example.com/new' } } }, { env: { OTHER: 'new' } }]) {
  test(`a changed process setting respawns: ${Object.keys(changed)[0]}`, async () => {
    const p = await provider()
    const first = await p.run({ prompt: 'one' })
    await p.run({ prompt: 'two', resume: sessionOf(first), ...changed })
    assert.equal(p.procs.length, 2)
    assert.equal(p.procs[0].closed, true)
    assert.equal(p.procs[0].killedBeforeExit, false)
    p.claudeProvider.discard(sessionOf(first))
  })
}

test('model and effort changes reuse the warm process via SDK control requests', async () => {
  const p = await provider()
  const first = await p.run({ prompt: 'normal', model: 'claude-sonnet-4-6', effort: 'high', defaultsResolved: true })
  const sid = sessionOf(first)
  // Casual turn: effort high -> low
  const second = await p.run({ prompt: 'thanks', model: 'claude-sonnet-4-6', effort: 'low', defaultsResolved: true, resume: sid })
  // Model switch + effort back to high
  const third = await p.run({ prompt: 'deep dive', model: 'claude-opus-4-6', effort: 'high', defaultsResolved: true, resume: sid })
  // Reset effort to CLI default (undefined -> effortLevel: null)
  const fourth = await p.run({ prompt: 'default effort', model: 'claude-opus-4-6', effort: undefined, defaultsResolved: true, resume: sid })
  assert.equal(p.procs.length, 1)
  assert.equal(p.procs[0].closed, false)
  assert.ok(second.some(e => e.type === 'system' && e.data.warmSession))
  assert.ok(third.some(e => e.type === 'system' && e.data.warmSession))
  assert.ok(fourth.some(e => e.type === 'system' && e.data.warmSession))
  assert.deepEqual(p.procs[0].modelUpdates, ['claude-opus-4-6'])
  assert.deepEqual(p.procs[0].flagUpdates, [{ effortLevel: 'low' }, { effortLevel: 'high' }, { effortLevel: null }])
  p.claudeProvider.discard(sid)
})

test('clearing model or effort to default respawns when project settings are loaded', async () => {
  const p = await provider({ providers: { claude: { loadProjectSettings: true } } })
  const first = await p.run({ prompt: 'explicit', model: 'claude-opus-4-6', effort: 'high', defaultsResolved: true })
  const sid = sessionOf(first)
  // Explicit switch still reuses warm process
  await p.run({ prompt: 'casual', model: 'claude-sonnet-4-6', effort: 'low', defaultsResolved: true, resume: sid })
  assert.equal(p.procs.length, 1)
  // Clearing effort to default respawns so project settings.effortLevel applies
  await p.run({ prompt: 'default effort', model: 'claude-sonnet-4-6', effort: undefined, defaultsResolved: true, resume: sid })
  assert.equal(p.procs.length, 2)
  assert.equal(p.procs[0].closed, true)
  // Clearing model to default respawns so project settings.model applies
  await p.run({ prompt: 'default model', model: undefined, effort: undefined, defaultsResolved: true, resume: sid })
  assert.equal(p.procs.length, 3)
  assert.equal(p.procs[1].closed, true)
  p.claudeProvider.discard(sid)
})

test('model/effort control failure or missing SDK method falls back to a cold respawn', async () => {
  const p = await provider()
  const first = await p.run({ prompt: 'one', model: 'claude-sonnet-4-6', effort: 'high', defaultsResolved: true })
  const sid = sessionOf(first)
  p.procs[0].applyFlagSettings = async () => { throw new Error('unsupported') }
  await p.run({ prompt: 'two', model: 'claude-sonnet-4-6', effort: 'low', defaultsResolved: true, resume: sid })
  assert.equal(p.procs.length, 2)
  assert.equal(p.procs[0].closed, true)
  assert.equal(p.procs[0].killedBeforeExit, false)
  assert.equal(p.procs[1].options.effort, 'low')

  // Missing setModel method on the second process also falls back cleanly
  p.procs[1].setModel = undefined
  await p.run({ prompt: 'three', model: 'claude-opus-4-6', effort: 'low', defaultsResolved: true, resume: sid })
  assert.equal(p.procs.length, 3)
  assert.equal(p.procs[1].closed, true)
  assert.equal(p.procs[2].options.model, 'claude-opus-4-6')
  p.claudeProvider.discard(sid)
})

test('a hung control request times out and falls back to a cold respawn', async () => {
  const prev = process.env.JARVIS_CLAUDE_CONTROL_TIMEOUT_MS
  process.env.JARVIS_CLAUDE_CONTROL_TIMEOUT_MS = '30'
  try {
    const p = await provider()
    const first = await p.run({ prompt: 'one', model: 'claude-sonnet-4-6', effort: 'high', defaultsResolved: true })
    const sid = sessionOf(first)
    p.procs[0].setModel = () => new Promise(() => {})
    await p.run({ prompt: 'two', model: 'claude-opus-4-6', effort: 'high', defaultsResolved: true, resume: sid })
    assert.equal(p.procs.length, 2)
    assert.equal(p.procs[0].closed, true)
    assert.equal(p.procs[1].options.model, 'claude-opus-4-6')
    p.claudeProvider.discard(sid)
  } finally {
    if (prev === undefined) delete process.env.JARVIS_CLAUDE_CONTROL_TIMEOUT_MS
    else process.env.JARVIS_CLAUDE_CONTROL_TIMEOUT_MS = prev
  }
})

test('harnessOnly runs do not occupy warm pool slots and dead entries are evicted before live chats', async () => {
  const p = await provider()
  const chats = []
  for (let i = 0; i < 6; i++) {
    chats.push(sessionOf(await p.run({ prompt: `chat-${i}` })))
  }
  // Interleave harnessOnly reflections without keepWarm: false — they must close and never evict chats.
  for (let i = 0; i < 4; i++) {
    await p.run({ prompt: `reflect-${i}`, harnessOnly: true })
  }
  for (let i = 6; i < 10; i++) assert.equal(p.procs[i].closed, true, 'harnessOnly process closes immediately')
  for (let i = 0; i < 6; i++) assert.equal(p.procs[i].closed, false, `chat ${i} stays warm`)

  // Kill chat 3 while parked; adding a 7th chat must evict the dead slot instead of oldest live chat 0.
  p.procs[3].kill()
  await new Promise(r => setImmediate(r))
  const chat7 = sessionOf(await p.run({ prompt: 'chat-7' }))
  assert.equal(p.procs[0].closed, false, 'oldest live chat survives when a dead entry is evicted first')

  const reused = await p.run({ prompt: 'back to chat 0', resume: chats[0], effort: 'low', defaultsResolved: true })
  assert.ok(reused.some(e => e.type === 'system' && e.data.warmSession))
  for (const sid of [...chats, chat7]) p.claudeProvider.discard(sid)
})

test('changing an MCP endpoint under the same name invalidates a warm process', async () => {
  const p = await provider()
  const first = await p.run({ prompt: 'one', mcpServers: { research: { url: 'https://example.com/old' } } })
  await p.run({ prompt: 'two', resume: sessionOf(first), mcpServers: { research: { url: 'https://example.com/new' } } })
  assert.equal(p.procs.length, 2)
  assert.equal(p.procs[0].closed, true)
  p.claudeProvider.discard(sessionOf(first))
})

test('a dead parked process is replaced on the next turn', async () => {
  const p = await provider()
  const first = await p.run({ prompt: 'one' })
  p.procs[0].kill()
  await new Promise(r => setImmediate(r))
  await p.run({ prompt: 'two', resume: sessionOf(first) })
  assert.equal(p.procs.length, 2)
  p.claudeProvider.discard(sessionOf(first))
})

test('cancelling mid-turn interrupts the turn before any kill', async () => {
  const p = await provider()
  const abort = new AbortController()
  const gen = p.claudeProvider.run({ runId: 'r', prompt: 'long', cwd: process.cwd(), context: 'ctx', env: {}, mcpServers: {}, gate: async () => ({ allow: true }), signal: abort.signal, steering: { register() {}, async close() {} } })
  const first = await gen.next()
  assert.equal(first.value.type, 'session')
  abort.abort()
  const rest = []
  for await (const ev of gen) rest.push(ev)
  assert.equal(p.procs[0].interrupted, true)
  assert.equal(p.procs[0].killedBeforeExit, undefined, 'the process ended on its own after the interrupt')
})

test('cancelling a job closes its process', async () => {
  const p = await provider()
  const abort = new AbortController()
  abort.abort()
  await p.run({ prompt: 'cancelled', signal: abort.signal }).catch(() => undefined)
  assert.equal(p.procs.every(proc => proc.closed), true)
})

test('the system prompt holds no date; the send time rides on the message', async () => {
  const { systemPrompt, timeNote } = await loadModule('src/main/providers/types.ts')
  assert.doesNotMatch(systemPrompt('ctx', '/w', 'America/New_York'), /\d{4}-\d{2}-\d{2}/)
  assert.equal(timeNote('America/New_York', new Date('2026-10-02T23:30:00Z')), '\n\n(Sent Fri 2026-10-02 19:30 GMT-4)')
})

test('memory maintenance exposes only harness tools and closes its process', async () => {
  const p = await provider()
  const first = await p.run({ prompt: 'normal task' })
  await p.run({ prompt: 'reconcile memory', resume: sessionOf(first), harnessOnly: true, keepWarm: false })
  assert.equal(p.procs.length, 2)
  assert.deepEqual(p.procs[1].options.tools, [])
  assert.ok(p.procs[1].options.mcpServers.harness)
  assert.equal(p.procs[1].closed, true)
})


test('Claude transports the review schema and returns structured output instead of prose', async () => {
  const p = await provider()
  const schema = { type: 'object', properties: { size: { type: 'string' } }, required: ['size'] }
  const events = await p.run({ prompt: 'Classify task', outputSchema: schema })
  assert.deepEqual(p.procs[0].options.outputFormat, { type: 'json_schema', schema })
  assert.deepEqual(JSON.parse(events.at(-1).text), { size: 'small', reason: 'Local fault' })
  assert.equal(p.procs[0].closed, true)
})

test('notices ride on the next tool result, server tool results close their calls, and every CLI message counts as alive', async () => {
  const p = await provider()
  const pending = ['File X is being edited by another run.']
  let alive = 0, first, second
  await p.run({ prompt: 'one', notices: () => pending.splice(0), alive: () => alive++, steering: {
    register() {
      p.procs[0].onTurn = async () => {
        const post = p.procs[0].options.hooks.PostToolUse[0].hooks[0]
        first = await post({ hook_event_name: 'PostToolUse' })
        second = await post({ hook_event_name: 'PostToolUse' })
      }
    }, async close() {}
  } })
  assert.ok(alive >= 3, 'init, assistant and result each show the CLI is alive')
  assert.equal(first.hookSpecificOutput.additionalContext, 'File X is being edited by another run.')
  assert.deepEqual(second, {}, 'delivered once')
  assert.deepEqual(await p.procs[0].options.hooks.PostToolUse[0].hooks[0]({ hook_event_name: 'PostToolUse' }), {}, 'parked sessions have no notices')

  const scripted = await loadModule('src/main/providers/claude.ts', {
    '@anthropic-ai/claude-agent-sdk': {
      createSdkMcpServer: (s) => s, tool: (name) => ({ name }),
      query: () => {
        const messages = [
          { type: 'system', subtype: 'init', apiKeySource: 'oauth', session_id: 'S', model: 'm', tools: [], mcp_servers: [], cwd: '/', claude_code_version: 'test' },
          { type: 'assistant', parent_tool_use_id: null, message: { content: [
            { type: 'server_tool_use', id: 'srv1', name: 'web_search', input: { query: 'jcode' } },
            { type: 'web_search_tool_result', tool_use_id: 'srv1', content: [{ type: 'web_search_result', title: 'jcode', url: 'https://jcode.sh' }] },
            { type: 'server_tool_use', id: 'srv2', name: 'web_search', input: { query: 'x' } },
            { type: 'web_search_tool_result', tool_use_id: 'srv2', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } },
            { type: 'text', text: 'found it' }
          ] } },
          { type: 'result', subtype: 'success', is_error: false, result: 'found it', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1, session_id: 'S' }
        ]
        const it = { next: async () => messages.length ? { value: messages.shift(), done: false } : { value: undefined, done: true }, [Symbol.asyncIterator]() { return it }, close() {}, interrupt() {} }
        return it
      }
    },
    '../auth': { claudeBinary: () => '/unused' },
    '../config': { cfg: () => ({ providers: { claude: {} }, timezone: 'UTC' }), files: { safeguards: { value: { approvalTimeoutSec: 1 } } } },
    '../harness-tools': { HARNESS_TOOL_DEFS: [{ name: 'ops' }, { name: 'call' }, { name: 'save_state' }], runHarnessTool: async () => 'ok' }
  })
  const events = await Array.fromAsync(scripted.claudeProvider.run({ runId: 'r', prompt: 'search', cwd: process.cwd(), context: 'ctx', env: {}, mcpServers: {}, gate: async () => ({ allow: true }), signal: new AbortController().signal, steering: { register() {}, async close() {} } }))
  assert.deepEqual(events.filter((e) => e.type === 'tool_result').map((e) => [e.id, e.isError]), [['srv1', false], ['srv2', true]])
})

test('Jarvis warm sessions retain the separate thirty-minute idle default', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const p=await provider(),events=await p.run({prompt:'hello'})
  const process=p.procs[0]
  t.mock.timers.tick(10*60000)
  assert.equal(process.closed,false)
  t.mock.timers.tick(20*60000-1)
  assert.equal(process.closed,false)
  t.mock.timers.tick(1)
  for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r))
  assert.equal(process.closed,true)
  assert.ok(sessionOf(events))
})

test('harnessOnly intake sessions never park in the warm pool or evict active chat sessions', async () => {
  const p = await provider()
  const chatSessions = []
  // Fill all 6 warm pool slots with active conversational sessions.
  for (let i = 0; i < 6; i++) {
    const ev = await p.run({ prompt: `chat ${i} turn 1` })
    chatSessions.push(sessionOf(ev))
  }
  // Run 6 harnessOnly (intake-style) sessions without explicit keepWarm: false.
  for (let i = 0; i < 6; i++) {
    await p.run({ prompt: `intake ${i}`, harnessOnly: true })
  }
  // Every intake process closed immediately; all 6 chat sessions remain warm and hit the pool on turn 2.
  for (let i = 6; i < 12; i++) assert.equal(p.procs[i].closed, true, `intake proc ${i} must close immediately`)
  for (let i = 0; i < 6; i++) {
    const ev = await p.run({ prompt: `chat ${i} turn 2`, resume: chatSessions[i] })
    assert.ok(ev.some(e => e.type === 'system' && e.data.warmSession), `chat ${i} must remain warm`)
    p.claudeProvider.discard(chatSessions[i])
  }
  assert.equal(p.procs.length, 12, 'no extra cold spawns on chat turn 2')
})
