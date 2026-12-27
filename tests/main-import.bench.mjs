import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback
}
const samplesCount = Math.max(1, Number(flag('samples', 7)))
const breakdown = args.includes('--breakdown')
const entryPath = resolve(flag('entry', 'out/main/index.js'))

if (!existsSync(entryPath)) {
  console.error(`Missing built bundle: ${entryPath}. Run \`npm run build\` first.`)
  process.exit(1)
}

const ELECTRON_STUB_SOURCE = `
const noop = () => {}
const stubApp = {
  name: 'Jarvis',
  isPackaged: false,
  disableHardwareAcceleration: noop,
  whenReady: () => {
    globalThis.__jarvisWhenReadyAt = performance.now()
    return new Promise(() => {})
  },
  on: noop,
  once: noop,
  getPath: () => '/tmp',
  getLoginItemSettings: () => ({ wasOpenedAtLogin: false }),
  dock: { setIcon: noop, hide: noop },
  exit: noop
}
export const app = stubApp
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
`

const PROBE_SCRIPT = `
import { registerHooks } from 'node:module'
import { performance } from 'node:perf_hooks'

const stubUrl = 'data:text/javascript;base64,' + Buffer.from(process.env.JARVIS_ELECTRON_STUB).toString('base64')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    return nextResolve(specifier, context)
  }
})

const rssBefore = process.memoryUsage().rss
const start = performance.now()
await import(process.env.JARVIS_BENCH_TARGET)
const importDone = performance.now()
const rssAfter = process.memoryUsage().rss
const whenReadyAt = globalThis.__jarvisWhenReadyAt ?? importDone
console.log(JSON.stringify({
  importMs: importDone - start,
  whenReadyMs: whenReadyAt - start,
  rssBeforeMb: rssBefore / (1024 * 1024),
  rssAfterMb: rssAfter / (1024 * 1024),
  rssDeltaMb: (rssAfter - rssBefore) / (1024 * 1024)
}))
process.exit(0)
`

function measureOnce(targetUrl) {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', PROBE_SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      JARVIS_BENCH_TARGET: targetUrl,
      JARVIS_ELECTRON_STUB: ELECTRON_STUB_SOURCE
    }
  }).trim()
  const lines = out.split('\n').filter(Boolean)
  return JSON.parse(lines[lines.length - 1])
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return {
    median: Number(median.toFixed(2)),
    min: Number(sorted[0].toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2))
  }
}

const entryUrl = pathToFileURL(entryPath).href
const samples = []
for (let i = 0; i < samplesCount; i++) samples.push(measureOnce(entryUrl))

const importStats = summarize(samples.map((s) => s.importMs))
const whenReadyStats = summarize(samples.map((s) => s.whenReadyMs))
const rssDeltaStats = summarize(samples.map((s) => s.rssDeltaMb))
const bundleKb = Number((statSync(entryPath).size / 1024).toFixed(2))

const result = {
  value: importStats.median,
  lowerIsBetter: true,
  entry: entryPath,
  bundleKb,
  samples: samplesCount,
  importMs: importStats,
  whenReadyMs: whenReadyStats,
  rssDeltaMb: rssDeltaStats
}

if (breakdown) {
  const deps = [
    '@slack/bolt',
    '@anthropic-ai/claude-agent-sdk',
    '@modelcontextprotocol/sdk/client/index.js',
    '@modelcontextprotocol/sdk/client/stdio.js',
    '@modelcontextprotocol/sdk/client/streamableHttp.js',
    '@modelcontextprotocol/sdk/server/index.js',
    '@modelcontextprotocol/sdk/server/streamableHttp.js',
    '@modelcontextprotocol/sdk/types.js',
    'better-sqlite3',
    'zod',
    'yaml',
    'croner',
    'dotenv'
  ]
  result.breakdown = {}
  for (const dep of deps) {
    const depSamples = []
    for (let i = 0; i < 3; i++) depSamples.push(measureOnce(dep).importMs)
    result.breakdown[dep] = summarize(depSamples)
  }
}

console.log(JSON.stringify(result, null, 2))
