import http from 'node:http'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { DatabaseSync } from 'node:sqlite'
import { bothPaths, loadModule, OPS, opsMocks } from './load-module.mjs'

const CDP_URL = process.env.CDP_URL ?? 'http://localhost:29229'
const args = new Set(process.argv.slice(2))
const delayArg = process.argv.find((a) => a.startsWith('--delay-ms='))
const IPC_DELAY_MS = delayArg ? Number(delayArg.split('=')[1]) : 0
const INCLUDE_HUGE = !args.has('--no-huge')
const TURNS_LIST = INCLUDE_HUGE ? [20, 100, 300, 500, 2000] : [20, 100, 300, 500]
const ITERATIONS = Number(process.env.BENCH_ITERS ?? 3)

const SAMPLE_MD = (turn) => [
  `## Turn ${turn} summary`,
  '',
  `Reviewed \`src/main/ops/run-ops.ts\` and verified **${turn}** checkpoints:`,
  '',
  '- Checked `runs_list` index usage on `(conversation_key, created_at DESC)`',
  '- Verified `runs_events_many` payload size and event ordering',
  '',
  '```ts',
  `export function turn${turn}(id: string): number { return id.length + ${turn} }`,
  '```',
  '',
  '| Metric | Value |',
  '| --- | ---: |',
  `| Turn | ${turn} |`,
  `| Events | 12 |`
].join('\n')

async function createDb() {
  const sql = new DatabaseSync(':memory:')
  let queryCount = 0
  const origPrepare = sql.prepare.bind(sql)
  sql.prepare = (text) => {
    const st = origPrepare(text)
    const origAll = st.all.bind(st)
    st.all = (...a) => { queryCount++; return origAll(...a) }
    const origGet = st.get.bind(st)
    st.get = (...a) => { queryCount++; return origGet(...a) }
    return st
  }
  class Adapter { constructor() { return sql } }
  sql.pragma = (pragma, options) => options?.simple
    ? Object.values(origPrepare(`PRAGMA ${pragma}`).get())[0]
    : sql.exec(`PRAGMA ${pragma}`)
  sql.transaction = (fn) => () => {
    sql.exec('BEGIN')
    try { fn(); sql.exec('COMMIT') } catch (err) { sql.exec('ROLLBACK'); throw err }
  }
  const db = await loadModule('src/main/db.ts', {
    'better-sqlite3': { default: Adapter },
    './paths': { paths: { db: ':memory:' } },
    './bus': { bus: { emit() {} } }
  })
  db.openDb()
  return { db, sql, resetQueries: () => { queryCount = 0 }, getQueries: () => queryCount }
}

function seedThread(db, sql, key, turns) {
  const baseTs = 1_700_000_000_000
  const insertRun = sql.prepare(
    `INSERT INTO runs (id, title, provider, model, status, trigger, trigger_ref, conversation_key, cwd, prompt, session_id, parent_run_id, result, error, usage, created_at, started_at, finished_at)
     VALUES (?, ?, 'claude', 'sonnet', 'succeeded', 'ui', NULL, ?, '/tmp/repo', ?, NULL, NULL, 'ok', NULL, '{"inputTokens":1200,"outputTokens":450}', ?, ?, ?)`
  )
  const insertEvent = sql.prepare(
    'INSERT INTO events (run_id, seq, ts, type, data) VALUES (?, ?, ?, ?, ?)'
  )
  sql.exec('BEGIN')
  try {
    for (let i = 0; i < turns; i++) {
      const id = `${key}-r${String(i).padStart(4, '0')}`
      const ts = baseTs + i * 1000
      const prompt = `Turn ${i}: check status and summarize changes in module ${i}`
      insertRun.run(id, i === 0 ? `Thread ${turns} turns` : prompt, key, prompt, ts, ts, ts + 800)
      let seq = 0
      insertEvent.run(id, ++seq, ts + 1, 'user', JSON.stringify({ text: prompt }))
      insertEvent.run(id, ++seq, ts + 10, 'thinking', JSON.stringify({ text: `Analyzing turn ${i} context and checking files.` }))
      for (let t = 0; t < 4; t++) {
        const callId = `${id}-t${t}`
        insertEvent.run(id, ++seq, ts + 20 + t * 20, 'tool_call', JSON.stringify({ id: callId, name: t % 2 === 0 ? 'Read' : 'Bash', input: { path: `src/file${t}.ts`, command: `git status --short #${i}` } }))
        insertEvent.run(id, ++seq, ts + 30 + t * 20, 'tool_result', JSON.stringify({ id: callId, output: `OK output for turn ${i} tool ${t}\n`.repeat(4) }))
      }
      insertEvent.run(id, ++seq, ts + 200, 'text', JSON.stringify({ text: `Intermediate progress note for turn ${i}.` }))
      insertEvent.run(id, ++seq, ts + 500, 'text', JSON.stringify({ text: SAMPLE_MD(i) }))
    }
    sql.exec('COMMIT')
  } catch (err) {
    sql.exec('ROLLBACK')
    throw err
  }
}

async function createOps(db) {
  const config = await loadModule('src/main/config.ts', { './db': { audit() {} } })
  const mocks = opsMocks()
  delete mocks['./chat-defaults']
  const api = await loadModule(OPS, bothPaths({
    ...mocks,
    electron: { shell: {} },
    './config': { ...config, cfg: () => ({ defaultProvider: 'claude', defaultCwd: '/tmp/repo', providers: { claude: { model: 'sonnet' }, codex: { model: 'gpt-5' } } }), files: {} },
    './db': { ...mocks['./db'], ...db },
    './model-commands': { chatModel: () => null, parseModelCommand: () => null },
    './runs': { ...mocks['./runs'], activeRunIds: () => [] },
    './models': { ...mocks['./models'], listModels: async () => ({ models: [], live: false }) },
    './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
  }))
  return api
}

async function buildRendererBundle() {
  const entry = `
    import React, { useState, useEffect } from 'react'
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

async function openCdpTab(url) {
  const res = await fetch(`${CDP_URL}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })
  if (!res.ok) throw new Error(`CDP /json/new failed: ${res.status}`)
  const target = await res.json()
  const cdp = new CdpClient(target.webSocketDebuggerUrl)
  await cdp.ready
  return { target, cdp }
}

async function closeCdpTab(target, cdp) {
  cdp.close()
  await fetch(`${CDP_URL}/json/close/${target.id}`).catch(() => {})
}

const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

async function main() {
  const { db, sql, resetQueries, getQueries } = await createDb()
  const api = await createOps(db)

  for (const turns of TURNS_LIST) {
    seedThread(db, sql, `ui:bench-${turns}`, turns)
  }
  // Background conversations so DB indexes are realistic (50 extra threads x 10 turns = 500 runs)
  for (let c = 0; c < 50; c++) {
    seedThread(db, sql, `ui:bg-${c}`, 10)
  }

  let ipcStats = { calls: [], bytes: 0, dbMs: 0, queries: 0 }
  const resetStats = () => { ipcStats = { calls: [], bytes: 0, dbMs: 0, queries: 0 } }

  const bundleJs = await buildRendererBundle()
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body,#root{margin:0;padding:0;height:100%;font-family:system-ui,sans-serif;}
    .overflow-y-auto{overflow-y:auto;} .h-full{height:100%;} .flex{display:flex;} .flex-1{flex:1;} .flex-col{flex-direction:column;} .min-h-0{min-height:0;}
  </style></head><body><div id="root"></div><script>
    window.__pendingIpc = 0;
    window.__eventsDone = 0;
    window.__ipcDoneResolvers = [];
    window.ea = {
      async invoke(op, args) {
        window.__pendingIpc++;
        try {
          const r = await fetch('/ipc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, args }) });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error || 'IPC error');
          if (op === 'runs_events_many') window.__eventsDone++;
          return j.result;
        } finally {
          window.__pendingIpc--;
          const rs = window.__ipcDoneResolvers.splice(0);
          for (const fn of rs) fn();
        }
      },
      on() { return () => {}; },
      onNavigate() { return () => {}; },
      openDesktop: async () => {}, togglePanel: async () => {}, hidePanel: async () => {}, open: async () => '', reveal: async () => {}
    };
  </script><script type="module" src="/app.js"></script></body></html>`

  const server = http.createServer(async (req, res) => {
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' })
      res.end(bundleJs)
      return
    }
    if (req.url === '/ipc' && req.method === 'POST') {
      const chunks = []
      for await (const ch of req) chunks.push(ch)
      const { op, args: opArgs } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (IPC_DELAY_MS > 0) await new Promise((r) => setTimeout(r, IPC_DELAY_MS))
      let result
      try {
        resetQueries()
        const t0 = performance.now()
        if (op === 'config_get') result = { defaultProvider: 'claude', defaultCwd: '/tmp/repo', providers: { claude: { model: 'sonnet' }, codex: { model: 'gpt-5' } } }
        else if (op === 'models_list') result = { models: [], live: false }
        else result = await api.invoke(op, opArgs ?? {}, { actor: 'user', admin: true })
        const dt = performance.now() - t0
        const body = JSON.stringify({ result })
        if (op === 'runs_list' || op === 'runs_events_many' || op === 'chat_model_get') {
          ipcStats.calls.push(op)
          ipcStats.bytes += Buffer.byteLength(body, 'utf8')
          ipcStats.dbMs += dt
          ipcStats.queries += getQueries()
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(body)
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: err.message }))
      }
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(html)
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  let chromeAvailable = false
  try {
    const v = await fetch(`${CDP_URL}/json/version`)
    chromeAvailable = v.ok
  } catch { chromeAvailable = false }

  const results = []
  if (chromeAvailable) {
    const { target, cdp } = await openCdpTab(baseUrl)
    try {
      await cdp.send('Runtime.enable')
      // Wait for React harness mount
      for (let i = 0; i < 50; i++) {
        const r = await cdp.send('Runtime.evaluate', { expression: 'typeof window.__openChat === "function"', returnByValue: true })
        if (r.result.value) break
        await new Promise((x) => setTimeout(x, 50))
      }

      for (const throttle of [1, 4]) {
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })
        for (const turns of TURNS_LIST) {
          if (throttle === 4 && turns === 2000) continue
          const openSamples = []
          const dbSamples = []
          let domNodes = 0
          let ipcBytes = 0
          let sqlQueries = 0

          for (let iter = 0; iter < ITERATIONS; iter++) {
            // Reset to empty /chat first
            await cdp.send('Runtime.evaluate', {
              expression: `(async () => {
                window.__openChat('/chat');
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
              })()`,
              awaitPromise: true
            })
            resetStats()
            const key = `ui:bench-${turns}`
            const evalRes = await cdp.send('Runtime.evaluate', {
              expression: `(async () => {
                const targetEvents = window.__eventsDone + 1;
                const t0 = performance.now();
                window.__openChat('/chat/' + encodeURIComponent(${JSON.stringify(key)}));
                while (window.__eventsDone < targetEvents || window.__pendingIpc > 0) {
                  await new Promise(r => window.__ipcDoneResolvers.push(r));
                }
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                const ms = performance.now() - t0;
                const scroller = document.querySelector('section .overflow-y-auto');
                const nodes = scroller ? scroller.querySelectorAll('*').length : document.querySelectorAll('*').length;
                return { ms, nodes };
              })()`,
              awaitPromise: true,
              returnByValue: true
            })
            const { ms, nodes } = evalRes.result.value
            openSamples.push(ms)
            dbSamples.push(ipcStats.dbMs)
            domNodes = nodes
            ipcBytes = ipcStats.bytes
            sqlQueries = ipcStats.queries
          }

          results.push({
            turns,
            cpuThrottle: throttle,
            ipcDelayMs: IPC_DELAY_MS,
            openMs: Number(median(openSamples).toFixed(2)),
            dbMs: Number(median(dbSamples).toFixed(2)),
            ipcKB: Number((ipcBytes / 1024).toFixed(1)),
            domNodes,
            sqlQueries
          })
        }
      }
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
    } finally {
      await closeCdpTab(target, cdp)
    }
  }

  server.close()
  sql.close()

  const headline = results.find((r) => r.turns === 500 && r.cpuThrottle === 1) ?? results[results.length - 1]
  console.error('\n| Turns | CPU | IPC Delay | Open (ms) | DB (ms) | IPC (KB) | DOM Nodes | SQL Queries |')
  console.error('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const r of results) {
    console.error(`| ${r.turns} | ${r.cpuThrottle}x | ${r.ipcDelayMs}ms | ${r.openMs} | ${r.dbMs} | ${r.ipcKB} | ${r.domNodes} | ${r.sqlQueries} |`)
  }
  console.log(JSON.stringify({ value: headline?.openMs ?? 0, lowerIsBetter: true, results }))
}

main().catch((err) => { console.error(err); process.exit(1) })
