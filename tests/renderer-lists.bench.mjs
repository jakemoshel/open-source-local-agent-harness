/**
 * Reproducible headless Chromium CDP benchmark for Skills, Schedules, and RunsTable.
 *
 * Usage:
 *   npm run build
 *   node tests/renderer-lists.bench.mjs
 *   node tests/renderer-lists.bench.mjs --json
 *   taskset -c 0 nice -n 19 node tests/renderer-lists.bench.mjs --old-device
 */
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'

const RENDERER_DIR = resolve('out/renderer')
const JSON_OUT = process.argv.includes('--json')
const OLD_DEVICE = process.argv.includes('--old-device')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
}

function startStaticServer() {
  return new Promise((resolveServer) => {
    const server = http.createServer(async (req, res) => {
      try {
        const urlPath = decodeURIComponent((req.url || '/').split('?')[0])
        const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
        const filePath = resolve(RENDERER_DIR, rel)
        if (filePath !== RENDERER_DIR && !filePath.startsWith(RENDERER_DIR + sep)) {
          res.writeHead(403)
          res.end('Forbidden')
          return
        }
        const data = await readFile(filePath)
        res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' })
        res.end(data)
      } catch {
        res.writeHead(404)
        res.end('Not found')
      }
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolveServer({ server, port: addr.port })
    })
  })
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
  const proc = spawn(
    'google-chrome',
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  const wsUrl = await new Promise((resolveUrl, reject) => {
    let buf = ''
    const onData = (chunk) => {
      buf += chunk.toString()
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m) {
        proc.stderr.off('data', onData)
        resolveUrl(m[1])
      }
    }
    proc.stderr.on('data', onData)
    proc.on('exit', (code) => reject(new Error(`Chrome exited early (${code}): ${buf}`)))
  })
  const port = new URL(wsUrl).port
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find((t) => t.type === 'page')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r, j) => {
    ws.addEventListener('open', r)
    ws.addEventListener('error', j)
  })
  return { proc, cdp: new CDP(ws) }
}

/**
 * Injected before page scripts run. Provides a deterministic window.ea mock
 * that generates realistic Skills, Schedules, and Runs datasets inside the page
 * (avoiding giant JSON serialization over CDP) and records invoke counts.
 */
function buildMockScript(cfg) {
  return `
  (() => {
    const CFG = ${JSON.stringify(cfg)};
    const now = Date.now();
    window.__errors = [];
    window.addEventListener('error', (e) => window.__errors.push(String(e.message || e.error)));
    window.addEventListener('unhandledrejection', (e) => window.__errors.push(String(e.reason)));
    const listeners = new Set();
    const invokeCounts = Object.create(null);

    const makeSkills = (n) => {
      const arr = new Array(n);
      for (let i = 0; i < n; i++) {
        const name = 'skill-' + String(i).padStart(5, '0');
        arr[i] = {
          name,
          description: 'Automated workflow procedure #' + i + ' covering deployment, diagnostics, and verification steps.',
          dir: '/Users/tester/.jarvis/skills/' + name,
          path: '/Users/tester/.jarvis/skills/' + name + '/SKILL.md',
          pinned: i % 25 === 0
        };
      }
      return arr;
    };

    const makeSkillStats = (n) => {
      const arr = new Array(n);
      for (let i = 0; i < n; i++) {
        arr[i] = {
          name: 'skill-' + String(i).padStart(5, '0'),
          suggested: (i * 7) % 120,
          loaded: (i * 3) % 40,
          succeeded: (i * 3) % 35,
          failed: i % 5
        };
      }
      return arr;
    };

    const CRONS = [
      '0 8 * * 1-5',
      '0 9 * * *',
      '0 * * * *',
      '*/15 * * * *',
      '0 9 * * 1',
      '30 17 * * 5',
      '0 */4 * * *'
    ];
    const TZS = ['America/New_York', 'America/Los_Angeles', 'UTC', undefined];

    const makeSchedules = (n) => {
      const arr = new Array(n);
      for (let i = 0; i < n; i++) {
        const isOnce = i % 5 === 0;
        arr[i] = {
          id: 'sched-' + String(i).padStart(5, '0'),
          name: 'Schedule #' + i + ' — Daily digest & sync',
          cron: isOnce ? '' : CRONS[i % CRONS.length],
          runAt: isOnce ? new Date(now + (i + 1) * 3600_000).toISOString() : undefined,
          timezone: TZS[i % TZS.length],
          prompt: 'Check status of project #' + i + ' and summarize blockers for the team.',
          provider: i % 2 === 0 ? 'claude' : 'codex',
          model: i % 3 === 0 ? 'claude-sonnet-4-5' : undefined,
          effort: i % 4 === 0 ? 'high' : undefined,
          enabled: i % 7 !== 0,
          next: [now + (i % 90 + 1) * 3600_000],
          lastFiredAt: now - (i % 45 + 1) * 86_400_000,
          cronError: null
        };
      }
      return arr;
    };

    const STATUSES = ['succeeded', 'failed', 'running', 'queued', 'cancelled', 'awaiting_approval'];
    const TRIGGERS = ['ui', 'schedule', 'slack', 'imessage', 'agent', 'mcp'];

    const makeRuns = (n) => {
      const arr = new Array(n);
      for (let i = 0; i < n; i++) {
        const createdAt = now - (i + 1) * 90_000;
        const startedAt = createdAt + 1200;
        const finishedAt = i % 20 === 2 ? null : startedAt + 15_000 + (i % 120) * 1000;
        arr[i] = {
          id: 'run-' + String(i).padStart(5, '0'),
          title: 'Run task #' + i + ': refactor pipeline and verify tests',
          provider: i % 2 === 0 ? 'claude' : 'codex',
          model: i % 2 === 0 ? 'claude-sonnet-4-5' : 'o4-mini',
          status: STATUSES[i % STATUSES.length],
          trigger: TRIGGERS[i % TRIGGERS.length],
          triggerRef: null,
          conversationKey: 'conv-' + (i % 100),
          cwd: '/Users/tester/repos/open-source-local-agent-harness',
          prompt: 'Investigate and fix issue #' + i,
          sessionId: null,
          parentRunId: null,
          result: null,
          error: null,
          usage: { inputTokens: 1200 + (i % 5000), outputTokens: 450 + (i % 2000), cachedInputTokens: 500 },
          createdAt,
          startedAt,
          finishedAt
        };
      }
      return arr;
    };

    let cachedSkills = null;
    let cachedStats = null;
    let cachedSchedules = null;
    let cachedRuns = null;

    const delay = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

    const configObj = {
      skillsDir: '/Users/tester/.jarvis/skills',
      defaultProvider: 'claude',
      defaultCwd: '/Users/tester',
      providers: {
        claude: { model: 'claude-sonnet-4-5' },
        codex: { model: 'o4-mini' }
      },
      ui: { theme: 'light' }
    };

    window.__benchControl = {
      invokeCounts,
      dropOps: new Set(CFG.dropOps || []),
      ipcDelayMs: CFG.ipcDelayMs || 0,
      emitBus(channel, payload) {
        for (const fn of [...listeners]) fn(channel, payload);
      }
    };

    window.ea = {
      async invoke(op, args) {
        invokeCounts[op] = (invokeCounts[op] || 0) + 1;
        await delay(window.__benchControl.ipcDelayMs);
        if (window.__benchControl.dropOps.has(op)) {
          throw new Error('IPC channel closed: ' + op);
        }
        switch (op) {
          case 'config_get':
            return configObj;
          case 'auth_status':
            return { claude: { ok: true }, codex: { ok: true } };
          case 'skills_list':
            return (cachedSkills ??= makeSkills(CFG.skillsCount || 0));
          case 'skills_stats':
            return (cachedStats ??= makeSkillStats(CFG.skillsCount || 0));
          case 'skills_get':
            return { content: '---\\nname: ' + (args?.name || 'skill') + '\\ndescription: Test skill\\n---\\n\\n# Procedure\\n\\n1. Do work\\n' };
          case 'skills_save':
            return { ok: true };
          case 'schedules_list':
            return (cachedSchedules ??= makeSchedules(CFG.schedulesCount || 0));
          case 'schedules_upsert':
          case 'schedules_delete':
          case 'schedules_run_now':
            return { ok: true };
          case 'runs_list': {
            if (args && args.status === 'running' && args.limit === 50) return [];
            return (cachedRuns ??= makeRuns(CFG.runsCount || 0));
          }
          default:
            return [];
        }
      },
      openDesktop: async () => {},
      togglePanel: async () => {},
      hidePanel: async () => {},
      open: async () => '',
      reveal: async () => {},
      on(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      setChannels() {},
      onNavigate() { return () => {}; }
    };
  })();
  `
}

async function openScenario(cdp, port, hash, cfg, throttleRate) {
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
  await cdp.send('Page.navigate', { url: 'about:blank' })
  const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: buildMockScript(cfg)
  })
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttleRate })
  const m0 = await cdp.metrics()
  const t0 = performance.now()
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/#${hash}` })
  return {
    identifier,
    t0,
    m0,
    async cleanup() {
      await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {})
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {})
    }
  }
}

async function waitForSelector(cdp, selector, timeoutMs = 45_000) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    const ok = await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)
    if (ok) {
      // Wait 2 animation frames so layout + paint settle
      await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
      return
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  const diag = await cdp.eval(`({ href: location.href, errors: window.__errors, text: document.body.innerText.slice(0, 300), html: document.getElementById('root')?.innerHTML.slice(0, 300) })`).catch(() => null)
  throw new Error(`Timed out waiting for ${selector}: ${JSON.stringify(diag)}`)
}

async function measureSkills(cdp, port, count, throttleRate, ipcDelayMs = 0) {
  const sc = await openScenario(cdp, port, '/skills', { skillsCount: count, ipcDelayMs }, throttleRate)
  try {
    await waitForSelector(cdp, 'textarea')
    const ttiMs = performance.now() - sc.t0
    const m1 = await cdp.metrics()
    const domNodes = await cdp.eval(`document.getElementsByTagName('*').length`)

    // Now measure typing 10 chars into the Skill editor textarea
    const mType0 = await cdp.metrics()
    const typeRes = await cdp.eval(`(async () => {
      const ta = document.querySelector('textarea');
      ta.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      const t0 = performance.now();
      for (let i = 0; i < 10; i++) {
        setter.call(ta, ta.value + String.fromCharCode(97 + i));
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => requestAnimationFrame(r));
      }
      const wallMs = performance.now() - t0;
      return { wallMs, len: ta.value.length };
    })()`)
    const mType1 = await cdp.metrics()

    return {
      scenario: `skills_${count}_${throttleRate}x${ipcDelayMs ? `_ipc${ipcDelayMs}` : ''}`,
      count,
      throttleRate,
      ipcDelayMs,
      ttiMs: +ttiMs.toFixed(1),
      domNodes,
      mountScriptMs: +((m1.ScriptDuration - sc.m0.ScriptDuration) * 1000).toFixed(1),
      mountLayoutMs: +((m1.LayoutDuration - sc.m0.LayoutDuration) * 1000).toFixed(1),
      heapMB: +(m1.JSHeapUsedSize / (1024 * 1024)).toFixed(1),
      type10WallMs: +typeRes.wallMs.toFixed(1),
      type10ScriptMs: +((mType1.ScriptDuration - mType0.ScriptDuration) * 1000).toFixed(1),
      type10LayoutMs: +((mType1.LayoutDuration - mType0.LayoutDuration) * 1000).toFixed(1)
    }
  } finally {
    await sc.cleanup()
  }
}

async function measureSchedules(cdp, port, count, throttleRate, ipcDelayMs = 0, runStorm = false) {
  const sc = await openScenario(cdp, port, '/schedules', { schedulesCount: count, ipcDelayMs }, throttleRate)
  try {
    await waitForSelector(cdp, 'button[title="Run now"]')
    const ttiMs = performance.now() - sc.t0
    const m1 = await cdp.metrics()
    const domNodes = await cdp.eval(`document.getElementsByTagName('*').length`)

    let storm = null
    if (runStorm) {
      const beforeCount = await cdp.eval(`window.__benchControl.invokeCounts.schedules_list || 0`)
      const mS0 = await cdp.metrics()
      const sT0 = performance.now()
      // Emit 15 non-schedule run:update events over ~1.1s (exceeding the 800ms throttle)
      await cdp.eval(`(async () => {
        for (let i = 0; i < 15; i++) {
          window.__benchControl.emitBus('run:update', {
            id: 'chat-run-' + i,
            trigger: 'ui',
            status: i % 2 === 0 ? 'running' : 'succeeded'
          });
          await new Promise(r => setTimeout(r, 75));
        }
        await new Promise(r => setTimeout(r, 950));
      })()`)
      const afterNonSched = await cdp.eval(`window.__benchControl.invokeCounts.schedules_list || 0`)
      const mS1 = await cdp.metrics()
      // Now emit 1 schedule-triggered run:update and verify it DOES refetch
      await cdp.eval(`(async () => {
        window.__benchControl.emitBus('run:update', {
          id: 'sched-run-1',
          trigger: 'schedule',
          status: 'succeeded'
        });
        await new Promise(r => setTimeout(r, 950));
      })()`)
      const afterSched = await cdp.eval(`window.__benchControl.invokeCounts.schedules_list || 0`)
      storm = {
        nonScheduleRefetches: afterNonSched - beforeCount,
        scheduleRefetches: afterSched - afterNonSched,
        stormWallMs: +(performance.now() - sT0).toFixed(1),
        stormScriptMs: +((mS1.ScriptDuration - mS0.ScriptDuration) * 1000).toFixed(1)
      }
    }

    return {
      scenario: `schedules_${count}_${throttleRate}x${ipcDelayMs ? `_ipc${ipcDelayMs}` : ''}`,
      count,
      throttleRate,
      ipcDelayMs,
      ttiMs: +ttiMs.toFixed(1),
      domNodes,
      scriptMs: +((m1.ScriptDuration - sc.m0.ScriptDuration) * 1000).toFixed(1),
      layoutMs: +((m1.LayoutDuration - sc.m0.LayoutDuration) * 1000).toFixed(1),
      heapMB: +(m1.JSHeapUsedSize / (1024 * 1024)).toFixed(1),
      storm
    }
  } finally {
    await sc.cleanup()
  }
}

async function measureRuns(cdp, port, count, throttleRate, ipcDelayMs = 0) {
  const sc = await openScenario(cdp, port, '/runs', { runsCount: count, ipcDelayMs }, throttleRate)
  try {
    await waitForSelector(cdp, 'div.grid.cursor-default')
    const ttiMs = performance.now() - sc.t0
    const m1 = await cdp.metrics()
    const domNodes = await cdp.eval(`document.getElementsByTagName('*').length`)
    const rowCount = await cdp.eval(`document.querySelectorAll('div.grid.cursor-default').length`)
    return {
      scenario: `runs_${count}_${throttleRate}x${ipcDelayMs ? `_ipc${ipcDelayMs}` : ''}`,
      count,
      throttleRate,
      ipcDelayMs,
      ttiMs: +ttiMs.toFixed(1),
      domNodes,
      mountedRows: rowCount,
      scriptMs: +((m1.ScriptDuration - sc.m0.ScriptDuration) * 1000).toFixed(1),
      layoutMs: +((m1.LayoutDuration - sc.m0.LayoutDuration) * 1000).toFixed(1),
      heapMB: +(m1.JSHeapUsedSize / (1024 * 1024)).toFixed(1)
    }
  } finally {
    await sc.cleanup()
  }
}

async function measureDroppedIpc(cdp, port) {
  const results = {}
  // 1. Skills: dropped skills_list, then recover via window:sync
  {
    const sc = await openScenario(cdp, port, '/skills', { skillsCount: 200, dropOps: ['skills_list'] }, 1)
    try {
      await waitForSelector(cdp, 'h1')
      await new Promise((r) => setTimeout(r, 150))
      const hasEmpty = await cdp.eval(`document.body.innerText.includes('No skills yet')`)
      await cdp.eval(`window.__benchControl.dropOps.delete('skills_list'); window.__benchControl.emitBus('window:sync', null);`)
      await waitForSelector(cdp, 'textarea')
      const recovered = await cdp.eval(`Boolean(document.querySelector('textarea'))`)
      results.skillsDroppedAndRecovered = hasEmpty && recovered
    } finally {
      await sc.cleanup()
    }
  }
  // 2. Schedules: dropped schedules_list, then recover via window:sync
  {
    const sc = await openScenario(cdp, port, '/schedules', { schedulesCount: 200, dropOps: ['schedules_list'] }, 1)
    try {
      await waitForSelector(cdp, 'h1')
      await new Promise((r) => setTimeout(r, 150))
      const hasEmpty = await cdp.eval(`document.body.innerText.includes('No schedules')`)
      await cdp.eval(`window.__benchControl.dropOps.delete('schedules_list'); window.__benchControl.emitBus('window:sync', null);`)
      await waitForSelector(cdp, 'button[title="Run now"]')
      const recovered = await cdp.eval(`Boolean(document.querySelector('button[title="Run now"]'))`)
      results.schedulesDroppedAndRecovered = hasEmpty && recovered
    } finally {
      await sc.cleanup()
    }
  }
  // 3. Runs: dropped runs_list, then recover via window:sync
  {
    const sc = await openScenario(cdp, port, '/runs', { runsCount: 200, dropOps: ['runs_list'] }, 1)
    try {
      await waitForSelector(cdp, 'h1')
      await new Promise((r) => setTimeout(r, 150))
      const hasEmpty = await cdp.eval(`document.body.innerText.includes('No runs match')`)
      await cdp.eval(`window.__benchControl.dropOps.delete('runs_list'); window.__benchControl.emitBus('window:sync', null);`)
      await waitForSelector(cdp, 'div.grid.cursor-default')
      const recovered = await cdp.eval(`document.querySelectorAll('div.grid.cursor-default').length > 0`)
      results.runsDroppedAndRecovered = hasEmpty && recovered
    } finally {
      await sc.cleanup()
    }
  }
  return results
}

async function main() {
  const { server, port } = await startStaticServer()
  let chrome
  try {
    chrome = await startChrome()
    const { cdp } = chrome
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Performance.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false
    })

    const out = { oldDevice: OLD_DEVICE, skills: [], schedules: [], runs: [], droppedIpc: null }

    if (OLD_DEVICE) {
      out.skills.push(await measureSkills(cdp, port, 5000, 1))
      out.schedules.push(await measureSchedules(cdp, port, 5000, 1, 0, true))
      out.runs.push(await measureRuns(cdp, port, 3000, 1))
    } else {
      // Skills
      out.skills.push(await measureSkills(cdp, port, 5000, 1))
      out.skills.push(await measureSkills(cdp, port, 3000, 4))
      out.skills.push(await measureSkills(cdp, port, 3000, 6))
      out.skills.push(await measureSkills(cdp, port, 3000, 4, 250))
      out.skills.push(await measureSkills(cdp, port, 10000, 1))

      // Schedules
      out.schedules.push(await measureSchedules(cdp, port, 5000, 1, 0, true))
      out.schedules.push(await measureSchedules(cdp, port, 2000, 4))
      out.schedules.push(await measureSchedules(cdp, port, 2000, 6))
      out.schedules.push(await measureSchedules(cdp, port, 2000, 4, 250))
      out.schedules.push(await measureSchedules(cdp, port, 10000, 1))

      // RunsTable
      out.runs.push(await measureRuns(cdp, port, 3000, 1))
      out.runs.push(await measureRuns(cdp, port, 3000, 4))
      out.runs.push(await measureRuns(cdp, port, 3000, 6))
      out.runs.push(await measureRuns(cdp, port, 3000, 4, 250))
      out.runs.push(await measureRuns(cdp, port, 10000, 1))

      // Dropped IPC recovery
      out.droppedIpc = await measureDroppedIpc(cdp, port)
    }

    if (JSON_OUT) {
      console.log(JSON.stringify(out, null, 2))
    } else {
      console.log('=== SKILLS ===')
      for (const r of out.skills) {
        console.log(
          `${r.scenario.padEnd(24)} TTI=${String(r.ttiMs).padStart(7)}ms  DOM=${String(r.domNodes).padStart(7)}  type10=${String(r.type10WallMs).padStart(7)}ms (JS=${r.type10ScriptMs}ms, layout=${r.type10LayoutMs}ms)  heap=${r.heapMB}MB`
        )
      }
      console.log('\n=== SCHEDULES ===')
      for (const r of out.schedules) {
        const st = r.storm ? `  storm(nonSched=${r.storm.nonScheduleRefetches}, sched=${r.storm.scheduleRefetches}, JS=${r.storm.stormScriptMs}ms)` : ''
        console.log(
          `${r.scenario.padEnd(24)} TTI=${String(r.ttiMs).padStart(7)}ms  DOM=${String(r.domNodes).padStart(7)}  JS=${String(r.scriptMs).padStart(7)}ms  layout=${String(r.layoutMs).padStart(6)}ms  heap=${r.heapMB}MB${st}`
        )
      }
      console.log('\n=== RUNS TABLE ===')
      for (const r of out.runs) {
        console.log(
          `${r.scenario.padEnd(24)} TTI=${String(r.ttiMs).padStart(7)}ms  DOM=${String(r.domNodes).padStart(7)}  rows=${String(r.mountedRows).padStart(5)}  JS=${String(r.scriptMs).padStart(7)}ms  layout=${String(r.layoutMs).padStart(6)}ms  heap=${r.heapMB}MB`
        )
      }
      if (out.droppedIpc) {
        console.log('\n=== DROPPED IPC ===')
        console.log(out.droppedIpc)
      }
    }
  } finally {
    if (chrome) {
      chrome.cdp.ws.close()
      chrome.proc.kill('SIGKILL')
    }
    server.close()
  }
}

await main()
