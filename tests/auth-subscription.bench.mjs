// Measures assertSubscription('claude') latency and CLI spawn counts across normal and bad conditions.
// Run from any checkout root: `node tests/auth-subscription.bench.mjs`
// Old-device simulation: `taskset -c 0 nice -n 19 node tests/auth-subscription.bench.mjs`
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadModule } from './load-module.mjs'

const realDateNow = Date.now
let clockOffsetMs = 0
Date.now = () => realDateNow() + clockOffsetMs

const root = mkdtempSync(join(tmpdir(), 'jarvis-auth-bench-'))
const claudeOkJson = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro', email: 'bench@example.test' })
const claudeLoggedOutJson = JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' })

function listen(onSocket) {
  return new Promise((done) => {
    const server = createServer((socket) => {
      socket.on('error', () => {})
      onSocket(socket)
    }).listen(0, '127.0.0.1', () => done(server))
  })
}

const droppingServer = await listen((socket) => {
  setTimeout(() => socket.destroy(), 5_000).unref()
})

let fixtureId = 0
async function makeFixture({ claudeBody, codexBody }) {
  const dir = join(root, `fx-${++fixtureId}`)
  mkdirSync(dir, { recursive: true })
  const claudeBin = join(dir, 'claude')
  const codexBin = join(dir, 'codex')
  const claudeCountFile = join(dir, 'claude.count')
  const codexCountFile = join(dir, 'codex.count')
  writeFileSync(claudeCountFile, '')
  writeFileSync(codexCountFile, '')

  writeFileSync(claudeBin, `#!/bin/sh\necho x >> "${claudeCountFile}"\n${claudeBody}\n`)
  writeFileSync(codexBin, `#!/bin/sh\necho x >> "${codexCountFile}"\n${codexBody}\n`)
  chmodSync(claudeBin, 0o755)
  chmodSync(codexBin, 0o755)

  const mod = await loadModule('src/main/auth.ts', {
    './config': { cfg: () => ({ providers: { claude: { executable: claudeBin }, codex: { executable: codexBin } } }) },
    './env': { agentEnv: () => ({ PATH: process.env.PATH ?? '', CODEX_HOME: join(dir, 'codex-home') }) },
    './paths': { expandHome: (p) => p, which: () => null, loadLoginEnv: async () => {} }
  })

  const spawns = () => ({
    claude: readFileSync(claudeCountFile, 'utf8').split('\n').filter(Boolean).length,
    codex: readFileSync(codexCountFile, 'utf8').split('\n').filter(Boolean).length
  })
  return { mod, spawns }
}

const claudeFastOk = `sleep 0.05\nprintf '%s\\n' '${claudeOkJson}'`
const claudeFastLoggedOut = `sleep 0.05\nprintf '%s\\n' '${claudeLoggedOutJson}'\nexit 1`
const codexOk = (sleepSec) => `sleep ${sleepSec}\necho "Logged in using ChatGPT"`
const codexDroppedNet = `"${process.execPath}" -e "const n=require('net');const s=n.connect(${droppingServer.address().port},'127.0.0.1');s.on('close',()=>process.exit(1));s.on('error',()=>process.exit(1));"`

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const rows = []

try {
  // 1. Cold start (normal): claude 50ms, codex 200ms
  {
    const { mod, spawns } = await makeFixture({ claudeBody: claudeFastOk, codexBody: codexOk(0.2) })
    const t0 = performance.now()
    await mod.assertSubscription('claude')
    const ms = performance.now() - t0
    const s = spawns()
    rows.push({ scenario: '1. Cold start (claude 50ms, codex 200ms)', 'ms': +ms.toFixed(1), 'claude spawns': s.claude, 'codex spawns': s.codex })
  }

  // 2. Cache expiry (normal): claude 50ms, codex 200ms
  {
    const { mod, spawns } = await makeFixture({ claudeBody: claudeFastOk, codexBody: codexOk(0.2) })
    await mod.assertSubscription('claude')
    const before = spawns()
    clockOffsetMs += 11 * 60_000
    const t0 = performance.now()
    await mod.assertSubscription('claude')
    const ms = performance.now() - t0
    await wait(120)
    const after = spawns()
    rows.push({ scenario: '2. Cache expiry (claude 50ms, codex 200ms)', 'ms': +ms.toFixed(1), 'claude spawns': after.claude - before.claude, 'codex spawns': after.codex - before.codex })
  }

  // 3. Cold start — slow codex (3s)
  {
    const { mod, spawns } = await makeFixture({ claudeBody: claudeFastOk, codexBody: codexOk(3) })
    const t0 = performance.now()
    await mod.assertSubscription('claude')
    const ms = performance.now() - t0
    const s = spawns()
    rows.push({ scenario: '3. Cold start (codex 3,000ms)', 'ms': +ms.toFixed(1), 'claude spawns': s.claude, 'codex spawns': s.codex })
  }

  // 4. Cache expiry — slow codex (3s)
  {
    const { mod, spawns } = await makeFixture({ claudeBody: claudeFastOk, codexBody: codexOk(3) })
    await mod.assertSubscription('claude')
    const before = spawns()
    clockOffsetMs += 11 * 60_000
    const t0 = performance.now()
    await mod.assertSubscription('claude')
    const ms = performance.now() - t0
    await wait(120)
    const after = spawns()
    rows.push({ scenario: '4. Cache expiry (codex 3,000ms)', 'ms': +ms.toFixed(1), 'claude spawns': after.claude - before.claude, 'codex spawns': after.codex - before.codex })
  }

  // 5. Dropped network on codex (socket stalls 5s then drops)
  {
    const { mod, spawns } = await makeFixture({ claudeBody: claudeFastOk, codexBody: codexDroppedNet })
    const t0 = performance.now()
    await mod.assertSubscription('claude')
    const coldMs = performance.now() - t0
    const before = spawns()
    clockOffsetMs += 11 * 60_000
    const t1 = performance.now()
    await mod.assertSubscription('claude')
    const swrMs = performance.now() - t1
    await wait(120)
    const after = spawns()
    rows.push({ scenario: '5a. Dropped net on codex — cold (5s drop)', 'ms': +coldMs.toFixed(1), 'claude spawns': before.claude, 'codex spawns': before.codex })
    rows.push({ scenario: '5b. Dropped net on codex — expiry (5s drop)', 'ms': +swrMs.toFixed(1), 'claude spawns': after.claude - before.claude, 'codex spawns': after.codex - before.codex })
  }

  // 6. Concurrent burst at cache expiry (50 Claude turns, codex 1.5s)
  {
    const { mod, spawns } = await makeFixture({ claudeBody: claudeFastOk, codexBody: codexOk(1.5) })
    await mod.assertSubscription('claude')
    const before = spawns()
    clockOffsetMs += 11 * 60_000
    const t0 = performance.now()
    await Promise.all(Array.from({ length: 50 }, () => mod.assertSubscription('claude')))
    const ms = performance.now() - t0
    await wait(120)
    const after = spawns()
    rows.push({ scenario: '6. 50 concurrent turns at expiry (codex 1.5s)', 'ms': +ms.toFixed(1), 'claude spawns': after.claude - before.claude, 'codex spawns': after.codex - before.codex })
  }

  // 7. Known-bad status (claude logged out, codex 2s) — must still block
  {
    const { mod, spawns } = await makeFixture({ claudeBody: claudeFastLoggedOut, codexBody: codexOk(2) })
    const t0 = performance.now()
    await assert.rejects(() => mod.assertSubscription('claude'), mod.BillingGuardError)
    const ms = performance.now() - t0
    const s = spawns()
    rows.push({ scenario: '7. Known-bad claude (codex 2s, blocks)', 'ms': +ms.toFixed(1), 'claude spawns': s.claude, 'codex spawns': s.codex })
  }

  // 8. Heavy account: 100 turns across 10 cache expiries (codex 1s)
  {
    const { mod, spawns } = await makeFixture({ claudeBody: claudeFastOk, codexBody: codexOk(1) })
    let authWaitMs = 0
    for (let i = 0; i < 100; i++) {
      if (i > 0 && i % 10 === 0) clockOffsetMs += 11 * 60_000
      const c0 = performance.now()
      await mod.assertSubscription('claude')
      authWaitMs += performance.now() - c0
      if (i > 0 && i % 10 === 0) await wait(80) // let background revalidation finish between epochs
    }
    const s = spawns()
    rows.push({ scenario: '8. 100 turns / 10 expiries (codex 1s, auth sum)', 'ms': +authWaitMs.toFixed(1), 'claude spawns': s.claude, 'codex spawns': s.codex })
  }
} finally {
  Date.now = realDateNow
  droppingServer.close()
  rmSync(root, { recursive: true, force: true })
}

console.table(rows)
console.log(JSON.stringify({ value: rows[3]['ms'], lowerIsBetter: true }))
process.exit(0)
