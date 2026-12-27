import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

async function fixture() {
  const calls = []
  const { interpretChat } = await loadModule('src/main/gateways/commands.ts', {
    '../accountability': { handleAccountabilityCommand: () => null },
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: 0 } }) },
    '../db': { recordReplyLatency() {}, getConversation() {}, kvGet: () => null, kvSet() {}, listRuns: () => [] },
    '../runs': { cancelRun() {}, sendMessage() {}, waitForRun() {} },
    '../updater': { applyUpdate() {} },
    '../model-commands': { applyModelCommand() {}, chatModel() {}, parseModelCommand: () => null, runModelCommand() {}, splitModelPrefix: async () => null },
    '../chat-terminal': { parseTerminalCommand: () => null, runTerminalCommand() {} },
    '../mcp-login': { cancelMcpLogins() {}, looksLikeOAuthCallback: () => false, mcpLoginText() {}, startMcpLogin() {}, submitMcpCallback() {} },
    '../provider-login': { cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, normalizeLoginCode: () => null, startLogin() {}, submitLoginCode() {}, waitingForClaudeCode: () => false },
    '../codex-resets': {
      viewResets: async key => { calls.push(['view', key]); return 'reset listing' },
      redeemCodexReset: async (key, n) => { calls.push(['redeem', key, n]); return 'reset result' }
    }
  })
  const turn = (text, key = 'imessage:chat') => interpretChat({ key, text, trigger: 'imessage', reply: async () => {} })
  return { calls, turn }
}

test('VIEW RESETS is a direct command and returns provider reset details without invoking the model', async () => {
  const f = await fixture()
  assert.deepEqual(await f.turn('VIEW RESETS'), { reply: 'reset listing' })
  assert.deepEqual(f.calls, [['view', 'imessage:chat']])
  assert.deepEqual(await f.turn('show me resets'), { prompt: 'show me resets', notices: [] })
})

test('slash displays command help and usage uses the combined provider report', async () => {
  const f = await fixture()
  const help = await f.turn('/')
  assert.ok('reply' in help && help.reply.includes('/help more'))
  assert.ok(help.reply.length < 450)
  const more = await f.turn('/help more')
  for (const command of ['/claude', '/model', '/connect', '/codex-reset']) assert.ok(more.reply.includes(command))
  assert.ok(more.reply.includes('/usage or /reset'))
  assert.deepEqual(await f.turn('/usage'), { reply: 'reset listing' })
  assert.deepEqual(await f.turn('/reset'), { reply: 'reset listing' })
  assert.deepEqual(await f.turn('/codex-reset 2'), { reply: 'reset result' })
  assert.deepEqual(f.calls.at(-1), ['redeem', 'imessage:chat', 2])
  const fresh = await f.turn('/new build a bug bash')
  assert.equal(fresh.prompt, 'build a bug bash')
  assert.match(fresh.key, /^imessage:chat#/)
  assert.deepEqual(f.calls, [['view', 'imessage:chat'], ['view', 'imessage:chat'], ['redeem', 'imessage:chat', 2]])
})

test('CODEX RESET n redeems only the numbered reset the owner selected', async () => {
  const f = await fixture()
  assert.deepEqual(await f.turn('CODEX RESET 2'), { reply: 'reset result' })
  assert.deepEqual(f.calls, [['redeem', 'imessage:chat', 2]])
  const noClaudeReset = await f.turn('CLAUDE RESET 2')
  assert.match(noClaudeReset.reply, /no banked-reset redemption.*check \/usage in Claude Code/)
  assert.match((await f.turn('/claude-reset 2')).reply, /no banked-reset redemption/)
})

test('Codex reset listing is sorted by expiry and redemption uses the matching live credit id', async () => {
  const calls = []
  const expiry1 = Math.floor(Date.now() / 1000) + 3600
  const expiry2 = expiry1 + 86400
  const limits = {
    accountId: 'account-a',
    rateLimitsByLimitId: { codex: {
      primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: expiry1 },
      secondary: { usedPercent: 31, windowDurationMins: 10080, resetsAt: expiry2 }
    } },
    rateLimitResetCredits: { availableCount: 2, credits: [
      { id: 'late', status: 'available', resetType: 'codexRateLimits', title: 'Full reset', expiresAt: expiry2 },
      { id: 'soon', status: 'available', resetType: 'codexRateLimits', title: 'Full reset', expiresAt: expiry1 }
    ] }
  }
  class Rpc {
    constructor() {}
    async request(method, params) {
      calls.push([method, params])
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'account/rateLimits/read') return limits
      if (method === 'account/rateLimitResetCredit/consume') return { outcome: 'reset' }
      return {}
    }
    notify() {}
    close() { calls.push(['close']) }
  }
  const { viewResets, redeemCodexReset } = await loadModule('src/main/codex-resets.ts', {
    './auth': { codexBinary: () => '/bin/codex' },
    './env': { agentEnv: () => ({}) },
    './config': { cfg: () => ({ timezone: 'UTC' }) },
    './providers/codex-rpc': { CodexRpc: Rpc }
  })
  const listing = await viewResets('chat-a')
  assert.match(listing, /5-hour/)
  assert.match(listing, /weekly/)
  assert.match(listing, /1\. Full reset; expires/)
  assert.ok(calls.every(c => c[0] !== 'account/rateLimitResetCredit/consume'), 'VIEW RESETS must be read-only')
  assert.match(await redeemCodexReset('chat-a', 1), /redeemed/)
  assert.equal(calls.find(c => c[0] === 'account/rateLimitResetCredit/consume')[1].creditId, 'soon')
})

test('Codex reset redemption requires a recent list and does not spend a missing number', async () => {
  const { viewResets, redeemCodexReset } = await loadModule('src/main/codex-resets.ts', {
    './auth': { codexBinary: () => null }, './env': { agentEnv: () => ({}) },
    './config': { cfg: () => ({ timezone: 'UTC' }) }, './providers/codex-rpc': { CodexRpc: class {} }
  })
  assert.match(await redeemCodexReset('chat-b', 1), /VIEW RESETS first/)
  assert.match(await redeemCodexReset('chat-b', 0), /VIEW RESETS first/)
  assert.match(await viewResets('chat-b'), /Couldn't read Codex resets/)
})

test('an uncertain reset attempt reuses its idempotency key after a refresh', async () => {
  const calls = [], expiry = Math.floor(Date.now() / 1000) + 3600
  const limits = { accountId: 'account-a', rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'one', status: 'available', resetType: 'codexRateLimits', expiresAt: expiry }] } }
  let consumes = 0
  class Rpc {
    async request(method, params) {
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'account/rateLimits/read') return limits
      if (method === 'account/rateLimitResetCredit/consume') {
        calls.push(params); consumes++
        if (consumes === 1) throw new Error('timed out')
        return { outcome: 'alreadyRedeemed' }
      }
      return {}
    }
    notify() {}
    close() {}
  }
  const { viewResets, redeemCodexReset } = await loadModule('src/main/codex-resets.ts', {
    './auth': { codexBinary: () => '/bin/codex' }, './env': { agentEnv: () => ({}) },
    './config': { cfg: () => ({ timezone: 'UTC' }) }, './providers/codex-rpc': { CodexRpc: Rpc }
  })
  await viewResets('chat-c')
  assert.match(await redeemCodexReset('chat-c', 1), /uncertain/)
  await viewResets('chat-c')
  assert.match(await redeemCodexReset('chat-c', 1), /already redeemed/)
  assert.equal(calls[0].idempotencyKey, calls[1].idempotencyKey)
})

test('reset spellings preserve the distinction between viewing usage and redeeming a credit', async () => {
  const f = await fixture()
  for (const text of ['USAGE', 'RESET', 'RESETS', '/view resets']) {
    assert.deepEqual(await f.turn(text), { reply: 'reset listing' })
  }
  assert.deepEqual(f.calls.map(([action]) => action), ['view', 'view', 'view', 'view'])
  assert.deepEqual(await f.turn('CODEX-RESET 2'), { reply: 'reset result' })
  assert.match((await f.turn('/claude reset 2')).reply, /no banked-reset redemption/)
})
