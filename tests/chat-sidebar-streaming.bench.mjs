import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const RENDERER_DIR = join(ROOT, 'out', 'renderer')

if (!existsSync(join(RENDERER_DIR, 'index.html'))) {
  console.error('Missing out/renderer/index.html — run `npm run build` first.')
  process.exit(1)
}

const args = process.argv.slice(2)
const parityOutIdx = args.indexOf('--parity-out')
const parityOutPath = parityOutIdx !== -1 ? args[parityOutIdx + 1] : null
const quickMode = args.includes('--quick')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json'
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
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
    }
    return res.result.value
  }
  async metrics() {
    const { metrics } = await this.send('Performance.getMetrics')
    const out = {}
    for (const m of metrics) out[m.name] = m.value
    return out
  }
}

async function startChrome() {
  const proc = spawn('google-chrome', [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--window-size=1280,800',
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

function startStaticServer() {
  const server = createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0]
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
    const full = resolve(RENDERER_DIR, rel)
    if (!full.startsWith(RENDERER_DIR) || !existsSync(full)) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    res.writeHead(200, { 'content-type': MIME[extname(full)] || 'application/octet-stream' })
    res.end(readFileSync(full))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

const PRELOAD_MOCK = `
(() => {
  const listeners = new Set();
  const state = {
    conversations: [],
    runsByConv: {},
    eventsByRun: {},
    ipcDelayMs: 0,
    dropNextOps: {},
    invokeCount: 0
  };
  window.__benchState = state;
  window.__benchEmit = (channel, payload) => {
    for (const fn of [...listeners]) fn(channel, payload);
  };
  window.__benchResetFixtures = ({ convCount = 300, turnsInActive = 15, ipcDelayMs = 0 } = {}) => {
    state.ipcDelayMs = ipcDelayMs;
    state.dropNextOps = {};
    state.invokeCount = 0;
    const now = Date.now();
    const DAY = 86400000;
    const sources = ['ui', 'slack', 'imessage', 'schedule'];
    const conversations = [];
    for (let i = 0; i < convCount; i++) {
      // Spread across date buckets, with ~70% older than 30d to exercise date formatting
      let ageMs;
      if (i === 0) ageMs = 1000;
      else if (i < 10) ageMs = (i + 1) * 60000;
      else if (i < 25) ageMs = DAY + i * 60000;
      else if (i < 55) ageMs = 3 * DAY + i * 60000;
      else if (i < 95) ageMs = 15 * DAY + i * 60000;
      else ageMs = (35 + (i % 120)) * DAY;
      const updatedAt = now - ageMs;
      conversations.push({
        key: 'conv-' + i,
        title: 'Conversation #' + i + ' — project status and follow-up notes',
        provider: i % 2 === 0 ? 'claude' : 'codex',
        turns: 1 + (i % 8),
        lastStatus: i === 0 ? 'running' : 'succeeded',
        startedAt: updatedAt - 120000,
        updatedAt,
        source: sources[i % sources.length]
      });
    }
    state.conversations = conversations;

    const activeKey = 'conv-0';
    const runs = [];
    const eventsByRun = {};
    for (let t = 0; t < turnsInActive; t++) {
      const active = t === turnsInActive - 1;
      const id = 'run-active-' + t;
      const ts = now - (turnsInActive - t) * 15000;
      runs.push({
        id,
        title: 'Turn ' + t + ' task',
        prompt: 'Analyze module ' + t + ' and summarize findings',
        provider: 'claude',
        model: 'claude-sonnet-4-5',
        cwd: '/Users/dev/project',
        trigger: 'ui',
        conversationKey: activeKey,
        status: active ? 'running' : 'succeeded',
        createdAt: ts,
        startedAt: ts + 20,
        finishedAt: active ? null : ts + 4000,
        usage: { inputTokens: 1200, cachedInputTokens: 600, outputTokens: 320 }
      });
      eventsByRun[id] = active
        ? [{ runId: id, seq: 1, ts, type: 'user', data: { text: 'Stream a detailed architecture report for module ' + t } }]
        : [
            { runId: id, seq: 1, ts, type: 'user', data: { text: 'Analyze module ' + t } },
            { runId: id, seq: 2, ts: ts + 50, type: 'text', data: { text: 'Completed analysis for module ' + t + '. Checked dependencies, memory footprint, and edge cases across ' + (t + 3) + ' files.\\n\\n- Verified invariants\\n- Checked error handling\\n- Confirmed clean shutdown' } }
          ];
    }
    state.runsByConv = { [activeKey]: runs };
    state.eventsByRun = eventsByRun;
    return { activeKey, activeRunId: 'run-active-' + (turnsInActive - 1) };
  };

  window.ea = {
    invoke: async (op, args = {}) => {
      state.invokeCount++;
      if (state.ipcDelayMs > 0) {
        await new Promise((r) => setTimeout(r, state.ipcDelayMs));
      }
      if (state.dropNextOps[op] > 0) {
        state.dropNextOps[op]--;
        throw new Error('IPC channel closed: ' + op);
      }
      switch (op) {
        case 'config_get':
          return {
            defaultProvider: 'claude',
            defaultCwd: '/Users/dev/project',
            ui: { theme: 'light' },
            providers: { claude: { model: 'claude-sonnet-4-5' }, codex: { model: 'gpt-5-codex' } }
          };
        case 'conversations_list':
          return state.conversations;
        case 'runs_list':
          if (args.status === 'running') return (state.runsByConv['conv-0'] || []).filter((r) => r.status === 'running');
          if (args.status === 'awaiting_approval') return [];
          if (args.conversationKey) return state.runsByConv[args.conversationKey] || [];
          return [];
        case 'chat_model_get':
          return { provider: 'claude', model: 'claude-sonnet-4-5', effort: 'medium' };
        case 'runs_events_many': {
          const out = {};
          for (const id of args.ids || []) out[id] = state.eventsByRun[id] || [];
          return out;
        }
        case 'models_list':
          return { models: [{ id: 'claude-sonnet-4-5', label: 'Sonnet 4.5', efforts: ['low', 'medium', 'high'] }] };
        case 'approvals_list':
        case 'faults_list':
          return [];
        case 'updater_status':
          return { state: 'idle' };
        default:
          return null;
      }
    },
    openDesktop: async () => {},
    togglePanel: async () => {},
    hidePanel: async () => {},
    open: async () => '',
    reveal: async () => {},
    on: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    setChannels: () => {},
    onNavigate: () => () => {}
  };
})();
`

function diffMetrics(before, after) {
  return {
    scriptMs: +(((after.ScriptDuration ?? 0) - (before.ScriptDuration ?? 0)) * 1000).toFixed(2),
    layoutMs: +(((after.LayoutDuration ?? 0) - (before.LayoutDuration ?? 0)) * 1000).toFixed(2),
    recalcStyleMs: +(((after.RecalcStyleDuration ?? 0) - (before.RecalcStyleDuration ?? 0)) * 1000).toFixed(2),
    layoutCount: (after.LayoutCount ?? 0) - (before.LayoutCount ?? 0)
  }
}

let navSeq = 0

async function openChatPage(cdp, port, { convCount = 300, turnsInActive = 15, ipcDelayMs = 0, expandAll = true } = {}) {
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/?n=${++navSeq}#/chat/conv-0` })
  await cdp.eval(`
    (async () => {
      // Wait for window.__benchResetFixtures
      while (!window.__benchResetFixtures) await new Promise((r) => setTimeout(r, 10));
      localStorage.setItem('chat.sidebar.open', 'true');
      localStorage.setItem('chat.sidebar.groupBy', '"date"');
      localStorage.setItem('chat.sidebar.folded', '[]');
      window.__benchResetFixtures({ convCount: ${convCount}, turnsInActive: ${turnsInActive}, ipcDelayMs: ${ipcDelayMs} });
      window.__benchEmit('window:sync', null);
      // Wait for sidebar rows, active turn, and turn events to render
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const aside = document.querySelector('aside');
        const activeTurn = document.querySelector('[data-run-id="run-active-${turnsInActive - 1}"]');
        const firstTurnText = document.querySelector('[data-run-id="run-active-0"]')?.textContent || '';
        if (aside && aside.querySelectorAll('a[href*="/chat/"]').length > 0 && activeTurn && firstTurnText.includes('Completed analysis')) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      if (${expandAll}) {
        for (let pass = 0; pass < 3; pass++) {
          const btns = [...document.querySelectorAll('aside button')].filter((b) => /^Show all \\d+/.test(b.textContent || ''));
          if (!btns.length) break;
          for (const b of btns) b.click();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        sidebarLinks: document.querySelectorAll('aside a[href*="/chat/"]').length,
        turns: document.querySelectorAll('[data-run-id]').length
      };
    })()
  `)
}

async function benchSidebar(cdp, port, { convCount = 300, updates = 50, cpuRate = 1, ipcDelayMs = 0 } = {}) {
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
  await openChatPage(cdp, port, { convCount, turnsInActive: 5, ipcDelayMs, expandAll: true })

  const renderedCount = await cdp.eval(`document.querySelectorAll('aside a[href*="/chat/"]').length`)
  assert.ok(renderedCount >= Math.min(convCount, 300), `Expected >= ${Math.min(convCount, 300)} sidebar rows, got ${renderedCount}`)

  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate })
  const m0 = await cdp.metrics()
  const wallMs = await cdp.eval(`
    (async () => {
      const baseTs = window.__benchState.conversations[0].updatedAt;
      const t0 = performance.now();
      for (let i = 0; i < ${updates}; i++) {
        const status = i % 2 === 0 ? 'running' : 'succeeded';
        window.__benchEmit('run:update', {
          id: 'run-sidebar-' + i,
          title: 'Conversation #0 — project status and follow-up notes',
          prompt: 'ping ' + i,
          provider: 'claude',
          model: 'claude-sonnet-4-5',
          cwd: '/Users/dev/project',
          trigger: 'ui',
          conversationKey: 'conv-0',
          status,
          createdAt: baseTs + (i + 1) * 1000,
          startedAt: baseTs + (i + 1) * 1000,
          finishedAt: status === 'succeeded' ? baseTs + (i + 1) * 1000 + 50 : null
        });
        await new Promise((r) => setTimeout(r, 0));
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return +(performance.now() - t0).toFixed(2);
    })()
  `)
  const m1 = await cdp.metrics()
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })

  return {
    convCount: renderedCount,
    updates,
    cpuRate,
    wallMs,
    ...diffMetrics(m0, m1)
  }
}

async function benchStreaming(cdp, port, { turnsInActive = 15, deltas = 300, cpuRate = 1, ipcDelayMs = 0 } = {}) {
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
  await openChatPage(cdp, port, { convCount: 20, turnsInActive, ipcDelayMs, expandAll: false })

  const activeRunId = `run-active-${turnsInActive - 1}`
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate })
  const m0 = await cdp.metrics()
  const res = await cdp.eval(`
    (async () => {
      const runId = ${JSON.stringify(activeRunId)};
      const expectedParts = [];
      const t0 = performance.now();
      for (let i = 0; i < ${deltas}; i++) {
        const chunk = (i % 12 === 0 ? '\\n' : '') + 'tok' + i + ' ';
        expectedParts.push(chunk);
        window.__benchEmit('run:delta', { runId, text: chunk });
        await new Promise((r) => setTimeout(r, 0));
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const wallMs = +(performance.now() - t0).toFixed(2);
      const turnEl = document.querySelector('[data-run-id="' + runId + '"]');
      const text = turnEl ? turnEl.textContent || '' : '';
      const expected = expectedParts.join('').trim();
      const firstOk = text.includes('tok0 ');
      const lastOk = text.includes('tok${deltas - 1}');
      const scroller = turnEl?.closest('.overflow-y-auto');
      const atBottom = scroller ? (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) < 20 : false;
      return { wallMs, firstOk, lastOk, atBottom, textLen: text.length, expectedLen: expected.length };
    })()
  `)
  const m1 = await cdp.metrics()
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })

  assert.ok(res.firstOk && res.lastOk, `Streaming lost text: ${JSON.stringify(res)}`)
  assert.ok(res.atBottom, `Streaming did not stick to bottom: ${JSON.stringify(res)}`)

  return {
    turnsInActive,
    deltas,
    cpuRate,
    wallMs: res.wallMs,
    ...diffMetrics(m0, m1)
  }
}

async function testBadConditions(cdp, port) {
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })

  // 1. Stick-to-bottom respects user scroll-up, and re-engages when back at bottom
  await openChatPage(cdp, port, { convCount: 20, turnsInActive: 20, expandAll: false })
  const stickCheck = await cdp.eval(`
    (async () => {
      const runId = 'run-active-19';
      const scroller = document.querySelector('[data-run-id="' + runId + '"]').closest('.overflow-y-auto');
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => requestAnimationFrame(r));
      for (let i = 0; i < 30; i++) {
        window.__benchEmit('run:delta', { runId, text: 'line ' + i + '\\n' });
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const scrollTopAfterUp = scroller.scrollTop;
      const textPresent = (document.querySelector('[data-run-id="' + runId + '"]').textContent || '').includes('line 29');
      return { scrollTopAfterUp, textPresent, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight };
    })()
  `)
  assert.equal(stickCheck.scrollTopAfterUp, 0, `Expected scrollTop=0 when scrolled up, got ${stickCheck.scrollTopAfterUp}`)
  assert.ok(stickCheck.textPresent, 'Expected streamed text to appear even when scrolled up')

  // 2. Run end / error flushes/clears pending buffered deltas immediately (no ghost text after terminal run:update)
  await openChatPage(cdp, port, { convCount: 20, turnsInActive: 5, expandAll: false })
  const endCheck = await cdp.eval(`
    (async () => {
      const runId = 'run-active-4';
      const run = window.__benchState.runsByConv['conv-0'][4];
      window.__benchEmit('run:delta', { runId, text: 'buffered-before-error ' });
      // Terminal run:update with error arrives before next rAF
      window.__benchEmit('run:update', { ...run, status: 'failed', error: 'Connection dropped', finishedAt: Date.now() });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const text = document.querySelector('[data-run-id="' + runId + '"]')?.textContent || '';
      return { hasError: text.includes('Connection dropped'), hasGhostLive: text.includes('buffered-before-error') };
    })()
  `)
  assert.ok(endCheck.hasError, 'Expected run error to render')
  assert.equal(endCheck.hasGhostLive, false, 'Expected buffered live delta to be cleared on terminal run:update')

  // 3. Dropped IPC recovery via window:sync
  await openChatPage(cdp, port, { convCount: 20, turnsInActive: 5, expandAll: false })
  const droppedIpcCheck = await cdp.eval(`
    (async () => {
      window.__benchState.dropNextOps.runs_events_many = 1;
      window.__benchEmit('window:sync', ['run:event']);
      await new Promise((r) => setTimeout(r, 80));
      // Now recovery sync succeeds
      window.__benchState.eventsByRun['run-active-4'].push({
        runId: 'run-active-4', seq: 2, ts: Date.now(), type: 'text', data: { text: 'Recovered after dropped IPC' }
      });
      window.__benchEmit('window:sync', ['run:event']);
      await new Promise((r) => setTimeout(r, 100));
      const text = document.querySelector('[data-run-id="run-active-4"]')?.textContent || '';
      return { recovered: text.includes('Recovered after dropped IPC') };
    })()
  `)
  assert.ok(droppedIpcCheck.recovered, 'Expected dropped IPC to recover cleanly on window:sync')

  // 4. Hidden window: rAF paused while document.hidden === true, deltas still flush on visibilitychange (or timer fallback)
  await openChatPage(cdp, port, { convCount: 20, turnsInActive: 5, expandAll: false })
  const hiddenCheck = await cdp.eval(`
    (async () => {
      const runId = 'run-active-4';
      const origRaf = window.requestAnimationFrame;
      const queuedRafs = [];
      let isHidden = true;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => isHidden });
      window.requestAnimationFrame = (cb) => { queuedRafs.push(cb); return queuedRafs.length; };
      try {
        window.__benchEmit('run:delta', { runId, text: 'hidden-chunk-1 ' });
        window.__benchEmit('run:delta', { runId, text: 'hidden-chunk-2' });
        // Wait for timer fallback (if any) or trigger visibilitychange
        await new Promise((r) => setTimeout(r, 150));
        const textWhileHidden = document.querySelector('[data-run-id="' + runId + '"]')?.textContent || '';
        isHidden = false;
        window.requestAnimationFrame = origRaf;
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise((r) => origRaf(() => origRaf(r)));
        const textAfterVisible = document.querySelector('[data-run-id="' + runId + '"]')?.textContent || '';
        return {
          flushedWhileHidden: textWhileHidden.includes('hidden-chunk-1 hidden-chunk-2'),
          flushedOnVisible: textAfterVisible.includes('hidden-chunk-1 hidden-chunk-2')
        };
      } finally {
        window.requestAnimationFrame = origRaf;
        delete document.hidden;
      }
    })()
  `)
  assert.ok(hiddenCheck.flushedOnVisible, `Expected hidden-window deltas to flush on visibilitychange: ${JSON.stringify(hiddenCheck)}`)

  return { stickCheck, endCheck, droppedIpcCheck, hiddenCheck }
}

async function captureParity(cdp, port) {
  await openChatPage(cdp, port, { convCount: 40, turnsInActive: 5, expandAll: true })
  return cdp.eval(`
    (async () => {
      const runId = 'run-active-4';
      for (let i = 0; i < 10; i++) {
        window.__benchEmit('run:delta', { runId, text: 'word' + i + ' ' });
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const rows = [...document.querySelectorAll('aside a[href*="/chat/"]')].map((a) => ({
        href: a.getAttribute('href'),
        title: a.getAttribute('title'),
        text: a.textContent
      }));
      const liveText = document.querySelector('[data-run-id="' + runId + '"]')?.textContent || '';
      return { rowCount: rows.length, sampleRows: rows.slice(0, 5).concat(rows.slice(-5)), liveText };
    })()
  `)
}

const { server, port } = await startStaticServer()
let chrome
try {
  chrome = await startChrome()
  await chrome.cdp.send('Page.enable')
  await chrome.cdp.send('Runtime.enable')
  await chrome.cdp.send('Performance.enable')
  await chrome.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PRELOAD_MOCK })

  const cpuRates = quickMode ? [1] : [1, 4, 6]
  const sidebar = []
  for (const cpuRate of cpuRates) {
    sidebar.push(await benchSidebar(chrome.cdp, port, { convCount: 300, updates: 50, cpuRate }))
  }

  const streaming = []
  for (const cpuRate of cpuRates) {
    streaming.push(await benchStreaming(chrome.cdp, port, { turnsInActive: 15, deltas: 300, cpuRate }))
  }

  const badConditions = {}
  if (!quickMode) {
    badConditions.hugeAccountSidebar1000 = await benchSidebar(chrome.cdp, port, { convCount: 1000, updates: 50, cpuRate: 1 })
    badConditions.hugeAccountSidebar1000_4x = await benchSidebar(chrome.cdp, port, { convCount: 1000, updates: 50, cpuRate: 4 })
    badConditions.slowIpc250msSidebar = await benchSidebar(chrome.cdp, port, { convCount: 300, updates: 50, cpuRate: 1, ipcDelayMs: 250 })
    badConditions.slowIpc250msStreaming = await benchStreaming(chrome.cdp, port, { turnsInActive: 15, deltas: 300, cpuRate: 1, ipcDelayMs: 250 })
    badConditions.correctness = await testBadConditions(chrome.cdp, port)
  }

  const parity = await captureParity(chrome.cdp, port)
  if (parityOutPath) writeFileSync(parityOutPath, JSON.stringify(parity, null, 2))

  console.log(JSON.stringify({ sidebar, streaming, badConditions }, null, 2))
} finally {
  if (chrome) {
    chrome.cdp.ws.close()
    chrome.proc.kill('SIGKILL')
  }
  server.close()
}
