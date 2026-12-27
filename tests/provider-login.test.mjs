import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadModule } from './load-module.mjs'

const GOOD = 'goodcode12345#state1234567'
const CLAUDE_URL = 'https://claude.com/cai/oauth/authorize?code=true&client_id=x&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=state1234567'

// Mirrors what the real CLIs print in a PTY (captured from claude 2.1 and codex 0.157).
function fakeClis(dir) {
  const claude = join(dir, 'claude'), codex = join(dir, 'codex')
  writeFileSync(claude, `#!/usr/bin/env node
process.stdout.write('Opening browser to sign in…\\nIf the browser didn\\'t open, visit: \\x1b]8;;${CLAUDE_URL}\\x07\\x1b[94m${CLAUDE_URL}\\x1b[39m\\x1b]8;;\\x07\\nPaste code here if prompted > ')
process.stdin.setEncoding('utf8')
let buf = ''
process.stdin.on('data', (d) => {
  buf += d
  if (!buf.includes('\\r') && !buf.includes('\\n')) return
  const code = buf.trim()
  if (code === '${GOOD}') { require('fs').writeFileSync(process.env.FAKE_AUTH_DIR + '/auth-claude', ''); console.log('Login successful.'); process.exit(0) }
  console.log('Login failed: Request failed with status code 400'); process.exit(1)
})
`)
  writeFileSync(codex, `#!/usr/bin/env node
process.stdout.write('\\nWelcome to Codex\\n\\nFollow these steps to sign in with ChatGPT using device code authorization:\\n\\n1. Open this link in your browser and sign in to your account\\n   \\x1b[94mhttps://auth.openai.com/codex/device\\x1b[0m\\n\\n2. Enter this one-time code \\x1b[90m(expires in 15 minutes)\\x1b[0m\\n   \\x1b[94m5E9W-VNZYK\\x1b[0m\\n\\n')
const fs = require('fs')
const approved = process.env.FAKE_AUTH_DIR + '/approve-codex'
setInterval(() => { if (fs.existsSync(approved)) { fs.writeFileSync(process.env.FAKE_AUTH_DIR + '/auth-codex', ''); console.log('Successfully logged in'); process.exit(0) } }, 50)
`)
  const dying = join(dir, 'claude-dying')
  writeFileSync(dying, `#!/bin/sh\necho 'boom: config unreadable'\nexit 1\n`)
  chmodSync(claude, 0o755); chmodSync(codex, 0o755); chmodSync(dying, 0o755)
  return { claude, codex, dying }
}

async function setup(t, { dying } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-login-'))
  t.after(() => { m?.stopAllLogins(); rmSync(dir, { recursive: true, force: true }) })
  const bins = fakeClis(dir)
  const env = { HOME: dir, PATH: process.env.PATH, FAKE_AUTH_DIR: dir }
  const status = (p) => existsSync(join(dir, `auth-${p}`))
  var m = await loadModule('src/main/provider-login.ts', {
    './auth': {
      claudeBinary: () => dying ? bins.dying : bins.claude,
      codexBinary: () => bins.codex,
      authStatus: async () => ({
        claude: { ok: status('claude'), detail: status('claude') ? 'Claude max subscription' : 'Not logged in' },
        codex: { ok: status('codex'), detail: status('codex') ? 'ChatGPT subscription' : 'Not logged in' }
      })
    },
    './env': { agentEnv: () => env },
    './config': { defaultCwd: () => dir },
    './paths': { expandHome: (p) => p }
  })
  return { m, dir }
}

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms
  while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)) }
}

test('login codes are normalized and anything else is rejected', async (t) => {
  const { m } = await setup(t)
  assert.equal(m.normalizeLoginCode(` ${GOOD.slice(0, 6)}\n${GOOD.slice(6)} `), GOOD)
  assert.equal(m.normalizeLoginCode(`here was the code, please finish this\n\n${GOOD}\n`), GOOD)
  assert.equal(m.normalizeLoginCode(`https://example.test/authorize#state1234567\n${GOOD}`), GOOD)
  assert.equal(m.normalizeLoginCode(`${GOOD}\nothercode123#otherstate123`), null)
  for (const bad of ['hello there', 'no-hash-here-at-all', '#onlystate12345', 'a#b', 'code1234#state12 34 and more words']) assert.equal(m.normalizeLoginCode(bad), null, bad)
})

test('Claude: remote link, pasted code connects, the listener hears once, repeat requests reuse the link', async (t) => {
  const { m } = await setup(t)
  const heard = []
  const info = await m.startLogin('claude', { key: 'chat', fn: (i) => heard.push(i.state) })
  assert.equal(info.url, CLAUDE_URL)
  assert.equal(info.needsCode, true)
  assert.equal(m.waitingForClaudeCode(), true)
  assert.equal(m.loginsBusyForUpdate(), true)
  assert.equal((await m.startLogin('claude')).url, info.url)
  assert.equal(m.loginListening('claude', 'chat'), true)
  await assert.rejects(m.submitLoginCode('not a code'), /doesn’t look like/)
  assert.equal(m.waitingForClaudeCode(), true, 'a malformed code leaves the sign-in waiting')
  await assert.rejects(m.submitLoginCode('goodcode12345#wrongstate123'), /different sign-in/)
  assert.equal(m.waitingForClaudeCode(), true, 'a stale code must not consume the current sign-in')
  const done = await m.submitLoginCode(GOOD)
  assert.equal(done.state, 'connected')
  assert.match(done.detail, /max subscription/)
  assert.deepEqual(heard, ['connected'])
  assert.equal(m.waitingForClaudeCode(), false)
  assert.equal(m.loginsBusyForUpdate(), false)
  await assert.rejects(m.submitLoginCode(GOOD), /No Claude sign-in is waiting/)
  assert.match(m.loginResultText(done), /✅ Claude is connected/)
})

test('Claude: a rejected code reports the CLI error and a new sign-in can start', async (t) => {
  const { m } = await setup(t)
  const first = await m.startLogin('claude')
  const done = await m.submitLoginCode('wrongcode1234#state1234567')
  assert.equal(done.state, 'failed')
  assert.match(done.detail, /Login failed/)
  const again = await m.startLogin('claude')
  assert.equal(again.state, 'waiting')
  assert.equal(again.url, first.url)
})

test('Codex: device code is parsed and approval on another device connects', async (t) => {
  const { m, dir } = await setup(t)
  const heard = []
  const info = await m.startLogin('codex', { key: 'n', fn: (i) => heard.push(i.state) })
  assert.equal(info.url, 'https://auth.openai.com/codex/device')
  assert.equal(info.userCode, '5E9W-VNZYK')
  assert.equal(info.needsCode, false)
  assert.equal(m.waitingForClaudeCode(), false)
  assert.equal(m.loginsBusyForUpdate(), true, 'Codex approval is also active work')
  assert.match(m.loginInstructions(info), /Enter this code: 5E9W-VNZYK/)
  writeFileSync(join(dir, 'approve-codex'), '')
  await until(() => heard.length > 0)
  assert.deepEqual(heard, ['connected'])
  assert.equal(m.loginStatus('codex').state, 'connected')
})

test('cancel stops the CLI, notifies the listener once, and leaves nothing waiting', async (t) => {
  const { m } = await setup(t)
  const heard = []
  await m.startLogin('claude', { key: 'x', fn: (i) => heard.push(i.state) })
  assert.equal(m.loginsBusyForUpdate(), true)
  assert.equal(m.cancelLogin('claude').state, 'cancelled')
  assert.deepEqual(heard, ['cancelled'])
  assert.equal(m.cancelLogin('claude'), null, 'an ended sign-in is not cancelled again')
  assert.equal(m.loginsBusyForUpdate(), false)
  await assert.rejects(m.submitLoginCode(GOOD), /No Claude sign-in/)
})

test('a CLI that exits before showing a link fails the start', async (t) => {
  const { m } = await setup(t, { dying: true })
  await assert.rejects(m.startLogin('claude'), /Could not start Claude sign-in/)
  assert.equal(m.loginStatus('claude').state, 'failed')
})

test('chat: /connect replies with the link, the pasted code never reaches the agent, other messages still do', async () => {
  const sent = [], replies = [], calls = []
  let waiting = false, listener = null
  const m = await loadModule('src/main/gateways/commands.ts', {
    '../accountability': { handleAccountabilityCommand: () => null },
    '../updater': { applyUpdate() {} },
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: 0 } }) },
    '../db': { recordReplyLatency() {}, deleteConversation: () => undefined, getConversation: () => null, listRuns: () => [], kvGet: () => null, kvSet() {} },
    '../runs': { cancelRun: () => undefined, sendMessage: async (a) => { sent.push(a.prompt); return { run: { id: 'r' } } }, waitForRun: async () => ({ status: 'succeeded', result: 'agent reply' }) },
    '../context': { markExplicitReset: () => undefined },
    '../provider-login': {
      startLogin: async (provider, listen) => { calls.push(['start', provider]); listener = listen; waiting = provider === 'claude'; return { provider, url: 'https://x/oauth/authorize?redirect_uri=https', userCode: null, expiresAt: Date.now() + 9e5 } },
      loginInstructions: (i) => `link ${i.url}`,
      loginResultText: (i) => `result ${i.state}`,
      loginListening: (_p, key) => listener?.key === key,
      waitingForClaudeCode: () => waiting,
      normalizeLoginCode: (t) => t.split('\n').map(l => l.trim()).find(l => /^[\w.~-]{8,512}#[\w.~-]{8,512}$/.test(l)) ?? null,
      submitLoginCode: async (code) => { calls.push(['code', code]); waiting = false; const info = { state: 'connected' }; listener?.fn(info); return info },
      cancelLogin: (p) => { calls.push(['cancel', p]); return p === 'claude' && waiting ? { state: 'cancelled' } : null }
    }
  })
  const msg = (text, key = 'imessage:+1555') => ({ key, text, trigger: 'imessage', triggerRef: 'x', reply: async (t) => { replies.push(t) } })
  await m.handleInbound(msg('/connect chatgpt'))
  assert.deepEqual(calls.at(-1), ['start', 'codex'])
  await m.handleInbound(msg('/connect'))
  assert.deepEqual(calls.at(-1), ['start', 'claude'])
  assert.match(replies.at(-1), /^link https/)
  await m.handleInbound(msg('notes for project#alpha tomorrow'))
  assert.deepEqual(sent, ['notes for project#alpha tomorrow'])
  await m.handleInbound(msg(`please finish this\n\n${GOOD}`))
  assert.deepEqual(calls.at(-1), ['code', GOOD])
  assert.equal(sent.length, 1, 'the code was not sent to the agent')
  assert.equal(replies.filter((r) => r === 'result connected').length, 1, 'one result message, from the /connect listener')
  await m.handleInbound(msg(GOOD))
  assert.equal(sent.length, 1, 'stale codes never reach the agent or transcript')
  assert.match(replies.at(-1), /No Claude sign-in.*\/connect claude/)
  await m.handleInbound(msg('/connect cancel'))
  assert.equal(replies.at(-1), 'No sign-in is waiting.')
})
