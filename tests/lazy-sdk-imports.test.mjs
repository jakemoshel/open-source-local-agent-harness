import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { loadModule } from './load-module.mjs'

const FORBIDDEN_AT_BOOT = [
  '@slack/bolt',
  '@anthropic-ai/claude-agent-sdk',
  '@modelcontextprotocol/sdk/'
]

test('built out/main/index.js defers heavyweight SDKs until first use while package-probe keeps them', { skip: !existsSync(resolve('out/main/index.js')) }, () => {
  const probe = `
import { registerHooks } from 'node:module'
const forbidden = ${JSON.stringify(FORBIDDEN_AT_BOOT)}
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(\`
  const noop = () => {}
  export const app = {
    name: 'Jarvis', isPackaged: false, disableHardwareAcceleration: noop,
    whenReady: () => new Promise(() => {}), on: noop, once: noop,
    getPath: () => '/tmp', getLoginItemSettings: () => ({ wasOpenedAtLogin: false }),
    dock: { setIcon: noop, hide: noop }, exit: noop
  }
  export const BrowserWindow = class {}
  export const ipcMain = { handle: noop, on: noop }
  export const globalShortcut = { register: noop, unregisterAll: noop }
  export const screen = { getPrimaryDisplay: () => ({ workAreaSize: { width: 1440, height: 900 } }) }
  export const Menu = { buildFromTemplate: () => ({}), setApplicationMenu: noop }
  export const nativeImage = { createFromBuffer: () => ({ setTemplateImage: noop }), createEmpty: () => ({ setTemplateImage: noop }) }
  export const nativeTheme = { themeSource: 'system' }
  export const Notification = class { on() {} show() {} }
  export const powerMonitor = { on: noop }
  export const shell = { openExternal: noop, openPath: noop, showItemInFolder: noop }
  export const Tray = class { setToolTip() {} setContextMenu() {} }
  export const dialog = { showErrorBox: noop, showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }
  export const safeStorage = { isAsyncEncryptionAvailable: async () => false, getSelectedStorageBackend: () => 'unknown' }
  export const systemPreferences = { getMediaAccessStatus: () => 'not-determined' }
  export const desktopCapturer = { getSources: async () => [] }
  export default { app, BrowserWindow, ipcMain, globalShortcut, screen, Menu, nativeImage, nativeTheme, Notification, powerMonitor, shell, Tray, dialog, safeStorage, systemPreferences, desktopCapturer }
\`).toString('base64')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    if (forbidden.some((prefix) => specifier === prefix || specifier.startsWith(prefix))) {
      throw new Error('Eagerly imported heavyweight SDK at boot: ' + specifier)
    }
    return nextResolve(specifier, context)
  }
})
await import(${JSON.stringify(pathToFileURL(resolve('out/main/index.js')).href)})
process.exit(0)
`
  execFileSync(process.execPath, ['--input-type=module', '-e', probe], { stdio: 'pipe' })

  const probeSource = readFileSync(resolve('out/main/package-probe.mjs'), 'utf8')
  for (const dep of [
    '@slack/bolt',
    '@anthropic-ai/claude-agent-sdk',
    '@modelcontextprotocol/sdk/client/index.js',
    '@modelcontextprotocol/sdk/client/stdio.js',
    '@modelcontextprotocol/sdk/client/streamableHttp.js',
    '@modelcontextprotocol/sdk/server/index.js',
    '@modelcontextprotocol/sdk/server/streamableHttp.js',
    '@modelcontextprotocol/sdk/types.js'
  ]) {
    assert.ok(probeSource.includes(JSON.stringify(dep)), `package-probe.mjs must retain ${dep}`)
  }
})

test('Slack gateway defers @slack/bolt until start with tokens and cancels cleanly on stop', async () => {
  let boltAccessed = 0
  let appCreated = 0
  const env = {}
  const slackMod = await loadModule('src/main/gateways/slack.ts', {
    '@slack/bolt': {
      get App() {
        boltAccessed++
        return class {
          client = { auth: { test: async () => ({ user_id: 'U1', user: 'jarvis', team: 'T1' }) } }
          constructor() { appCreated++ }
          event() {}
          message() {}
          async start() {}
          async stop() {}
        }
      },
      LogLevel: { ERROR: 'error' }
    },
    '../config': { cfg: () => ({ gateways: { slack: { enabled: false, replyInThread: true, provider: 'claude', cwd: '/tmp', meetingChannels: [] } } }) },
    '../env': { readEnvFile: () => env },
    './commands': { handleInbound: async () => undefined },
    './sender-auth': { authorizedSender: () => true },
    './attachments': { saveAttachments: async () => '' },
    '../db': { audit() {}, replyPayload() {} },
    '../meetings': { archiveMeeting() {}, readMeetingNotes() { throw new Error('none') } },
    './reply-routing': { rememberReply() {}, replyConversation: () => false }
  })

  const gw = slackMod.createSlack(() => undefined)
  assert.equal(boltAccessed, 0, 'creating gateway must not touch @slack/bolt')

  await gw.start()
  assert.equal(gw.status.state, 'error')
  assert.equal(boltAccessed, 0, 'missing tokens must not load @slack/bolt')

  env.SLACK_BOT_TOKEN = 'xoxb-test'
  env.SLACK_APP_TOKEN = 'xapp-test'
  const startPromise = gw.start()
  await gw.stop()
  await startPromise
  assert.equal(gw.status.state, 'stopped')
  assert.equal(appCreated, 0, 'stop() while starting must prevent creating App')
})

test('Claude SDK consumers defer @anthropic-ai/claude-agent-sdk when unused or CLI is missing', async () => {
  let sdkCalls = 0
  const sdkMock = {
    get query() { sdkCalls++; return () => { throw new Error('unexpected query') } },
    get createSdkMcpServer() { sdkCalls++; return () => ({}) },
    get tool() { sdkCalls++; return () => ({}) }
  }

  const modelsMod = await loadModule('src/main/models.ts', {
    '@anthropic-ai/claude-agent-sdk': sdkMock,
    './db': { kvGet: () => null, kvSet() {} },
    './auth': { claudeBinary: () => null, codexBinary: () => null },
    './env': { agentEnv: () => ({}) },
    './providers/codex-rpc': { CodexRpc: class {} }
  })
  const granolaMod = await loadModule('src/main/granola-mcp.ts', {
    '@anthropic-ai/claude-agent-sdk': sdkMock,
    './auth': { claudeBinary: () => null },
    './env': { agentEnv: () => ({}) }
  })
  const mcpLoginMod = await loadModule('src/main/mcp-login.ts', {
    '@anthropic-ai/claude-agent-sdk': sdkMock,
    './auth': { claudeBinary: () => null, codexBinary: () => null },
    './config': { files: { mcp: { value: { mcpServers: { demo: { type: 'http', url: 'https://example.com/mcp' } } } } } },
    './env': { agentEnv: () => ({}) }
  })

  assert.equal(sdkCalls, 0, 'importing models/granola-mcp/mcp-login must not touch Claude SDK')
  const res = await modelsMod.listModels('claude', true)
  assert.equal(res.live, false, 'missing Claude binary falls back without loading SDK')
  assert.ok(res.models.length > 0)
  await assert.rejects(() => granolaMod.openGranola('granola', { type: 'http', url: 'https://example.com' }, new AbortController().signal), /Claude Code/)
  assert.equal(mcpLoginMod.mcpLogins().length, 0)
  assert.equal(sdkCalls, 0, 'missing CLI paths must not load @anthropic-ai/claude-agent-sdk')
})

test('concurrent Claude runs share the lazy SDK load and complete cleanly', async () => {
  let queryCalls = 0
  const claudeMod = await loadModule('src/main/providers/claude.ts', {
    '@anthropic-ai/claude-agent-sdk': {
      createSdkMcpServer: () => ({ type: 'sdk', name: 'harness' }),
      tool: (name) => ({ name }),
      query: () => {
        queryCalls++
        let done = false
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                if (done) return { value: undefined, done: true }
                done = true
                return {
                  value: { type: 'result', subtype: 'success', session_id: `sess-${queryCalls}`, result: `ok-${queryCalls}`, is_error: false, usage: { input_tokens: 1, output_tokens: 1 } },
                  done: false
                }
              }
            }
          },
          async interrupt() {},
          close() {}
        }
      }
    },
    '../auth': { claudeBinary: () => '/usr/local/bin/claude' },
    '../config': { cfg: () => ({ timezone: 'UTC', providers: { claude: { effort: 'medium', loadProjectSettings: false } } }) },
    '../harness-tools': { HARNESS_TOOL_DEFS: [{ name: 'a', description: '' }, { name: 'b', description: '' }, { name: 'c', description: '' }], runHarnessTool: async () => '' }
  })

  const makeOpts = (runId) => ({
    runId,
    prompt: 'hi',
    cwd: '/tmp',
    env: {},
    mcpServers: {},
    context: { soul: '', memory: '', skills: [] },
    signal: new AbortController().signal,
    gate: async () => ({ allow: true }),
    steering: { register() {}, async close() {} },
    keepWarm: false
  })

  const collect = async (id) => {
    const events = []
    for await (const ev of claudeMod.claudeProvider.run(makeOpts(id))) events.push(ev)
    return events
  }

  const [a, b] = await Promise.all([collect('run-a'), collect('run-b')])
  assert.equal(queryCalls, 2)
  assert.ok(a.some((e) => e.type === 'result'))
  assert.ok(b.some((e) => e.type === 'result'))
})

test('mcp-share handles concurrent sharedEntry and stopMcpShare mid-flight cleanly', async () => {
  const shareMod = await loadModule('src/main/mcp-share.ts')
  try {
    const entry = { command: process.execPath, args: ['-e', 'process.exit(1)'] }
    const [a, b] = await Promise.all([
      shareMod.sharedEntry('flaky', entry, {}, process.cwd()),
      shareMod.sharedEntry('flaky', entry, {}, process.cwd())
    ])
    assert.equal(a.url, b.url)
    assert.equal(a.type, 'http')
    assert.equal(shareMod.mcpShareStatus().length, 1)

    // Dropped/exiting stdio child process returns a clean JSON-RPC error instead of crashing the main process.
    const res = await fetch(a.url, {
      method: 'POST',
      headers: { ...a.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    })
    assert.equal(res.status, 502)
  } finally {
    shareMod.stopMcpShare()
  }
  assert.deepEqual(shareMod.mcpShareStatus(), [])
})

test('mcp-share and browser-closeout defer @modelcontextprotocol/sdk until first active use', async () => {
  let mcpLoads = 0
  const failingMcpMock = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then' || prop === '__esModule' || typeof prop === 'symbol') return undefined
      mcpLoads++
      throw new Error(`Unexpected eager MCP SDK access: ${String(prop)}`)
    }
  })

  const shareMod = await loadModule('src/main/mcp-share.ts', {
    '@modelcontextprotocol/sdk/client/index.js': failingMcpMock,
    '@modelcontextprotocol/sdk/client/stdio.js': failingMcpMock,
    '@modelcontextprotocol/sdk/server/index.js': failingMcpMock,
    '@modelcontextprotocol/sdk/server/streamableHttp.js': failingMcpMock,
    '@modelcontextprotocol/sdk/types.js': failingMcpMock
  })
  const browserMod = await loadModule('src/main/browser-closeout.ts', {
    '@modelcontextprotocol/sdk/client/index.js': failingMcpMock,
    '@modelcontextprotocol/sdk/client/streamableHttp.js': failingMcpMock
  })

  assert.equal(shareMod.shareable({ command: 'node' }), true)
  assert.deepEqual(shareMod.mcpShareStatus(), [])
  await shareMod.prewarmMcpShare({}, {}, process.cwd())
  await shareMod.prewarmMcpShare({ remote: { type: 'http', url: 'https://example.invalid/mcp' }, off: { command: 'node', enabled: false } }, {}, process.cwd())
  shareMod.stopMcpShare()
  await assert.rejects(() => browserMod.openTaskTab('run-1', undefined, 'https://example.com'), /BrowserOS/)
  assert.equal(mcpLoads, 0, 'importing and no-op/error paths must not touch @modelcontextprotocol/sdk')
})
