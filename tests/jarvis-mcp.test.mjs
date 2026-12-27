import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { deferred, loadModule } from './load-module.mjs'

const unrelated = {
  './doctor': { formatDoctor() {}, runDoctor() {} },
  './correction-evals': { correctionCases() {}, correctionFixture() {}, replayCorrection() {} }
}

test('MCP delegates only the approved request and returns the Jarvis reply', async (t) => {
  const home = await mkdtemp('/tmp/jarvis-mcp-')
  const socket = join(home, 'control.sock')
  const runs = []
  let approval
  let showCount = 0
  let decision = 0
  const approvedWindow = {}
  const control = await loadModule('src/main/control.ts', {
    ...unrelated,
    electron: { dialog: { showMessageBox: async (parent, options) => {
      assert.equal(parent, approvedWindow)
      showCount++
      approval = options
      return { response: decision }
    } } },
    './harness-tools': { HARNESS_TOOL_DEFS: [], runHarnessTool: () => assert.fail('Unexpected control tool call') },
    './paths': { paths: { socket } },
    './runs': {
      startRun(input) { runs.push(input); return { id: 'run-1' } },
      waitForRun: async () => ({ status: 'succeeded', result: 'Your first meeting starts at 9.', internal: 'private' }),
      assertRunCapability: () => assert.fail('Unexpected run capability check'),
      runKind: () => assert.fail('Unexpected run kind check'),
      runGate: () => assert.fail('Unexpected run gate check')
    }
  })
  control.startControlServer(() => approvedWindow)
  const client = new Client({ name: 'test-agent', version: '1.0.0' })
  t.after(async () => {
    await client.close()
    control.stopControlServer()
    await rm(home, { recursive: true, force: true })
  })
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['scripts/jarvis-mcp.mjs'], env: { JARVIS_HOME: home }
  }))
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['ask_jarvis'])
  const prompt = 'When is my first calendar event tomorrow?'
  const request = (text) => client.callTool({ name: 'ask_jarvis', arguments: { prompt: text } })
  assert.equal((await request('Hidden\u202e content')).isError, true)
  assert.equal(showCount, 0)

  const denied = await request(prompt)
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /declined/)
  assert.equal(runs.length, 0)

  decision = 1
  const result = await request(prompt)
  assert.ok(approval.detail.endsWith(prompt))
  assert.equal(approval.defaultId, 0)
  assert.deepEqual(runs, [{ prompt, trigger: 'mcp', title: 'Agent request via MCP', maxMinutes: 8 }])
  assert.deepEqual(result.structuredContent, { runId: 'run-1', status: 'succeeded', reply: 'Your first meeting starts at 9.' })
})

test('an MCP requester that disconnects before approval cannot start a run', async (t) => {
  const home = await mkdtemp('/tmp/jarvis-mcp-')
  const socket = join(home, 'control.sock')
  const shown = deferred()
  const closed = deferred()
  let launches = 0
  const control = await loadModule('src/main/control.ts', {
    ...unrelated,
    electron: { dialog: { showMessageBox: (_parent, options) => {
      shown.resolve()
      return new Promise(resolve => options.signal.addEventListener('abort', () => {
        resolve({ response: 1 })
        closed.resolve()
      }, { once: true }))
    } } },
    './harness-tools': { HARNESS_TOOL_DEFS: [], runHarnessTool: () => {} },
    './paths': { paths: { socket } },
    './runs': {
      startRun: () => { launches++ }, waitForRun: async () => {},
      assertRunCapability: () => {}, runKind: () => {}, runGate: () => {}
    }
  })
  control.startControlServer(() => ({}))
  const client = connect(socket)
  t.after(async () => {
    client.destroy()
    control.stopControlServer()
    await rm(home, { recursive: true, force: true })
  })
  client.write(JSON.stringify({ id: 1, op: '__delegate', args: { prompt: 'Check my calendar' } }) + '\n')
  await shown.promise
  client.destroy()
  await closed.promise
  assert.equal(launches, 0)
})
