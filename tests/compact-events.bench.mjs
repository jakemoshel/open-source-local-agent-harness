import http from 'node:http'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import Database from 'better-sqlite3'
import { bothPaths, loadModule, OPS, opsMocks } from './load-module.mjs'

const CDP_URL = process.env.CDP_URL ?? 'http://localhost:29229'
const args = new Set(process.argv.slice(2))
const delayArg = process.argv.find((a) => a.startsWith('--delay-ms='))
const IPC_DELAY_MS = delayArg ? Number(delayArg.split('=')[1]) : 0
const SKIP_CDP = args.has('--no-cdp')
const SKIP_HUGE = args.has('--no-huge')
const ITERS = Number(process.env.BENCH_ITERS ?? 5)
const CDP_ITERS = Number(process.env.BENCH_CDP_ITERS ?? 3)

const OUTPUT_SIZES = [
  { label: '16.5KB', bytes: 16_500 },
  { label: '50KB', bytes: 50_000 },
  { label: '100KB', bytes: 100_000 }
]

const SAMPLE_MD = (turn) => [
  `## Turn ${turn} summary`,
  '',
  `Checked \`src/main/ops/run-ops.ts\` across **${turn}** checkpoints:`,
  '- Verified `runs_list` pagination and `runs_events_many` payload',
  '- Confirmed tool results remain accessible on expand'
].join('\n')

function makeToolOutput(bytes, turn, toolIdx) {
  const line = `[turn=${turn} tool=${toolIdx}] 2026-12-25T22:00:00Z INFO src/main/db.ts:652 scanned row payload chunk ok\n`
  return line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes)
}

async function createDb() {
  const sql = new Database(':memory:')
  class Adapter { constructor() { return sql } }
  const db = await loadModule('src/main/db.ts', {
    'better-sqlite3': { default: Adapter },
    './paths': { paths: { db: ':memory:' } },
    './bus': { bus: { emit() {} } }
  })
  db.openDb()
  return { db, sql }
}

function seedThread(sql, key, turns, toolsPerTurn, outputBytes) {
  const baseTs = 1_700_000_000_000
  const insertRun = sql.prepare(
    `INSERT INTO runs (id, title, provider, model, status, trigger, trigger_ref, conversation_key, cwd, prompt, session_id, parent_run_id, result, error, usage, created_at, started_at, finished_at)
     VALUES (?, ?, 'claude', 'sonnet', 'succeeded', 'ui', NULL, ?, '/tmp/repo', ?, NULL, NULL, 'ok', NULL, '{"inputTokens":1200,"outputTokens":450}', ?, ?, ?)`
  )
  const insertEvent = sql.prepare(
    'INSERT INTO events (run_id, seq, ts, type, data) VALUES (?, ?, ?, ?, ?)'
  )
  const runIds = []
  const systemInit = JSON.stringify({
    subtype: 'init',
    provider: 'claude',
    tools: Array.from({ length: 40 }, (_, i) => `mcp__harness__tool_${i}`),
    mcp_servers: [{ name: 'harness', status: 'connected' }]
  })

  const tx = sql.transaction(() => {
    for (let i = 0; i < turns; i++) {
      const id = `${key}-r${String(i).padStart(4, '0')}`
      runIds.push(id)
      const ts = baseTs + i * 1000
      const prompt = `Turn ${i}: inspect module ${i} and verify logs`
      insertRun.run(id, i === 0 ? `Thread ${key}` : prompt, key, prompt, ts, ts, ts + 800)
      let seq = 0
      insertEvent.run(id, ++seq, ts + 1, 'status', JSON.stringify({ status: 'running' }))
      insertEvent.run(id, ++seq, ts + 2, 'system', systemInit)
      insertEvent.run(id, ++seq, ts + 3, 'user', JSON.stringify({ text: prompt }))
      insertEvent.run(id, ++seq, ts + 5, 'thinking', JSON.stringify({ text: `Planning checks for turn ${i}.` }))
      for (let t = 0; t < toolsPerTurn; t++) {
        const callId = `${id}-t${t}`
        insertEvent.run(id, ++seq, ts + 10 + t * 20, 'tool_call', JSON.stringify({
          id: callId,
          name: t % 2 === 0 ? 'Read' : 'Bash',
          input: t % 2 === 0 ? { file_path: `src/module${t}.ts` } : { command: `git log -n 20 --stat #${i}` }
        }))
        insertEvent.run(id, ++seq, ts + 20 + t * 20, 'tool_result', JSON.stringify({
          id: callId,
          output: makeToolOutput(outputBytes, i, t),
          isError: false
        }))
        insertEvent.run(id, ++seq, ts + 25 + t * 20, 'usage', JSON.stringify({ inputTokens: 1200 + t * 100, outputTokens: 150 + t * 20, cachedInputTokens: 900 }))
      }
      insertEvent.run(id, ++seq, ts + 500, 'text', JSON.stringify({ text: SAMPLE_MD(i) }))
      insertEvent.run(id, ++seq, ts + 700, 'usage', JSON.stringify({ inputTokens: 2400, outputTokens: 450, cachedInputTokens: 1800 }))
      insertEvent.run(id, ++seq, ts + 800, 'status', JSON.stringify({ status: 'succeeded' }))
    }
  })
  tx()
  return runIds
}

async function createOps(db) {
  const config = await loadModule('src/main/config.ts', { './db': { audit() {} } })
  const mocks = opsMocks()
  delete mocks['./chat-defaults']
  return loadModule(OPS, bothPaths({
    ...mocks,
    electron: { shell: {} },
    './config': { ...config, cfg: () => ({ defaultProvider: 'claude', defaultCwd: '/tmp/repo', providers: { claude: { model: 'sonnet' }, codex: { model: 'gpt-5' } } }), files: {} },
    './db': { ...mocks['./db'], ...db },
    './model-commands': { chatModel: () => null, parseModelCommand: () => null },
    './runs': { ...mocks['./runs'], activeRunIds: () => [] },
    './models': { ...mocks['./models'], listModels: async () => ({ models: [], live: false }) },
    './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
  }))
}

const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

async function measureRpc(api, opName, opArgs, iters = ITERS) {
  const times = []
  let bytes = 0
  let totalEvents = 0
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now()
    const res = await api.invoke(opName, opArgs, { actor: 'user', admin: true })
    const json = JSON.stringify(res)
    const parsed = JSON.parse(json)
    const dt = performance.now() - t0
    times.push(dt)
    bytes = Buffer.byteLength(json, 'utf8')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      totalEvents = Object.values(parsed).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0)
    }
  }
  return { ms: median(times), kb: bytes / 1024, events: totalEvents }
}

async function buildRendererBundle() {
  const entry = `
    import React, { useEffect } from 'react'
    import { createRoot } from 'react-dom/client'
    import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
    import { ToastProvider } from '@/components/toast'
    import { Chat } from '@/pages/Chat'

    function Harness() {
      const navigate = useNavigate()
      useEffect(() => {
        window.__openChat = (path) => navigate(path)
      }, [navigate])
      return (
        <div style={{ height: '100vh', width: '100vw', display: 'flex', flexDirection: 'column' }}>
          <Routes>
            <Route path="/chat" element={<Chat />} />
            <Route path="/chat/:key" element={<Chat />} />
          </Routes>
        </div>
      )
    }

    createRoot(document.getElementById('root')).render(
      <MemoryRouter initialEntries={['/chat']}>
        <ToastProvider>
          <Harness />
        </ToastProvider>
      </MemoryRouter>
    )
  `
  const result = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
    alias: {
      '@': resolve('src/renderer/src'),
      '@shared': resolve('src/shared')
    },
    plugins: [{
      name: 'bench-assets',
      setup(b) {
        b.onResolve({ filter: /\.(png|svg|css)$/ }, ({ path }) => ({ path, namespace: 'asset' }))
        b.onLoad({ filter: /.*/, namespace: 'asset' }, () => ({ contents: "export default ''" }))
      }
    }]
  })
  return result.outputFiles[0].text
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.id = 0
    this.pending = new Map()
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true })
      this.ws.addEventListener('error', rej, { once: true })
    })
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
  }
  async send(method, params = {}) {
    await this.ready
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  close() { this.ws.close() }
}

async function runCdpBench(api) {
  let versionOk = false
  try {
    const r = await fetch(`${CDP_URL}/json/version`)
    versionOk = r.ok
  } catch { versionOk = false }
  if (!versionOk) {
    console.log('\n[CDP] Chrome CDP not reachable at', CDP_URL, '— skipping browser TTI benchmark')
    return
  }

  let lastEventsBytes = 0
  let lastCompactFlag = null
  const bundleJs = await buildRendererBundle()
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body,#root{margin:0;padding:0;height:100%;font-family:system-ui,sans-serif;}
    .overflow-y-auto{overflow-y:auto;} .h-full{height:100%;} .flex{display:flex;} .flex-1{flex:1;} .flex-col{flex-direction:column;} .min-h-0{min-height:0;}
  </style></head><body><div id="root"></div><script>
    window.__eventsDone = 0;
    window.ea = {
      async invoke(op, args) {
        const r = await fetch('/ipc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, args }) });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || 'IPC error');
        if (op === 'runs_events_many') window.__eventsDone++;
        return j.result;
      },
      on() { return () => {}; },
      onNavigate() { return () => {}; },
      openDesktop: async () => {}, togglePanel: async () => {}, hidePanel: async () => {}, open: async () => '', reveal: async () => {}
    };
  </script><script type="module" src="/app.js"></script></body></html>`

  const server = http.createServer(async (req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(html)
      return
    }
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' })
      res.end(bundleJs)
      return
    }
    if (req.url === '/ipc' && req.method === 'POST') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const { op, args: opArgs } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (IPC_DELAY_MS > 0) await new Promise((r) => setTimeout(r, IPC_DELAY_MS))
      try {
        let result
        if (op === 'config_get') result = { defaultProvider: 'claude', defaultCwd: '/tmp/repo', providers: { claude: { model: 'sonnet' }, codex: { model: 'gpt-5' } } }
        else if (op === 'models_list') result = { models: [], live: false }
        else result = await api.invoke(op, opArgs ?? {}, { actor: 'user', admin: true })
        const body = JSON.stringify({ result })
        if (op === 'runs_events_many') {
          lastEventsBytes = Buffer.byteLength(body, 'utf8')
          lastCompactFlag = Boolean(opArgs?.compact)
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(body)
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(err?.message ?? err) }))
      }
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}/`

  console.log(`\n=== Browser CDP TTI & Heap (20 turns x 8 tools, IPC delay=${IPC_DELAY_MS}ms) ===`)
  for (const sz of ['16.5KB', '50KB']) {
    const key = `ui:scale-${sz}`
    for (const rate of [1, 4, 6]) {
      const ttis = []
      const heaps = []
      for (let iter = 0; iter < CDP_ITERS; iter++) {
        const tabRes = await fetch(`${CDP_URL}/json/new?${encodeURIComponent(baseUrl)}`, { method: 'PUT' })
        const target = await tabRes.json()
        const cdp = new CdpClient(target.webSocketDebuggerUrl)
        try {
          await cdp.ready
          await cdp.send('Runtime.enable')
          await cdp.send('Performance.enable')
          // Wait for __openChat to mount
          await cdp.send('Runtime.evaluate', {
            expression: `new Promise(r => { const f = () => window.__openChat ? r(true) : setTimeout(f, 20); f(); })`,
            awaitPromise: true
          })
          await cdp.send('Emulation.setCPUThrottlingRate', { rate })
          const evalRes = await cdp.send('Runtime.evaluate', {
            expression: `new Promise(resolve => {
              const startCount = window.__eventsDone;
              const t0 = performance.now();
              window.__openChat('/chat/' + encodeURIComponent(${JSON.stringify(key)}));
              const poll = () => {
                if (window.__eventsDone > startCount && document.querySelectorAll('[data-run-id]').length >= 20) {
                  requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - t0)));
                } else {
                  setTimeout(poll, 10);
                }
              };
              poll();
            })`,
            awaitPromise: true,
            returnByValue: true
          })
          ttis.push(evalRes.result.value)
          const metrics = await cdp.send('Performance.getMetrics')
          const heap = metrics.metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0
          heaps.push(heap / (1024 * 1024))
        } finally {
          cdp.close()
          await fetch(`${CDP_URL}/json/close/${target.id}`).catch(() => {})
        }
      }
      console.log(
        `  output=${sz.padEnd(6)} cpu=${rate}x | compact=${String(lastCompactFlag).padEnd(5)} | payload=${(lastEventsBytes / 1024).toFixed(1).padStart(7)} KB | TTI=${median(ttis).toFixed(1).padStart(7)} ms | JSHeap=${median(heaps).toFixed(2).padStart(6)} MB`
      )
    }
  }
  server.close()
}

async function main() {
  const { db, sql } = await createDb()
  const api = await createOps(db)

  const supportsCompact = typeof db.getEvent === 'function'

  console.log(`=== DB + IPC Scaling (20 turns x 8 tools/turn, compact_supported=${supportsCompact}) ===`)
  const threadRunIds = {}
  for (const { label, bytes } of OUTPUT_SIZES) {
    const ids = seedThread(sql, `ui:scale-${label}`, 20, 8, bytes)
    threadRunIds[label] = ids
    const full = await measureRpc(api, 'runs_events_many', { ids })
    if (supportsCompact) {
      const compact = await measureRpc(api, 'runs_events_many', { ids, compact: true })
      const single = await measureRpc(api, 'runs_event_get', { id: ids[0], seq: 6 })
      console.log(
        `  ${label.padEnd(6)} | full: ${full.kb.toFixed(1).padStart(8)} KB (${full.events} ev, ${full.ms.toFixed(2).padStart(6)} ms) | compact: ${compact.kb.toFixed(1).padStart(6)} KB (${compact.events} ev, ${compact.ms.toFixed(2).padStart(5)} ms) | ratio: ${(full.kb / compact.kb).toFixed(1)}x bytes, ${(full.ms / compact.ms).toFixed(1)}x ms | lazy expand: ${single.ms.toFixed(2)} ms (${single.kb.toFixed(1)} KB)`
      )
    } else {
      console.log(
        `  ${label.padEnd(6)} | full: ${full.kb.toFixed(1).padStart(8)} KB (${full.events} ev, ${full.ms.toFixed(2).padStart(6)} ms)`
      )
    }
  }

  if (!SKIP_CDP) {
    await runCdpBench(api)
  }

  if (!SKIP_HUGE) {
    console.log('\n=== Bad Condition: Huge Account (100 extra threads x 20 turns = 2,000 runs, ~40K events + 500-run batch) ===')
    const hugeIds = seedThread(sql, 'ui:huge-500', 500, 4, 16_500)
    for (let c = 0; c < 100; c++) seedThread(sql, `ui:bg-${c}`, 20, 2, 4_000)

    const open20Full = await measureRpc(api, 'runs_events_many', { ids: threadRunIds['16.5KB'] })
    const batch500Full = await measureRpc(api, 'runs_events_many', { ids: hugeIds }, 2)
    if (supportsCompact) {
      const open20Compact = await measureRpc(api, 'runs_events_many', { ids: threadRunIds['16.5KB'], compact: true })
      const batch500Compact = await measureRpc(api, 'runs_events_many', { ids: hugeIds, compact: true }, 2)
      console.log(`  20-turn open on huge DB | full: ${open20Full.kb.toFixed(1)} KB (${open20Full.ms.toFixed(2)} ms) | compact: ${open20Compact.kb.toFixed(1)} KB (${open20Compact.ms.toFixed(2)} ms) | ${(open20Full.kb / open20Compact.kb).toFixed(1)}x bytes, ${(open20Full.ms / open20Compact.ms).toFixed(1)}x ms`)
      console.log(`  500-run batch (deep-link max) | full: ${batch500Full.kb.toFixed(1)} KB (${batch500Full.ms.toFixed(2)} ms) | compact: ${batch500Compact.kb.toFixed(1)} KB (${batch500Compact.ms.toFixed(2)} ms) | ${(batch500Full.kb / batch500Compact.kb).toFixed(1)}x bytes, ${(batch500Full.ms / batch500Compact.ms).toFixed(1)}x ms`)
    } else {
      console.log(`  20-turn open on huge DB | full: ${open20Full.kb.toFixed(1)} KB (${open20Full.ms.toFixed(2)} ms)`)
      console.log(`  500-run batch (deep-link max) | full: ${batch500Full.kb.toFixed(1)} KB (${batch500Full.ms.toFixed(2)} ms)`)
    }

    console.log('\n=== Bad Condition: Concurrent Reads + Active Writes (8 parallel reads + 20 appends) ===')
    const targetIds = threadRunIds['16.5KB']
    const t0 = performance.now()
    const ops = []
    for (let r = 0; r < 8; r++) {
      ops.push(api.invoke('runs_events_many', supportsCompact ? { ids: targetIds, compact: true } : { ids: targetIds }, { actor: 'user', admin: true }))
    }
    for (let w = 0; w < 20; w++) {
      ops.push(Promise.resolve().then(() => db.appendEvent(targetIds[w % targetIds.length], 'tool_result', { id: `live-${w}`, output: makeToolOutput(16_500, w, 99), isError: false })))
    }
    await Promise.all(ops)
    console.log(`  8 reads + 20 appends completed in ${(performance.now() - t0).toFixed(2)} ms (mode=${supportsCompact ? 'compact' : 'full'})`)
  }
}

main().catch((err) => { console.error(err); process.exit(1) })
