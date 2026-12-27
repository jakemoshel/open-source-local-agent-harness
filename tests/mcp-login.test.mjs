import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { loadModule } from './load-module.mjs'

function fakeCodex(written) {
  const child = new EventEmitter()
  child.stdout = new PassThrough(); child.stderr = new PassThrough()
  child.stdin = new PassThrough(); child.exitCode = null
  child.stdin.on('data', (d) => { written.push(String(d)); setImmediate(() => { child.exitCode = 0; child.emit('exit', 0) }) })
  child.kill = () => {}
  setImmediate(() => child.stdout.write('Authorize the MCP server by opening this URL in your browser:\nhttps://cal.example/authorize?state=abc123&code_challenge=x\n'))
  return child
}

async function load(spawned = [], written = []) {
  return loadModule('src/main/mcp-login.ts', {
    'node:child_process': { spawn: (...args) => { spawned.push(args); return fakeCodex(written) } },
    '@anthropic-ai/claude-agent-sdk': { query() { throw new Error('unused') } },
    './auth': { claudeBinary: () => null, codexBinary: () => '/bin/codex' },
    './config': { files: { mcp: { value: { mcpServers: { 'google-calendar': { type: 'http', url: 'https://cal.example/mcp' }, local: { command: 'npx' } } } } } },
    './env': { agentEnv: () => ({}) },
    './paths': {},
    './providers/steering': { AsyncQueue: class {} },
    './errors': { UsageError: class extends Error {} }
  })
}

test('only a localhost redirect carrying a code counts as an OAuth callback', async () => {
  const m = await load()
  assert.ok(m.looksLikeOAuthCallback('http://localhost:51541/callback?code=abc&state=xyz'))
  assert.ok(m.looksLikeOAuthCallback('  http://127.0.0.1:64046/callback?state=x&code=y '))
  for (const t of ['https://example.com/callback?code=1', 'see http://localhost:3000/?code=1 for details', 'http://localhost:3000/', 'code=abc']) assert.equal(m.looksLikeOAuthCallback(t), false, t)
})

test('a remote server signs in to Codex: link out, pasted redirect in, stored under the run-time server key', async () => {
  const spawned = [], written = []
  const m = await load(spawned, written)
  const [login] = await m.startMcpLogin('google-calendar')
  assert.equal(login.state, 'waiting')
  assert.match(login.url, /^https:\/\/cal\.example\/authorize/)
  assert.deepEqual(spawned[0][1].slice(0, 4), ['mcp', 'login', 'google-calendar', '--no-browser'])
  assert.match(m.mcpLoginText([login]), /Codex: https:\/\/cal\.example/)
  const done = await m.submitMcpCallback('http://127.0.0.1:51541/callback?code=c0de&state=abc123')
  assert.equal(written[0], 'http://127.0.0.1:51541/callback?code=c0de&state=abc123\n')
  assert.equal(done.state, 'connected')
})

test('a redirect for no waiting sign-in is refused, and local servers have no OAuth', async () => {
  const m = await load()
  await assert.rejects(m.submitMcpCallback('http://localhost:1/callback?code=x&state=nope'), /no waiting/)
  await assert.rejects(m.startMcpLogin('local'), /stdio/)
  await assert.rejects(m.startMcpLogin('missing'), /No MCP server/)
})
