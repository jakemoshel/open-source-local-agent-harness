import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

async function fixture() {
  const calls = []
  let listing = 'Your tabs:\n[31] about:blank\n\nUser\'s tabs:\n[7] https://example.com'
  const mod = await loadModule('src/main/browser-closeout.ts', {
    '@modelcontextprotocol/sdk/client/index.js': { Client: class {
      async connect() {}
      async close() {}
      async callTool({ name, arguments: args }) {
        assert.equal(name, 'tabs')
        calls.push(args)
        let text
        if (args.action === 'new') text = 'opened page 31'
        if (args.action === 'list') text = listing
        if (args.action === 'close') {
          assert.equal(args.page, 31)
          listing = "User's tabs:\n[7] https://example.com"
          text = 'closed page 31'
        }
        return { content: [{ type: 'text', text }], _meta: { 'com.browseros.neo/session': 'original-session' } }
      }
    } },
    '@modelcontextprotocol/sdk/client/streamableHttp.js': { StreamableHTTPClientTransport: class {} }
  })
  return { ...mod, calls, setList: text => { listing = text }, entry: { url: 'http://localhost/mcp' } }
}

test('closeout only closes its own leased page using the original session and verifies closure', async () => {
  const f = await fixture()
  assert.equal(await f.openTaskTab('task', f.entry, 'about:blank'), 31)
  assert.equal(f.setTaskTabDisposable('task', true), true)
  await f.closeTaskBrowser('different-task')
  assert.deepEqual(f.calls.map(x => x.action), ['new'])
  await f.closeTaskBrowser('task')
  await f.closeTaskBrowser('task')
  assert.deepEqual(f.calls.map(x => x.action), ['new', 'list', 'close', 'list'])
  assert.ok(f.calls.slice(1).every(x => x.session === 'original-session'))
})

test('handoff and ownership transfer both suppress automatic close', async () => {
  const f = await fixture()
  await f.openTaskTab('handoff', f.entry, 'about:blank')
  assert.equal(f.setTaskTabDisposable('handoff', true), true)
  assert.equal(f.setTaskTabDisposable('handoff', false), true)
  await f.closeTaskBrowser('handoff')
  await f.openTaskTab('transferred', f.entry, 'about:blank')
  f.setTaskTabDisposable('transferred', true)
  f.setList("User's tabs:\n[31] about:blank")
  await f.closeTaskBrowser('transferred')
  assert.deepEqual(f.calls.map(x => x.action), ['new', 'new', 'list'])
})

test('resuming during ownership readback prevents closure and retains the original lease', async () => {
  const f = await fixture()
  await f.openTaskTab('task', f.entry, 'about:blank')
  f.setTaskTabDisposable('task', true)
  assert.equal(f.hasDisposableTaskTab('task'), true)
  await f.closeTaskBrowser('task', () => false)
  assert.deepEqual(f.calls.map(x => x.action), ['new', 'list'])
  await f.closeTaskBrowser('task')
  assert.deepEqual(f.calls.map(x => x.action), ['new', 'list', 'list', 'close', 'list'])
})

test('unfinished work is not eligible for idle cleanup and survives end-of-run cleanup', async () => {
  const f = await fixture()
  await f.openTaskTab('unfinished-post', f.entry, 'about:blank')
  assert.equal(f.hasDisposableTaskTab('unfinished-post'), false)
  await f.closeTaskBrowser('unfinished-post')
  assert.deepEqual(f.calls.map(x => x.action), ['new'])
})
