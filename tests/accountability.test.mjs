import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

test('text commands keep an ordered, persistent task list and support completion and check-ins', async () => {
  const stored = new Map()
  const { handleAccountabilityCommand, parseAccountabilityCommand } = await loadModule('src/main/accountability.ts', {
    './db': { kvGet: key => stored.get(key), kvSet: (key, value) => { stored.set(key, value) } }
  })
  assert.deepEqual(parseAccountabilityCommand('TASK finish the evil qwen article'), { action: 'add', title: 'finish the evil qwen article' })
  assert.match(handleAccountabilityCommand('TASK finish the evil qwen article', 1000), /added: finish the evil qwen article/)
  assert.match(handleAccountabilityCommand('TODO Accelerate feedback buddy', 2000), /added: Accelerate feedback buddy/)
  assert.match(handleAccountabilityCommand('TASK Podcast \/ newsletter plan', 3000), /added: Podcast \/ newsletter plan/)
  assert.match(handleAccountabilityCommand('TASKS'), /1\. finish the evil qwen article[\s\S]*2\. Accelerate feedback buddy[\s\S]*3\. Podcast \/ newsletter plan/)
  assert.match(handleAccountabilityCommand('CHECK IN'), /accountability check-in/)
  assert.match(handleAccountabilityCommand('DONE 2', 4000), /marked done: Accelerate feedback buddy/)
  assert.match(handleAccountabilityCommand('TASKS'), /1\. finish the evil qwen article[\s\S]*3\. Podcast \/ newsletter plan/)
  assert.match(handleAccountabilityCommand('DONE 9'), /no open item 9/)
  assert.equal(handleAccountabilityCommand('please help me plan'), null)
})

test('accountability commands are handled directly by the real chat dispatcher, not sent to the model', async () => {
  const stored = new Map()
  const { handleAccountabilityCommand } = await loadModule('src/main/accountability.ts', {
    './db': { kvGet: key => stored.get(key), kvSet: (key, value) => { stored.set(key, value) } }
  })
  const chatCalls = []
  const { interpretChat } = await loadModule('src/main/gateways/commands.ts', {
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: 0 } }) },
    '../db': { recordReplyLatency() {}, getConversation() {}, kvGet: () => null, kvSet() {}, listRuns: () => [] },
    '../runs': { cancelRun() {}, sendMessage() {}, waitForRun() {} },
    '../updater': { applyUpdate() {} },
    '../model-commands': { applyModelCommand() {}, chatModel() {}, parseModelCommand: () => null, runModelCommand() {}, splitModelPrefix: async () => null },
    '../chat-terminal': { parseTerminalCommand: () => null, runTerminalCommand() {} },
    '../mcp-login': { cancelMcpLogins() {}, looksLikeOAuthCallback: () => false, mcpLoginText() {}, startMcpLogin() {}, submitMcpCallback() {} },
    '../provider-login': { cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, normalizeLoginCode: () => null, startLogin() {}, submitLoginCode() {}, waitingForClaudeCode: () => false },
    '../codex-resets': { viewResets: async () => '', redeemCodexReset: async () => '' },
    '../code-cli': { isCodeCliRunning: () => false, hasCodeCliSession: () => false, startCodeCli() {}, stopCodeCli() {} },
    '../accountability': { handleAccountabilityCommand: (text) => { chatCalls.push(text); return handleAccountabilityCommand(text) } }
  })
  const turn = (text) => interpretChat({ key: 'imessage:chat', text, trigger: 'imessage', reply: async () => {} })
  assert.deepEqual(await turn('TASK finish article'), { reply: 'added: finish article\nopen items:\n1. finish article\n\nreply DONE <number> when one is finished, or TASK <item> to add another.' })
  assert.deepEqual(await turn('TASKS'), { reply: 'open items:\n1. finish article\n\nreply DONE <number> when one is finished, or TASK <item> to add another.' })
  assert.deepEqual(await turn('DONE 1'), { reply: 'marked done: finish article\nall tracked items are done.' })
  assert.deepEqual(chatCalls, ['TASK finish article', 'TASKS', 'DONE 1'])
  assert.deepEqual(await turn('what should i do next?'), { prompt: 'what should i do next?', notices: [] })
})

test('task command slash aliases preserve payloads and do not turn slash prose into commitments', async () => {
  const { parseAccountabilityCommand: parse } = await loadModule('src/main/accountability.ts')
  for (const [caps, slash] of [['TASK Call Alex', '/task Call Alex'], ['DONE #2', '/done #2'], ['CHECK IN', '/check-in'], ['CARRY OVER', '/carry-over']]) {
    assert.ok(parse(caps))
    assert.deepEqual(parse(slash), parse(caps))
  }
  assert.equal(parse('/I will call by Friday'), null)
})
