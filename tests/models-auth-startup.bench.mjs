import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

/**
 * Reproducible benchmark for cold window-open models_list + auth_status latency,
 * IPC call deduplication, and subprocess spawns under normal and bad conditions.
 *
 * Usage:
 *   node tests/models-auth-startup.bench.mjs
 *   taskset -c 0 nice -n 19 node tests/models-auth-startup.bench.mjs
 */

const isWorker = process.argv.includes('--worker')

function createFakeCli(dir, name, mode, delayMs) {
  const scriptPath = join(dir, name)
  const spawnLog = join(dir, 'spawns.log')
  const source = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

appendFileSync(${JSON.stringify(spawnLog)}, ${JSON.stringify(name)} + ' ' + process.argv.slice(2).join(' ') + '\\n')
const delay = ${Number(delayMs)}
const mode = ${JSON.stringify(mode)}
const args = process.argv.slice(2)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (mode === 'dropped') {
  await sleep(delay)
  process.stderr.write('network error: connection reset by peer\\n')
  process.exit(1)
}

if (args[0] === 'auth' && args[1] === 'status') {
  await sleep(delay)
  process.stdout.write(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    subscriptionType: 'max',
    email: 'bench@example.test'
  }))
  process.exit(0)
}

if (args[0] === 'login' && args[1] === 'status') {
  await sleep(delay)
  process.stdout.write('Logged in using ChatGPT\\n')
  process.exit(0)
}

if (args[0] === 'app-server') {
  const rl = createInterface({ input: process.stdin })
  rl.on('line', async (line) => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.method === 'initialize') {
      await sleep(delay)
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake-codex' } } }) + '\\n')
    } else if (msg.method === 'model/list') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          data: [
            { model: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
            { model: 'gpt-6-astra', displayName: 'GPT-6 Astra', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] }
          ],
          nextCursor: null
        }
      }) + '\\n')
    }
  })
}
`
  writeFileSync(scriptPath, source, 'utf8')
  chmodSync(scriptPath, 0o755)
  return { scriptPath, spawnLog }
}

async function runWorkerScenario(config) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-models-bench-'))
  try {
    const { scriptPath: fakeClaude, spawnLog } = createFakeCli(dir, 'claude', config.mode, config.delayMs)
    const { scriptPath: fakeCodex } = createFakeCli(dir, 'codex', config.mode, config.delayMs)

    // Load real SQLite db.ts pointed at temp directory
    const db = await loadModule('src/main/db.ts', {
      './paths': {
        paths: { db: join(dir, 'jarvis.db') },
        ensureDirs: () => {}
      }
    })
    db.openDb()

    // Seed huge KV noise if requested
    if (config.extraKvRows > 0) {
      for (let i = 0; i < config.extraKvRows; i++) {
        db.kvSet(`bench:noise:${i}`, { i, pad: 'x'.repeat(120) })
      }
    }

    // Seed persisted caches if requested
    const now = Date.now()
    const cacheAt = config.cacheState === 'fresh' ? now - 60_000 : config.cacheState === 'stale' ? now - 20 * 60_000 : null
    if (cacheAt !== null) {
      const modelCount = config.catalogSize ?? 4
      const claudeModels = []
      const codexModels = []
      for (let i = 0; i < modelCount; i++) {
        claudeModels.push({
          id: i === 0 ? 'opus' : `claude-model-${i}`,
          label: i === 0 ? 'Opus' : `Claude Model ${i}`,
          description: '',
          efforts: ['low', 'medium', 'high', 'max'],
          defaultEffort: null,
          recommended: i === 0,
          tracksLatest: i === 0
        })
        codexModels.push({
          id: i === 0 ? 'sol' : `gpt-6.${i}-sol`,
          label: i === 0 ? 'Sol · latest' : `GPT-6.${i} Sol`,
          description: '',
          efforts: ['low', 'high'],
          defaultEffort: 'high',
          recommended: i === 0,
          tracksLatest: i === 0,
          latest: i === 0 ? 'gpt-6.1-sol' : undefined
        })
      }
      db.kvSet('models:last:claude', { at: cacheAt, models: claudeModels })
      db.kvSet('models:last:codex', { at: cacheAt, models: codexModels })
      db.kvSet('auth:last', {
        at: cacheAt,
        value: {
          claude: { ok: true, installed: true, method: 'claude.ai', plan: 'max', detail: 'Claude max subscription · bench@example.test' },
          codex: { ok: true, installed: true, method: 'chatgpt', detail: 'ChatGPT subscription' }
        }
      })
    }

    const { EventEmitter } = await import('node:events')
    const bus = new EventEmitter()
    const busEvents = []
    for (const ch of ['models:updated', 'auth:updated']) {
      bus.on(ch, (payload) => busEvents.push({ channel: ch, payload, at: performance.now() }))
    }

    const authMod = await loadModule('src/main/auth.ts', {
      './config': { cfg: () => ({ providers: { claude: { executable: fakeClaude }, codex: { executable: fakeCodex } } }) },
      './env': { agentEnv: () => ({ ...process.env, CODEX_HOME: join(dir, 'codex-home') }) },
      './paths': { expandHome: (p) => p, which: () => null, loadLoginEnv: async () => {} },
      './db': db,
      './bus': { bus }
    })

    // Measure real cold @anthropic-ai/claude-agent-sdk import when Claude models_list triggers it
    let sdkImportMs = 0
    let sdkImported = false
    const claudeSdkMock = config.provider === 'claude' ? {
      get query() {
        return () => ({
          supportedModels: async () => {
            if (!sdkImported) {
              sdkImported = true
              const t0 = performance.now()
              await import('@anthropic-ai/claude-agent-sdk')
              sdkImportMs = performance.now() - t0
            }
            if (config.mode === 'dropped') {
              await new Promise((r) => setTimeout(r, config.delayMs))
              throw new Error('Claude model list connection dropped')
            }
            await new Promise((r) => setTimeout(r, config.delayMs))
            return [
              { value: 'opus', displayName: 'Opus', supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
              { value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['low', 'medium', 'high'] }
            ]
          }
        })
      }
    } : undefined

    const codexRpcMod = await loadModule('src/main/providers/codex-rpc.ts', {})
    const modelsMod = await loadModule('src/main/models.ts', {
      ...(claudeSdkMock ? { '@anthropic-ai/claude-agent-sdk': claudeSdkMock } : {}),
      './providers/codex-rpc': codexRpcMod,
      './auth': authMod,
      './env': { agentEnv: () => ({ ...process.env }) },
      './paths': { loadLoginEnv: async () => {} },
      './db': db,
      './bus': { bus }
    })

    // Simulate renderer window.ea + api.ts
    const ipcCounts = { config_get: 0, models_list: 0, auth_status: 0 }
    const busListeners = new Set()
    bus.on('models:updated', (p) => { for (const fn of busListeners) fn('models:updated', p) })
    bus.on('auth:updated', (p) => { for (const fn of busListeners) fn('auth:updated', p) })

    globalThis.window = {
      ea: {
        invoke: async (op, args) => {
          ipcCounts[op] = (ipcCounts[op] ?? 0) + 1
          if (op === 'config_get') return { defaultProvider: config.provider, ui: { theme: 'light' }, providers: { claude: {}, codex: {} } }
          if (op === 'models_list') return modelsMod.listModels(args?.provider ?? 'claude', !!args?.refresh)
          if (op === 'auth_status') return authMod.displayAuthStatus(!!args?.refresh)
          throw new Error(`Unexpected op: ${op}`)
        },
        on: (fn) => { busListeners.add(fn); return () => busListeners.delete(fn) },
        setChannels: () => {},
        onNavigate: () => () => {}
      },
      setTimeout,
      clearTimeout
    }

    const apiMod = await loadModule('src/renderer/src/lib/api.ts', {})

    // Simulate cold window open: App (config_get) + Chat (config_get) + Shell/AuthPill (auth_status) + ModelSelect (models_list) + EffortSelect (models_list)
    const tStart = performance.now()
    const concurrency = config.concurrency ?? 1
    const modelCalls = []
    for (let i = 0; i < concurrency * 2; i++) {
      modelCalls.push(apiMod.call('models_list', { provider: config.provider }))
    }
    const configCalls = [
      apiMod.call('config_get', {}),
      apiMod.call('config_get', {})
    ]
    const authCalls = [
      apiMod.call('auth_status', {})
    ]

    const [modelResults, , authResults] = await Promise.all([
      Promise.all(modelCalls).then((res) => ({ res, ms: performance.now() - tStart })),
      Promise.all(configCalls).then((res) => ({ res, ms: performance.now() - tStart })),
      Promise.all(authCalls).then((res) => ({ res, ms: performance.now() - tStart }))
    ])

    const windowReadyMs = performance.now() - tStart

    // Read spawns recorded BEFORE window ready
    let spawnsBeforeReady = 0
    try {
      const { readFileSync } = await import('node:fs')
      spawnsBeforeReady = readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean).length
    } catch { /* no spawns */ }

    // If stale, wait for background refresh to finish so we can observe pushed updates
    let bgEvents = 0
    if (config.cacheState === 'stale' && config.waitBg) {
      await new Promise((r) => setTimeout(r, config.delayMs + 400))
      bgEvents = busEvents.length
    }

    db.openDb().close()

    return {
      name: config.name,
      modelsReadyMs: Number(modelResults.ms.toFixed(3)),
      authReadyMs: Number(authResults.ms.toFixed(3)),
      windowReadyMs: Number(windowReadyMs.toFixed(3)),
      modelsCount: modelResults.res[0]?.models?.length ?? 0,
      authOk: !!authResults.res[0]?.claude?.ok && !!authResults.res[0]?.codex?.ok,
      ipcCounts,
      spawnsBeforeReady,
      sdkImportedBeforeReady: sdkImported && windowReadyMs > sdkImportMs,
      sdkImportMs: Number(sdkImportMs.toFixed(2)),
      bgPushEvents: bgEvents
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (isWorker) {
  const payload = JSON.parse(process.env.JARVIS_BENCH_CONFIG)
  const result = await runWorkerScenario(payload)
  process.stdout.write(JSON.stringify(result) + '\n')
  process.exit(0)
}

const scenarios = [
  { name: 'Warm fresh cache (codex, 1s CLI)', provider: 'codex', cacheState: 'fresh', mode: 'ok', delayMs: 1000, catalogSize: 4, extraKvRows: 0 },
  { name: 'Warm fresh cache (claude + SDK, 1s CLI)', provider: 'claude', cacheState: 'fresh', mode: 'ok', delayMs: 1000, catalogSize: 4, extraKvRows: 0 },
  { name: 'Stale cache SWR (codex, 1s CLI)', provider: 'codex', cacheState: 'stale', mode: 'ok', delayMs: 1000, catalogSize: 4, extraKvRows: 0, waitBg: true },
  { name: 'Slow network (codex, 3s CLI)', provider: 'codex', cacheState: 'stale', mode: 'ok', delayMs: 3000, catalogSize: 4, extraKvRows: 0 },
  { name: 'Dropped connection (codex, 3s fail)', provider: 'codex', cacheState: 'stale', mode: 'dropped', delayMs: 3000, catalogSize: 4, extraKvRows: 0 },
  { name: 'Huge account (10k KV rows, 500 models)', provider: 'codex', cacheState: 'fresh', mode: 'ok', delayMs: 1000, catalogSize: 500, extraKvRows: 10000 },
  { name: 'Concurrent burst (10x window open)', provider: 'codex', cacheState: 'stale', mode: 'ok', delayMs: 1000, catalogSize: 4, extraKvRows: 0, concurrency: 5 },
  { name: 'First-ever launch (no cache, 1s CLI)', provider: 'codex', cacheState: 'empty', mode: 'ok', delayMs: 1000, catalogSize: 4, extraKvRows: 0 }
]

const script = resolve('tests/models-auth-startup.bench.mjs')
const results = []
for (const s of scenarios) {
  const out = execFileSync(process.execPath, [script, '--worker'], {
    env: { ...process.env, JARVIS_BENCH_CONFIG: JSON.stringify(s) },
    encoding: 'utf8',
    timeout: 60_000
  })
  const lines = out.trim().split('\n')
  results.push(JSON.parse(lines[lines.length - 1]))
}

console.log('\n=== Cold Window-Open Models & Auth Benchmark ===')
for (const r of results) {
  console.log(
    `${r.name.padEnd(42)} | models: ${String(r.modelsReadyMs).padStart(8)} ms | auth: ${String(r.authReadyMs).padStart(8)} ms | ready: ${String(r.windowReadyMs).padStart(8)} ms | spawns: ${r.spawnsBeforeReady} | IPC(cfg/mod/auth): ${r.ipcCounts.config_get}/${r.ipcCounts.models_list}/${r.ipcCounts.auth_status} | SDK: ${r.sdkImportMs}ms | bgPush: ${r.bgPushEvents}`
  )
}
console.log('\nJSON:', JSON.stringify(results))
