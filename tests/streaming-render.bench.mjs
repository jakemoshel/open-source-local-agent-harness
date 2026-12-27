import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import * as esbuild from 'esbuild'

const ROOT = resolve(import.meta.dirname, '..')
const args = new Set(process.argv.slice(2))
const domOutIdx = process.argv.indexOf('--dom-out')
const domOutPath = domOutIdx !== -1 ? process.argv[domOutIdx + 1] : null
const onlyEvents = args.has('--events')

function median(xs) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)] ?? 0
}

function p95(xs) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] ?? 0
}

const HARNESS_SRC = `
import React from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { ToastProvider } from '@/components/toast'
import { Chat } from '@/pages/Chat'
import { RunDetail } from '@/pages/RunDetail'

const listeners = window.__eaListeners
let fixture = { runs: [], eventsByRun: {}, conversations: [] }

window.__eaInvoke = async (op, args = {}) => {
  switch (op) {
    case 'config_get':
      return { defaultProvider: 'claude', defaultCwd: '/Users/dev/project', providers: { claude: { model: 'claude-sonnet-4-5' }, codex: { model: 'gpt-5-codex' } } }
    case 'conversations_list':
      return fixture.conversations
    case 'runs_list':
      if (args.parentRunId) return []
      return fixture.runs
    case 'chat_model_get':
      return { provider: 'claude', model: 'claude-sonnet-4-5', effort: 'medium' }
    case 'runs_events_many': {
      const out = {}
      for (const id of args.ids ?? []) out[id] = fixture.eventsByRun[id] ?? []
      return out
    }
    case 'runs_get':
      return fixture.runs.find((r) => r.id === args.id) ?? fixture.runs[0] ?? null
    case 'runs_events':
      return fixture.eventsByRun[args.id] ?? []
    case 'models_list':
      return { models: [{ id: 'claude-sonnet-4-5', label: 'Sonnet 4.5', efforts: ['low', 'medium', 'high'] }] }
    default:
      return null
  }
}

function emit(channel, payload) {
  for (const fn of [...listeners]) fn(channel, payload)
}

function makeMarkdown(i) {
  return [
    '### Step ' + i + ': Analysis & Verification',
    'Reviewed [src/renderer/src/pages/Chat.tsx](https://example.com/chat/' + i + ') and checked **streaming** throughput.',
    '',
    '| Metric | Baseline | Notes |',
    '| --- | ---: | --- |',
    '| Turn | ' + i + ' | GFM table row |',
    '| Status | ok | \`DELTA_FLUSH_MS = 40\` |',
    '',
    '\`\`\`ts',
    'export function sample_' + i + '(x: number) { return x * 2 }',
    '\`\`\`'
  ].join('\\n')
}

function makeRun(idx, convKey, active = false) {
  const now = 1700000000000 + idx * 10000
  return {
    id: 'run-' + idx,
    title: 'Turn ' + idx + ' task',
    prompt: 'Explain step ' + idx,
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    cwd: '/Users/dev/project',
    trigger: 'ui',
    conversationKey: convKey,
    status: active ? 'running' : 'succeeded',
    createdAt: now,
    startedAt: now + 50,
    finishedAt: active ? null : now + 4500,
    usage: { inputTokens: 1200, cachedInputTokens: 800, outputTokens: 350 }
  }
}

function makeTurnEvents(runId, turnIdx) {
  const base = 1700000000000 + turnIdx * 10000
  return [
    { runId, seq: 1, ts: base, type: 'user', data: { text: 'Explain step ' + turnIdx } },
    { runId, seq: 2, ts: base + 10, type: 'thinking', data: { text: 'Checking files and dependencies for step ' + turnIdx } },
    { runId, seq: 3, ts: base + 20, type: 'tool_call', data: { id: 'tc-' + turnIdx, name: 'Bash', input: { command: 'ls -la src/' + turnIdx } } },
    { runId, seq: 4, ts: base + 30, type: 'tool_result', data: { id: 'tc-' + turnIdx, output: 'index.ts\\nutils.ts', isError: false } },
    { runId, seq: 5, ts: base + 40, type: 'text', data: { text: makeMarkdown(turnIdx) } }
  ]
}

function makeRunDetailEvents(runId, blockCount) {
  const events = [{ runId, seq: 1, ts: 1700000000000, type: 'user', data: { text: 'Run full analysis' } }]
  let seq = 2
  for (let i = 0; i < blockCount; i++) {
    const ts = 1700000000000 + seq * 10
    if (i % 3 === 0) {
      events.push({ runId, seq: seq++, ts, type: 'text', data: { text: makeMarkdown(i) } })
    } else if (i % 3 === 1) {
      const id = 'tool-' + i
      events.push({ runId, seq: seq++, ts, type: 'tool_call', data: { id, name: 'Bash', input: { command: 'rg pattern_' + i } } })
      events.push({ runId, seq: seq++, ts: ts + 5, type: 'tool_result', data: { id, output: 'match ' + i, isError: false } })
    } else {
      events.push({ runId, seq: seq++, ts, type: 'thinking', data: { text: 'Reasoning about block ' + i } })
    }
  }
  return events
}

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
const container = document.getElementById('root')
let root = null

async function mountApp(initialEntry) {
  if (root) {
    root.unmount()
    root = null
    await nextFrame()
  }
  root = createRoot(container)
  root.render(
    <ToastProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/chat/:key" element={<Chat />} />
          <Route path="/runs/:id" element={<RunDetail />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>
  )
  await nextFrame()
  await new Promise((r) => setTimeout(r, 80))
  await nextFrame()
}

window.__bench = {
  async runChatDelta(turns, deltaCount = 25) {
    const convKey = 'ui:bench-chat'
    const runs = []
    const eventsByRun = {}
    for (let i = 0; i < turns; i++) {
      const active = i === turns - 1
      const r = makeRun(i, convKey, active)
      runs.push(r)
      eventsByRun[r.id] = active
        ? [{ runId: r.id, seq: 1, ts: r.createdAt, type: 'user', data: { text: 'Stream final turn' } }]
        : makeTurnEvents(r.id, i)
    }
    const activeRunId = runs[runs.length - 1].id
    fixture = {
      runs,
      eventsByRun,
      conversations: Array.from({ length: 25 }, (_, i) => ({
        key: i === 0 ? convKey : 'ui:other-' + i,
        title: 'Conversation ' + i,
        source: 'ui',
        turns: i === 0 ? turns : 4,
        lastStatus: i === 0 ? 'running' : 'succeeded',
        updatedAt: Date.now() - i * 60000
      }))
    }
    await mountApp('/chat/' + encodeURIComponent(convKey))
    if (container.querySelectorAll('table').length < turns - 1) {
      throw new Error('Expected ' + (turns - 1) + ' rendered markdown tables, got ' + container.querySelectorAll('table').length)
    }
    for (let i = 0; i < 3; i++) {
      flushSync(() => emit('run:delta', { runId: activeRunId, text: 'warmup ' + i + ' ' }))
      await nextFrame()
    }
    const commits = []
    const wallStart = performance.now()
    for (let i = 0; i < deltaCount; i++) {
      const t0 = performance.now()
      flushSync(() => emit('run:delta', { runId: activeRunId, text: 'token_' + i + ' ' }))
      commits.push(performance.now() - t0)
      await new Promise((r) => requestAnimationFrame(r))
    }
    const wallMs = performance.now() - wallStart
    return { turns, deltas: deltaCount, commits, wallMs, fps: (deltaCount / wallMs) * 1000 }
  },

  async runDetailDelta(blocks, deltaCount = 25) {
    const run = makeRun(0, 'ui:bench-detail', true)
    fixture = {
      runs: [run],
      eventsByRun: { [run.id]: makeRunDetailEvents(run.id, blocks) },
      conversations: []
    }
    await mountApp('/runs/' + run.id)
    if (container.querySelectorAll('table').length < Math.floor(blocks / 3)) {
      throw new Error('Expected rendered markdown tables in RunDetail, got ' + container.querySelectorAll('table').length)
    }
    for (let i = 0; i < 3; i++) {
      flushSync(() => emit('run:delta', { runId: run.id, text: 'warmup ' + i + ' ' }))
      await nextFrame()
    }
    const commits = []
    const wallStart = performance.now()
    for (let i = 0; i < deltaCount; i++) {
      const t0 = performance.now()
      flushSync(() => emit('run:delta', { runId: run.id, text: 'chunk_' + i + ' ' }))
      commits.push(performance.now() - t0)
      await new Promise((r) => requestAnimationFrame(r))
    }
    const wallMs = performance.now() - wallStart
    return { blocks, deltas: deltaCount, commits, wallMs, fps: (deltaCount / wallMs) * 1000 }
  },

  async runDetailEventIngest(eventCount, dupRatio = 0) {
    const run = makeRun(0, 'ui:bench-ingest', true)
    fixture = {
      runs: [run],
      eventsByRun: { [run.id]: [] },
      conversations: []
    }
    await mountApp('/runs/' + run.id)
    const events = []
    let seq = 1
    for (let i = 0; i < eventCount; i++) {
      const ts = 1700000000000 + i * 10
      const mod = i % 4
      if (mod === 0) events.push({ runId: run.id, seq: seq++, ts, type: 'thinking', data: { text: 'thought ' + i } })
      else if (mod === 1) events.push({ runId: run.id, seq: seq++, ts, type: 'tool_call', data: { id: 'id-' + i, name: 'Bash', input: { command: 'echo ' + i } } })
      else if (mod === 2) events.push({ runId: run.id, seq: seq++, ts, type: 'tool_result', data: { id: 'id-' + (i - 1), output: 'ok ' + i, isError: false } })
      else events.push({ runId: run.id, seq: seq++, ts, type: 'text', data: { text: 'Paragraph ' + i } })
      if (dupRatio > 0 && i > 0 && i % Math.round(1 / dupRatio) === 0) {
        events.push(events[Math.floor(events.length / 2)])
      }
    }
    const start = performance.now()
    for (const ev of events) emit('run:event', ev)
    await nextFrame()
    const totalMs = performance.now() - start
    return { eventCount, emitted: events.length, totalMs }
  },

  async captureDomParity() {
    const convKey = 'ui:parity'
    const run0 = makeRun(0, convKey, false)
    const run1 = makeRun(1, convKey, true)
    fixture = {
      runs: [run0, run1],
      eventsByRun: {
        [run0.id]: [
          { runId: run0.id, seq: 1, ts: 1700000000000, type: 'user', data: { text: 'Hello Jarvis' } },
          { runId: run0.id, seq: 2, ts: 1700000000010, type: 'thinking', data: { text: 'Thinking deeply' } },
          { runId: run0.id, seq: 3, ts: 1700000000020, type: 'tool_call', data: { id: 'ts-1', name: 'ToolSearch', input: { query: 'test' } } },
          { runId: run0.id, seq: 4, ts: 1700000000025, type: 'tool_result', data: { id: 'ts-1', output: 'found', isError: false } },
          { runId: run0.id, seq: 5, ts: 1700000000030, type: 'tool_call', data: { id: 'tc-ok', name: 'Bash', input: { command: 'echo hi' } } },
          { runId: run0.id, seq: 6, ts: 1700000000040, type: 'tool_result', data: { id: 'tc-ok', output: 'hi', isError: false } },
          { runId: run0.id, seq: 7, ts: 1700000000050, type: 'approval', data: { approvalId: 'ap-1', tool: 'Bash', input: { command: 'rm -rf tmp' }, status: 'pending', rule: 'confirm' } },
          { runId: run0.id, seq: 8, ts: 1700000000060, type: 'approval', data: { approvalId: 'ap-1', tool: 'Bash', status: 'approved' } },
          { runId: run0.id, seq: 9, ts: 1700000000070, type: 'error', data: { message: 'minor warning' } },
          { runId: run0.id, seq: 10, ts: 1700000000080, type: 'text', data: { text: makeMarkdown(0) } }
        ],
        [run1.id]: [
          { runId: run1.id, seq: 1, ts: 1700000010000, type: 'user', data: { text: 'Continue' } },
          { runId: run1.id, seq: 2, ts: 1700000010010, type: 'tool_call', data: { id: 'tc-live', name: 'Bash', input: { command: 'sleep 1' } } }
        ]
      },
      conversations: [{ key: convKey, title: 'Parity chat', source: 'ui', turns: 2, lastStatus: 'running', updatedAt: 1700000010000 }]
    }
    await mountApp('/chat/' + encodeURIComponent(convKey))
    flushSync(() => emit('run:delta', { runId: run1.id, text: 'Streaming live reply...' }))
    await nextFrame()
    const chatHtml = container.innerHTML
    const links = [...container.querySelectorAll('a[href^="https://"]')].map((a) => ({
      href: a.getAttribute('href'),
      target: a.getAttribute('target'),
      rel: a.getAttribute('rel'),
      text: a.textContent
    }))
    await mountApp('/runs/' + run0.id)
    const detailHtml = container.innerHTML
    return { chatHtml, detailHtml, links }
  }
}
`

async function buildBundle(dir) {
  const outFile = join(dir, 'bundle.js')
  await esbuild.build({
    stdin: { contents: HARNESS_SRC, resolveDir: ROOT, loader: 'tsx', sourcefile: 'bench-entry.tsx' },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    outfile: outFile,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.svg': 'dataurl', '.png': 'dataurl' },
    alias: {
      '@': join(ROOT, 'src/renderer/src'),
      '@shared': join(ROOT, 'src/shared')
    }
  })
  return outFile
}

class CDP {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
    return res.result.value
  }
}

async function startChrome() {
  const proc = spawn('google-chrome', [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = ''
    const onData = (chunk) => {
      buf += chunk.toString()
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m) {
        proc.stderr.off('data', onData)
        resolve(m[1])
      }
    }
    proc.stderr.on('data', onData)
    proc.on('exit', (code) => reject(new Error('Chrome exited early: ' + code + '\n' + buf)))
  })
  const port = new URL(wsUrl).port
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find((t) => t.type === 'page')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j) })
  return { proc, cdp: new CDP(ws) }
}

async function runNodeEventBench() {
  const { loadModule } = await import('./load-module.mjs')
  const noop = () => null
  const mod = await loadModule('src/renderer/src/pages/RunDetail.tsx', {
    react: {
      memo: (c) => c,
      useEffect() {},
      useLayoutEffect() {},
      useMemo: (fn) => fn(),
      useRef: (v) => ({ current: v }),
      useState: (v) => [typeof v === 'function' ? v() : v, () => {}]
    },
    'react-router-dom': { Link: noop, useNavigate: () => () => {}, useParams: () => ({}) },
    'react-markdown': { default: noop },
    'remark-gfm': { default: () => {} },
    'lucide-react': { ArrowLeft: noop, Brain: noop, ChevronRight: noop, CircleAlert: noop, CircleCheck: noop, CornerDownLeft: noop, FolderOpen: noop, RotateCcw: noop, ShieldAlert: noop, Snowflake: noop, Square: noop, TerminalSquare: noop, Wrench: noop },
    '@/lib/api': { call: async () => null, ea: {}, useBus() {}, useOp: () => ({ data: null }) },
    '@/components/NewRun': { ProviderLabel: noop },
    '@/components/RunsTable': { TriggerLabel: noop },
    '@/components/ui': { Badge: noop, Button: noop, Card: noop, CopyButton: noop, Segmented: noop, Spinner: noop, Status: noop, Textarea: noop },
    '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
  })

  const makeEvents = (n) => {
    const out = []
    for (let i = 0; i < n; i++) {
      const seq = i + 1
      const ts = 1700000000000 + i * 10
      const m = i % 4
      if (m === 0) out.push({ runId: 'r1', seq, ts, type: 'thinking', data: { text: 'thought ' + i } })
      else if (m === 1) out.push({ runId: 'r1', seq, ts, type: 'tool_call', data: { id: 't' + i, name: 'Bash', input: { command: 'cmd ' + i } } })
      else if (m === 2) out.push({ runId: 'r1', seq, ts, type: 'tool_result', data: { id: 't' + (i - 1), output: 'out ' + i, isError: false } })
      else out.push({ runId: 'r1', seq, ts, type: 'text', data: { text: 'msg ' + i } })
    }
    return out
  }

  // Warmup JIT
  {
    const w = makeEvents(100)
    for (let i = 0; i < 3; i++) {
      if (typeof mod.createRunEventStore === 'function') {
        const s = mod.createRunEventStore()
        for (const ev of w) s.append(ev)
      } else {
        let evs = []
        for (const ev of w) {
          evs = evs.some((x) => x.seq === ev.seq) ? evs : [...evs, ev]
          mod.toBlocks(evs)
        }
      }
    }
  }

  const results = []
  const sizes = [200, 1000, 3000]
  for (const n of sizes) {
    const stream = makeEvents(n)
    const samples = []
    for (let run = 0; run < 3; run++) {
      const t0 = performance.now()
      if (typeof mod.createRunEventStore === 'function') {
        const store = mod.createRunEventStore()
        for (const ev of stream) store.append(ev)
        assert.equal(store.events.length, n)
      } else {
        // Baseline RunDetail.tsx pattern: O(K) xs.some + O(K) copy + toBlocks(events) per event
        let events = []
        let blocks = []
        for (const ev of stream) {
          events = events.some((x) => x.seq === ev.seq) ? events : [...events, ev]
          blocks = mod.toBlocks(events)
        }
        assert.equal(events.length, n)
        assert.ok(blocks.length > 0)
      }
      samples.push(performance.now() - t0)
    }
    results.push({ n, mode: 'sequential', medianMs: +median(samples).toFixed(3) })
  }

  // Reconnect / duplicate replay burst: 1000 unique + 1000 replayed duplicates interleaved
  {
    const base = makeEvents(1000)
    const stream = []
    for (let i = 0; i < base.length; i++) {
      stream.push(base[i])
      if (i > 0) stream.push(base[i >> 1])
    }
    const samples = []
    for (let run = 0; run < 3; run++) {
      const t0 = performance.now()
      if (typeof mod.createRunEventStore === 'function') {
        const store = mod.createRunEventStore()
        for (const ev of stream) store.append(ev)
        assert.equal(store.events.length, 1000)
      } else {
        let events = []
        let blocks = []
        for (const ev of stream) {
          const next = events.some((x) => x.seq === ev.seq) ? events : [...events, ev]
          if (next !== events) {
            events = next
            blocks = mod.toBlocks(events)
          }
        }
        assert.equal(events.length, 1000)
        assert.ok(blocks.length > 0)
      }
      samples.push(performance.now() - t0)
    }
    results.push({ n: 1000, mode: 'dup-replay-burst(2000)', medianMs: +median(samples).toFixed(3) })
  }

  return results
}

const eventBench = await runNodeEventBench()
if (onlyEvents) {
  console.log(JSON.stringify({ eventBench }, null, 2))
  process.exit(0)
}

const dir = mkdtempSync(join(tmpdir(), 'jarvis-bench-'))
let server, chrome
try {
  const bundlePath = await buildBundle(dir)
  const bundleJs = (await import('node:fs')).readFileSync(bundlePath)
  const html = `<!doctype html><html><body><div id="root"></div><script>
    window.__eaListeners = new Set();
    window.__eaInvoke = async () => null;
    window.ea = {
      invoke: (op, args) => window.__eaInvoke(op, args),
      openDesktop: async () => {},
      togglePanel: async () => {},
      hidePanel: async () => {},
      open: async () => '',
      reveal: async () => {},
      on: (fn) => { window.__eaListeners.add(fn); return () => window.__eaListeners.delete(fn) },
      onNavigate: () => () => {}
    };
  </script><script type="module" src="/bundle.js"></script></body></html>`
  server = createServer((req, res) => {
    if (req.url === '/bundle.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' })
      res.end(bundleJs)
    } else {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(html)
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  chrome = await startChrome()
  await chrome.cdp.send('Page.enable')
  await chrome.cdp.send('Runtime.enable')
  await chrome.cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
  await new Promise((r) => setTimeout(r, 400))

  const chatResults = []
  for (const turns of [5, 25, 100, 250]) {
    const r = await chrome.cdp.eval(`window.__bench.runChatDelta(${turns}, ${turns >= 250 ? 15 : 25})`)
    chatResults.push({
      turns,
      medianCommitMs: +median(r.commits).toFixed(2),
      p95CommitMs: +p95(r.commits).toFixed(2),
      fps: +r.fps.toFixed(1)
    })
  }

  const detailResults = []
  for (const blocks of [10, 50, 150]) {
    const r = await chrome.cdp.eval(`window.__bench.runDetailDelta(${blocks}, 25)`)
    detailResults.push({
      blocks,
      medianCommitMs: +median(r.commits).toFixed(2),
      p95CommitMs: +p95(r.commits).toFixed(2),
      fps: +r.fps.toFixed(1)
    })
  }

  // 4x CPU throttle (old device)
  await chrome.cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  const chat4x = await chrome.cdp.eval('window.__bench.runChatDelta(50, 15)')
  const detail4x = await chrome.cdp.eval('window.__bench.runDetailDelta(50, 15)')
  await chrome.cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })

  const throttle4x = {
    chat50: { medianCommitMs: +median(chat4x.commits).toFixed(2), p95CommitMs: +p95(chat4x.commits).toFixed(2), fps: +chat4x.fps.toFixed(1) },
    detail50: { medianCommitMs: +median(detail4x.commits).toFixed(2), p95CommitMs: +p95(detail4x.commits).toFixed(2), fps: +detail4x.fps.toFixed(1) }
  }

  // DOM parity capture
  const parity = await chrome.cdp.eval('window.__bench.captureDomParity()')
  if (domOutPath) writeFileSync(domOutPath, JSON.stringify(parity, null, 2))

  console.log(JSON.stringify({ chatResults, detailResults, throttle4x, eventBench, parityLinks: parity.links }, null, 2))
} finally {
  if (chrome) {
    chrome.cdp.ws.close()
    chrome.proc.kill('SIGKILL')
  }
  if (server) server.close()
  rmSync(dir, { recursive: true, force: true })
}
