import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { serialize } from 'node:v8'
import { loadModule } from './load-module.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const RENDERER_DIR = join(ROOT, 'out/renderer')
const CDP_URL = process.env.CDP_URL || 'http://127.0.0.1:29229'
const THROTTLES = (process.env.BENCH_THROTTLES ?? '1,4,6').split(',').map(Number)
const BROWSER_RUNS = Number(process.env.BENCH_BROWSER_RUNS ?? 5)
const DB_ITERS = Number(process.env.BENCH_DB_ITERS ?? 40)
const FORCE_BASELINE = process.argv.includes('--baseline')
const SKIP_BROWSER = process.argv.includes('--no-browser')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function kb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`
}

function measureAssets(entryHtmlName) {
  const htmlPath = join(RENDERER_DIR, entryHtmlName)
  const html = readFileSync(htmlPath, 'utf8')
  const htmlBytes = Buffer.byteLength(html)

  const jsFiles = new Set()
  const cssFiles = new Set()
  for (const m of html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)) {
    const rel = m[1]
    if (rel.endsWith('.js')) jsFiles.add(rel)
    if (rel.endsWith('.css')) cssFiles.add(rel)
  }

  let jsBytes = 0
  for (const f of jsFiles) jsBytes += statSync(join(RENDERER_DIR, f)).size

  let cssBytes = 0
  const fontFiles = new Set()
  for (const f of cssFiles) {
    const p = join(RENDERER_DIR, f)
    cssBytes += statSync(p).size
    const css = readFileSync(p, 'utf8')
    for (const m of css.matchAll(/url\((?:['"])?\.\/([^)'"]+\.woff2)(?:['"])?\)/g)) {
      fontFiles.add(join('assets', m[1]))
    }
  }

  let fontBytes = 0
  for (const f of fontFiles) {
    const p = join(RENDERER_DIR, f)
    if (existsSync(p)) fontBytes += statSync(p).size
  }

  return {
    entry: entryHtmlName,
    htmlBytes,
    jsFiles: [...jsFiles],
    jsBytes,
    cssFiles: [...cssFiles],
    cssBytes,
    fontFiles: [...fontFiles],
    fontBytes,
    totalBytes: htmlBytes + jsBytes + cssBytes + fontBytes
  }
}

function seedRuns(db, { total, activeWaiting, activeRunning, activeQueued, promptChars, resultChars }) {
  const now = Date.now()
  const dayMs = 86_400_000
  const promptPad = 'P'.repeat(promptChars)
  const resultPad = 'R'.repeat(resultChars)
  const insert = db.prepare(`
    INSERT INTO runs (
      id, title, provider, model, status, trigger, trigger_ref, conversation_key,
      cwd, prompt, session_id, parent_run_id, result, error, usage,
      created_at, started_at, finished_at
    ) VALUES (
      @id, @title, @provider, @model, @status, @trigger, @triggerRef, @conversationKey,
      @cwd, @prompt, @sessionId, @parentRunId, @result, @error, @usage,
      @createdAt, @startedAt, @finishedAt
    )
  `)
  const finishedStatuses = ['succeeded', 'succeeded', 'succeeded', 'failed', 'cancelled']
  const triggers = ['ui', 'imessage', 'slack', 'schedule', 'agent']
  const activeTotal = activeWaiting + activeRunning + activeQueued
  const tx = db.transaction(() => {
    for (let i = 0; i < total; i++) {
      const createdAt = now - Math.floor(((total - i) / total) * 30 * dayMs)
      let status
      const fromEnd = total - 1 - i
      if (fromEnd < activeWaiting) status = 'awaiting_approval'
      else if (fromEnd < activeWaiting + activeRunning) status = 'running'
      else if (fromEnd < activeTotal) status = 'queued'
      else status = finishedStatuses[i % finishedStatuses.length]

      const isActive = fromEnd < activeTotal
      insert.run({
        id: `run-${String(i).padStart(6, '0')}`,
        title: `Task ${i}: investigate deployment metrics and summarize findings`,
        provider: i % 2 === 0 ? 'claude' : 'codex',
        model: i % 2 === 0 ? 'claude-sonnet-4-6' : 'gpt-5.4',
        status,
        trigger: triggers[i % triggers.length],
        triggerRef: null,
        conversationKey: `ui:conv-${i % 100}`,
        cwd: '/Users/tester/repos/open-source-local-agent-harness',
        prompt: `Task ${i} prompt:\n${promptPad}`,
        sessionId: `sess-${i % 100}`,
        parentRunId: null,
        result: isActive ? null : `Task ${i} completed:\n${resultPad}`,
        error: status === 'failed' ? 'Transient provider timeout after 30s' : null,
        usage: JSON.stringify({
          inputTokens: 12000 + (i % 5000),
          outputTokens: 2400 + (i % 1000),
          cachedInputTokens: 9000,
          contextTokens: 24000,
          turns: 3,
          firstOutputMs: 650,
          totalMs: 8400
        }),
        createdAt,
        startedAt: status === 'queued' ? null : createdAt + 120,
        finishedAt: isActive ? null : createdAt + 8500
      })
    }
  })
  tx()
}

async function benchSqliteScenario(label, spec) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-qp-bench-'))
  try {
    const pathsMock = {
      paths: {
        home: dir,
        db: join(dir, 'jarvis.db'),
        logs: join(dir, 'logs')
      }
    }
    const dbMod = await loadModule('src/main/db.ts', { './paths': pathsMock })
    const db = dbMod.openDb()
    seedRuns(db, spec)

    // Baseline: 4 full runs_list queries on QuickPanel mount
    const baselineQuery = () => {
      const r1 = dbMod.listRuns({ status: 'running', limit: 50 })
      const r2 = dbMod.listRuns({ status: 'queued', limit: 50 })
      const r3 = dbMod.listRuns({ status: 'awaiting_approval', limit: 50 })
      const r4 = dbMod.listRuns({ limit: 30 })
      return [r1, r2, r3, r4]
    }

    // Warmup
    for (let i = 0; i < 5; i++) baselineQuery()
    const baseTimes = []
    let baseSample
    for (let i = 0; i < DB_ITERS; i++) {
      const t0 = performance.now()
      baseSample = baselineQuery()
      baseTimes.push(performance.now() - t0)
    }
    const baseJsonBytes = baseSample.reduce((s, r) => s + Buffer.byteLength(JSON.stringify(r)), 0)
    const baseV8Bytes = baseSample.reduce((s, r) => s + serialize(r).byteLength, 0)

    const out = {
      label,
      total: spec.total,
      baseline: {
        ipcCalls: 4,
        sqliteMs: median(baseTimes),
        jsonBytes: baseJsonBytes,
        v8Bytes: baseV8Bytes
      },
      samplePayloads: {
        running: baseSample[0],
        queued: baseSample[1],
        awaiting_approval: baseSample[2],
        latest: baseSample[3]
      }
    }

    if (typeof dbMod.listActiveRunSummaries === 'function') {
      const fixedQuery = () => dbMod.listActiveRunSummaries(150)
      for (let i = 0; i < 5; i++) fixedQuery()
      const fixedTimes = []
      let fixedSample
      for (let i = 0; i < DB_ITERS; i++) {
        const t0 = performance.now()
        fixedSample = fixedQuery()
        fixedTimes.push(performance.now() - t0)
      }
      const recentSample = dbMod.listRecentRunSummaries(30)
      const recentTimes = []
      for (let i = 0; i < DB_ITERS; i++) {
        const t0 = performance.now()
        dbMod.listRecentRunSummaries(30)
        recentTimes.push(performance.now() - t0)
      }
      out.fixed = {
        ipcCalls: 1,
        sqliteMs: median(fixedTimes),
        jsonBytes: Buffer.byteLength(JSON.stringify(fixedSample)),
        v8Bytes: serialize(fixedSample).byteLength,
        recentSqliteMs: median(recentTimes),
        recentJsonBytes: Buffer.byteLength(JSON.stringify(recentSample)),
        recentV8Bytes: serialize(recentSample).byteLength
      }
      out.samplePayloads.activeSummary = fixedSample
      out.samplePayloads.recentSummary = recentSample
    }

    dbMod.closeDb?.()
    return out
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function startStaticServer(rootDir) {
  const safeRoot = resolve(rootDir)
  const safePrefix = safeRoot + sep
  return new Promise((resolvePromise) => {
    const server = createServer((req, res) => {
      let cleanUrl
      try {
        cleanUrl = decodeURIComponent((req.url || '/').split('?')[0])
      } catch {
        res.writeHead(400)
        res.end('Bad Request')
        return
      }
      const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '')
      const filePath = resolve(safeRoot, rel)
      if (!filePath.startsWith(safePrefix)) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      const ext = extname(filePath)
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      })
      res.end(readFileSync(filePath))
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolvePromise({ server, port: addr.port })
    })
  })
}

async function createCdpSession() {
  const res = await fetch(`${CDP_URL}/json/new?about:blank`, { method: 'PUT' })
  if (!res.ok) throw new Error(`CDP /json/new failed: ${res.status}`)
  const target = await res.json()
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resOk, rej) => {
    ws.addEventListener('open', resOk, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })
  let nextId = 1
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data))
    if (msg.id && pending.has(msg.id)) {
      const { resolve: r, reject: j } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) j(new Error(msg.error.message))
      else r(msg.result)
    }
  })
  const send = (method, params = {}) => new Promise((resOk, rej) => {
    const id = nextId++
    pending.set(id, { resolve: resOk, reject: rej })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const close = async () => {
    ws.close()
    await fetch(`${CDP_URL}/json/close/${target.id}`).catch(() => {})
  }
  return { send, close }
}

async function measureBrowserOpen({ port, urlPath, payloads, throttle, ipcDelayMs = 0 }) {
  const cdp = await createCdpSession()
  try {
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Performance.enable')
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })

    const mockScript = `
      (() => {
        const PAYLOADS = ${JSON.stringify(payloads)};
        const DELAY_MS = ${ipcDelayMs};
        window.__ipcLog = [];
        window.ea = {
          invoke(op, args = {}) {
            return new Promise((resolve) => {
              let data;
              if (op === 'runs_active_summary') data = PAYLOADS.activeSummary || [];
              else if (op === 'runs_recent_summary') data = PAYLOADS.recentSummary || [];
              else if (op === 'runs_list') {
                if (args.status === 'running') data = PAYLOADS.running || [];
                else if (args.status === 'queued') data = PAYLOADS.queued || [];
                else if (args.status === 'awaiting_approval') data = PAYLOADS.awaiting_approval || [];
                else data = PAYLOADS.latest || [];
              } else {
                data = [];
              }
              const bytes = JSON.stringify(data).length;
              window.__ipcLog.push({ op, args, bytes });
              const done = () => resolve(structuredClone(data));
              if (DELAY_MS > 0) setTimeout(done, DELAY_MS);
              else queueMicrotask(done);
            });
          },
          openDesktop: () => Promise.resolve(),
          togglePanel: () => Promise.resolve(),
          hidePanel: () => Promise.resolve(),
          open: () => Promise.resolve(''),
          reveal: () => Promise.resolve(),
          on: () => () => {},
          setChannels: () => {},
          onNavigate: () => () => {}
        };
      })();
    `
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: mockScript })

    const fcpList = []
    const readyList = []
    const scriptList = []
    const taskList = []
    let lastIpc = { count: 0, bytes: 0 }

    for (let i = 0; i < BROWSER_RUNS; i++) {
      await cdp.send('Page.navigate', { url: 'about:blank' })
      await new Promise((r) => setTimeout(r, 30))

      const beforeMetrics = await cdp.send('Performance.getMetrics')
      const beforeMap = Object.fromEntries(beforeMetrics.metrics.map((m) => [m.name, m.value]))

      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}${urlPath}` })

      const evalRes = await cdp.send('Runtime.evaluate', {
        awaitPromise: true,
        returnByValue: true,
        expression: `new Promise((resolve, reject) => {
          const deadline = Date.now() + 15000;
          function check() {
            const section = document.querySelector('section.quick-runs');
            const rows = document.querySelectorAll('.quick-run');
            const busy = section ? section.getAttribute('aria-busy') : 'true';
            if (section && busy === 'false' && rows.length > 0) {
              const readyMs = performance.now();
              const fcpEntry = performance.getEntriesByName('first-contentful-paint')[0];
              const fcpMs = fcpEntry ? fcpEntry.startTime : readyMs;
              const ipc = window.__ipcLog || [];
              resolve({
                fcpMs,
                readyMs,
                rows: rows.length,
                ipcCount: ipc.length,
                ipcBytes: ipc.reduce((s, x) => s + x.bytes, 0),
                ops: ipc.map(x => x.op)
              });
              return;
            }
            if (Date.now() > deadline) {
              reject(new Error('Timed out waiting for QuickPanel render'));
              return;
            }
            requestAnimationFrame(check);
          }
          check();
        })`
      })

      const afterMetrics = await cdp.send('Performance.getMetrics')
      const afterMap = Object.fromEntries(afterMetrics.metrics.map((m) => [m.name, m.value]))
      const val = evalRes.result.value
      fcpList.push(val.fcpMs)
      readyList.push(val.readyMs)
      scriptList.push(((afterMap.ScriptDuration ?? 0) - (beforeMap.ScriptDuration ?? 0)) * 1000)
      taskList.push(((afterMap.TaskDuration ?? 0) - (beforeMap.TaskDuration ?? 0)) * 1000)
      lastIpc = { count: val.ipcCount, bytes: val.ipcBytes, ops: val.ops }
    }

    return {
      throttle,
      ipcDelayMs,
      fcpMs: median(fcpList),
      readyMs: median(readyList),
      scriptMs: median(scriptList),
      taskMs: median(taskList),
      ipcCount: lastIpc.count,
      ipcBytes: lastIpc.bytes,
      ops: lastIpc.ops
    }
  } finally {
    await cdp.close()
  }
}

async function verifyBadConditionsInBrowser({ port, urlPath, payloads }) {
  const cdp = await createCdpSession()
  try {
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })

    // Dropped connection on first call, then recovers on Retry + verifies lazy Recent tab click
    const mockScript = `
      (() => {
        const PAYLOADS = ${JSON.stringify(payloads)};
        let failFirst = true;
        window.__ipcLog = [];
        window.ea = {
          invoke(op, args = {}) {
            window.__ipcLog.push({ op, args });
            if (failFirst && (op === 'runs_active_summary' || op === 'runs_list')) {
              failFirst = false;
              return Promise.reject(new Error('IPC channel closed'));
            }
            let data = [];
            if (op === 'runs_active_summary') data = PAYLOADS.activeSummary || [];
            else if (op === 'runs_recent_summary') data = PAYLOADS.recentSummary || [];
            else if (op === 'runs_list') data = args.status ? (PAYLOADS[args.status] || []) : (PAYLOADS.latest || []);
            return Promise.resolve(structuredClone(data));
          },
          openDesktop: () => Promise.resolve(),
          togglePanel: () => Promise.resolve(),
          hidePanel: () => Promise.resolve(),
          open: () => Promise.resolve(''),
          reveal: () => Promise.resolve(),
          on: () => () => {},
          setChannels: () => {},
          onNavigate: () => () => {}
        };
      })();
    `
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: mockScript })
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}${urlPath}` })

    const res = await cdp.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const waitFor = (fn, ms = 5000) => new Promise((resolve, reject) => {
          const end = Date.now() + ms;
          (function poll() {
            const v = fn();
            if (v) return resolve(v);
            if (Date.now() > end) return reject(new Error('timeout'));
            requestAnimationFrame(poll);
          })();
        });
        const retryBtn = await waitFor(() => document.querySelector('.quick-empty[role="alert"] button'));
        const opsBeforeRetry = window.__ipcLog.map(x => x.op);
        retryBtn.click();
        const activeRows = await waitFor(() => {
          const rows = document.querySelectorAll('.quick-run');
          return rows.length > 0 ? rows.length : 0;
        });
        const opsAfterRetry = window.__ipcLog.map(x => x.op);
        const recentBtn = [...document.querySelectorAll('.quick-switch button')].find(b => b.textContent.includes('Recent'));
        recentBtn.click();
        const recentRows = await waitFor(() => {
          const rows = document.querySelectorAll('.quick-run');
          return rows.length > activeRows ? rows.length : 0;
        });
        const opsAfterRecent = window.__ipcLog.map(x => x.op);
        return { opsBeforeRetry, activeRows, opsAfterRetry, recentRows, opsAfterRecent };
      })()`
    })
    return res.result.value
  } finally {
    await cdp.close()
  }
}

async function main() {
  const hasQuickEntry = !FORCE_BASELINE && existsSync(join(RENDERER_DIR, 'quick.html'))
  const entryHtml = hasQuickEntry ? 'quick.html' : 'index.html'
  const urlPath = hasQuickEntry ? '/quick.html' : '/index.html#/quick'

  console.log(`=== QuickPanel Benchmark (${hasQuickEntry ? 'AFTER / dedicated quick.html' : 'BASELINE / index.html#/quick'}) ===`)

  const assets = measureAssets(entryHtml)
  console.log('\n[1] Assets loaded by QuickPanel:')
  console.log(`  Entry: ${assets.entry} (${kb(assets.htmlBytes)})`)
  console.log(`  JS:    ${kb(assets.jsBytes)} (${assets.jsFiles.join(', ')})`)
  console.log(`  CSS:   ${kb(assets.cssBytes)} (${assets.cssFiles.join(', ')})`)
  console.log(`  Fonts: ${kb(assets.fontBytes)} (${assets.fontFiles.join(', ')})`)
  console.log(`  TOTAL: ${kb(assets.totalBytes)} (${assets.totalBytes} bytes)`)

  console.log('\n[2] SQLite + IPC Serialization:')
  const normal = await benchSqliteScenario('Normal (500 runs, 4KB prompt + 6KB result)', {
    total: 500, activeWaiting: 1, activeRunning: 1, activeQueued: 1, promptChars: 4000, resultChars: 6000
  })
  const huge = await benchSqliteScenario('Huge (10,000 runs, 8KB prompt + 12KB result)', {
    total: 10_000, activeWaiting: 2, activeRunning: 5, activeQueued: 3, promptChars: 8000, resultChars: 12000
  })
  const extreme = await benchSqliteScenario('Extreme (50,000 runs, 4KB prompt + 6KB result)', {
    total: 50_000, activeWaiting: 3, activeRunning: 7, activeQueued: 5, promptChars: 4000, resultChars: 6000
  })

  for (const s of [normal, huge, extreme]) {
    console.log(`\n  Scenario: ${s.label}`)
    console.log(`    Baseline (4x runs_list): ${s.baseline.sqliteMs.toFixed(2)} ms | JSON ${kb(s.baseline.jsonBytes)} | V8 IPC ${kb(s.baseline.v8Bytes)}`)
    if (s.fixed) {
      const sqlSpeedup = s.baseline.sqliteMs / Math.max(0.001, s.fixed.sqliteMs)
      const ipcSpeedup = s.baseline.v8Bytes / Math.max(1, s.fixed.v8Bytes)
      console.log(`    Fixed (1x active summary): ${s.fixed.sqliteMs.toFixed(2)} ms (${sqlSpeedup.toFixed(1)}x) | JSON ${kb(s.fixed.jsonBytes)} | V8 IPC ${kb(s.fixed.v8Bytes)} (${ipcSpeedup.toFixed(1)}x smaller)`)
      console.log(`    Lazy Recent tab (1x recent summary): ${s.fixed.recentSqliteMs.toFixed(2)} ms | JSON ${kb(s.fixed.recentJsonBytes)} | V8 IPC ${kb(s.fixed.recentV8Bytes)}`)
    }
  }

  if (!SKIP_BROWSER) {
    console.log('\n[3] Real Chrome CDP QuickPanel Open Time:')
    const { server, port } = await startStaticServer(RENDERER_DIR)
    try {
      for (const rate of THROTTLES) {
        const r = await measureBrowserOpen({ port, urlPath, payloads: normal.samplePayloads, throttle: rate })
        console.log(`  ${rate}x CPU | FCP ${r.fcpMs.toFixed(1)} ms | Ready ${r.readyMs.toFixed(1)} ms | Script ${r.scriptMs.toFixed(1)} ms | Task ${r.taskMs.toFixed(1)} ms | IPC ${r.ipcCount} calls (${kb(r.ipcBytes)}) [${r.ops.join(', ')}]`)
      }
      // Bad condition: Slow IPC (200ms per IPC) + Huge account payload at 4x CPU
      const slow = await measureBrowserOpen({ port, urlPath, payloads: huge.samplePayloads, throttle: 4, ipcDelayMs: 200 })
      console.log(`  Bad cond (4x CPU + Huge payload + 200ms IPC) | FCP ${slow.fcpMs.toFixed(1)} ms | Ready ${slow.readyMs.toFixed(1)} ms | Script ${slow.scriptMs.toFixed(1)} ms | IPC ${slow.ipcCount} calls (${kb(slow.ipcBytes)})`)

      if (hasQuickEntry) {
        const edge = await verifyBadConditionsInBrowser({ port, urlPath, payloads: normal.samplePayloads })
        console.log(`  Dropped IPC + Retry + Lazy Recent: beforeRetry=[${edge.opsBeforeRetry.join(',')}] -> retryOK (${edge.activeRows} active) -> recentClick=[${edge.opsAfterRecent.join(',')}] (${edge.recentRows} recent)`)
      }
    } finally {
      server.close()
    }
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
