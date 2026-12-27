// How long the boot-time subscription check blocks the main thread while the login shell starts, and how long a run
// started at boot waits for it: on the first start ever (first run) and on one after a good start (next run).
// An argument runs only the scenarios whose name contains it. Run it from another checkout's root to measure that checkout: `cd <checkout> && node <this file>`.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createCipheriv, createDecipheriv } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { loadModule } from './load-module.mjs'

if (process.argv[2] === 'sample') {
  // Auth and paths in one bundle, so both see the same login environment.
  const entry = join(process.env.HOME, 'entry.ts')
  writeFileSync(entry, ['auth', 'paths'].map((m) => `export * from ${JSON.stringify(resolve(`src/main/${m}.ts`))}\n`).join(''))
  // Same cipher work as the Keychain-backed vault, which needs Electron.
  const aes = (make) => make('aes-256-cbc', Buffer.alloc(32, 7), Buffer.alloc(16, 7))
  const vault = {
    encrypt: async (text) => { const c = aes(createCipheriv); return Buffer.concat([c.update(text), c.final()]) },
    decrypt: async (data) => { const d = aes(createDecipheriv); return Buffer.concat([d.update(data), d.final()]).toString() }
  }
  const { authStatus, assertSubscription, keepLoginEnv } = await loadModule(entry, { './config': { cfg: () => ({ providers: { claude: {}, codex: {} } }) } })
  let last = performance.now(), longest = 0
  const beat = () => { const now = performance.now(); longest = Math.max(longest, now - last); last = now }
  const timer = setInterval(beat, 1)
  const start = last
  keepLoginEnv?.(vault)
  const pending = process.argv[3] === 'run' ? assertSubscription('claude') : authStatus(true)
  const sync = performance.now() - start
  const status = await pending
  beat()
  clearInterval(timer)
  console.log(JSON.stringify({ sync, longest, ready: performance.now() - start, claude: status?.claude.detail }))
  // A start that is meant to be remembered lasts until its environment is on disk.
  const file = join(process.env.JARVIS_HOME, 'data/login-env.enc')
  for (let i = 0; process.argv[3] === 'status' && keepLoginEnv && !existsSync(file) && i < 100; i++) await new Promise((r) => setTimeout(r, 10))
  process.exit(0)
} else {
  const run = promisify(execFile)
  const root = mkdtempSync(join(tmpdir(), 'jarvis-login-env-'))
  // Accepts and never answers, or drops the connection after 500 ms.
  const listen = (onSocket) => new Promise((done) => { const s = createServer((c) => { c.on('error', () => {}); onSocket(c) }).listen(0, '127.0.0.1', () => done(s)) })
  const silent = await listen(() => {}), dropping = await listen((c) => setTimeout(() => c.destroy(), 500))
  const read = (server) => `exec 3<>/dev/tcp/127.0.0.1/${server.address().port}; read -t 20 -u 3 || true`
  const only = process.argv[2]
  const scenarios = [
    ['clean rc', '', 5],
    ['800 ms rc', 'sleep 0.8', 3],
    ['2 s rc', 'sleep 2', 3],
    ['5,000 variables, 500 PATH entries', 'for i in $(seq 5000); do export "BENCH_$i=value-$i"; done; for i in $(seq 500); do PATH="/nonexistent/$i:$PATH"; done', 3],
    ['rc reads a connection dropped after 500 ms', read(dropping), 3],
    ['shell killed midway through the rc', 'sleep 0.5; kill -9 $$', 3, true],
    ['rc reads a connection that never answers', read(silent), 1, true]
  ].filter(([name]) => !only || name.includes(only))
  const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
  const rows = []
  try {
    for (const [scenario, rc, count, fallsBack] of scenarios) {
      const home = join(root, String(rows.length)), bin = join(home, 'bin')
      mkdirSync(bin, { recursive: true })
      // The stub only reports a login when it receives a variable that exists nowhere but the login shell.
      writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "{\\"loggedIn\\":true,\\"authMethod\\":\\"claude.ai\\",\\"subscriptionType\\":\\"$FROM_RC\\"}"\n')
      writeFileSync(join(bin, 'codex'), '#!/bin/sh\necho "Logged in using ChatGPT"\n')
      for (const name of ['claude', 'codex']) chmodSync(join(bin, name), 0o755)
      writeFileSync(join(home, '.bash_profile'), `${rc}\nexport FROM_RC=seen PATH="$PATH:${bin}"\n`)
      const profile = join(home, '.bash_profile'), slow = readFileSync(profile, 'utf8')
      const sample = async (kind) => JSON.parse((await run(process.execPath, [fileURLToPath(import.meta.url), 'sample', kind], {
        env: { PATH: process.env.PATH, HOME: home, JARVIS_HOME: join(home, '.jarvis'), SHELL: '/bin/bash' }, timeout: 60_000
      })).stdout.trim().split('\n').pop())
      const samples = [], first = [], next = []
      for (let i = 0; i < count; i++) {
        rmSync(join(home, '.jarvis'), { recursive: true, force: true })
        samples.push(await sample('status'))
        if (!fallsBack) assert.equal(samples.at(-1).claude, 'Claude seen subscription')
        rmSync(join(home, '.jarvis'), { recursive: true, force: true })
        // Without the login PATH there is no CLI to start, so a first run that falls back has no time to report.
        if (!fallsBack) first.push(await sample('run'))
        // The earlier good start: same rc, without what goes wrong in it.
        writeFileSync(profile, slow.replace(rc, fallsBack ? '' : rc))
        await sample('status')
        writeFileSync(profile, slow)
        try { next.push(await sample('run')) } catch (err) { if (!fallsBack) throw err } // refused: no CLI on the fallback PATH
      }
      const mid = (list, k) => +median(list.map((s) => s[k])).toFixed(2)
      rows.push({ scenario, 'sync ms': mid(samples, 'sync'), 'longest ms': mid(samples, 'longest'), 'ready ms': mid(samples, 'ready'),
        'first run ms': first.length ? mid(first, 'ready') : null, 'next run ms': next.length ? mid(next, 'ready') : 'refused', 'next run longest ms': next.length ? mid(next, 'longest') : null })
    }
  } finally {
    silent.close(); dropping.close()
    rmSync(root, { recursive: true, force: true })
  }
  console.table(rows)
  console.log(JSON.stringify({ value: (rows[1] ?? rows[0])['longest ms'], lowerIsBetter: true }))
  process.exit(0)
}
