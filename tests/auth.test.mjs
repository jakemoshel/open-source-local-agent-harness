process.env.JARVIS_OWNER_PHONE ??= '+15551234567'
process.env.JARVIS_OWNER_SLACK ??= 'U0123ABCD'
import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import test from 'node:test'
import { loadModule } from './load-module.mjs'

const loggedOut = JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' })

async function setup(claudeResponse, kv = new Map()) {
  const { EventEmitter } = await import('node:events')
  const bus = new EventEmitter()
  const authUpdates = []
  bus.on('auth:updated', (v) => authUpdates.push(v))
  const calls = []
  const execFile = () => { throw new Error('Use the promisified execFile') }
  execFile[promisify.custom] = async (_bin, args) => {
    calls.push(args)
    if (args[0] === 'login') return { stdout: '', stderr: 'Logged in using ChatGPT' }
    if (claudeResponse instanceof Error) throw claudeResponse
    return { stdout: claudeResponse, stderr: '' }
  }
  const m = await loadModule('src/main/auth.ts', {
    'node:child_process': { execFile },
    './bus': { bus },
    './config': { cfg: () => ({ providers: { claude: { executable: '/bin/echo' }, codex: { executable: '/bin/echo' } } }) },
    './db': { kvGet: (k) => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    './env': { agentEnv: () => ({ CODEX_HOME: '/nonexistent/jarvis-auth-test' }) },
    './paths': { expandHome: (p) => p, which: () => null, loadLoginEnv: async () => {} }
  })
  return { m, calls, kv, authUpdates }
}

const failure = (stdout, extra = {}) => Object.assign(new Error('Command failed: claude auth status'), { code: 1, stdout, stderr: '', ...extra })

test('Claude exit 1 with loggedIn:false is a definite logout, not an unknown check', async () => {
  const { m } = await setup(failure(loggedOut))
  const status = (await m.authStatus()).claude
  assert.equal(status.ok, false)
  assert.equal(status.installed, true)
  assert.notEqual(status.unknown, true)
  assert.match(status.detail, /Not logged in/)
  await assert.rejects(m.assertSubscription('claude'), m.BillingGuardError)
})

test('successful status must explicitly say loggedIn:true before subscription is accepted', async () => {
  for (const stdout of ['{}', 'null', '[]', '{"loggedIn":"false"}', '{"loggedIn":true}', 'not json']) {
    const { m } = await setup(stdout)
    const status = (await m.authStatus()).claude
    assert.equal(status.ok, false, stdout)
    assert.equal(status.unknown, true, stdout)
    await m.assertSubscription('claude')
  }
})

test('valid subscription and API-key status preserve billing enforcement', async () => {
  const { m } = await setup(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro', email: 'alex@example.test' }))
  assert.equal((await m.authStatus()).claude.ok, true)
  await m.assertSubscription('claude')
  for (const authMethod of ['api_key', 'console']) {
    const { m } = await setup(JSON.stringify({ loggedIn: true, authMethod }))
    assert.equal((await m.authStatus()).claude.unknown, undefined)
    await assert.rejects(m.assertSubscription('claude'), m.BillingGuardError)
  }
})

test('successful logged-out response is definite too', async () => {
  const { m } = await setup(loggedOut)
  assert.notEqual((await m.authStatus()).claude.unknown, true)
  await assert.rejects(m.assertSubscription('claude'), m.BillingGuardError)
})

test('timeouts, spawn errors and contradictory nonzero responses stay unknown', async () => {
  for (const err of [failure(loggedOut, { killed: true }), failure(loggedOut, { code: 'ENOENT' }), failure(loggedOut, { signal: 'SIGTERM' }), failure('{}'), failure('{"loggedIn":true,"authMethod":"claude.ai"}'), failure('not json')]) {
    const { m } = await setup(err)
    assert.equal((await m.authStatus()).claude.unknown, true, JSON.stringify(err))
    await m.assertSubscription('claude')
  }
})

test('incomplete native Claude install is still identified', async () => {
  const { m } = await setup(failure('', { stderr: 'native binary not installed' }))
  const status = (await m.authStatus()).claude
  assert.equal(status.installed, false)
  assert.notEqual(status.unknown, true)
})

test('only a definite change in sign-in state is announced, never an unreadable check or the first look', async () => {
  const { authChanges } = await loadModule('src/main/auth-watch.ts', {
    './auth': { authStatus() {} }, './db': { audit() {}, kvGet() {}, kvSet() {} }, './gateways': { deliver() {} }
  })
  const s = (claude, codex = { ok: true, installed: true, detail: 'ok' }) => ({ claude: { installed: true, detail: 'd', ...claude }, codex })
  assert.deepEqual(authChanges({}, s({ ok: false })), [], 'no baseline yet')
  assert.deepEqual(authChanges({ claude: true }, s({ ok: false, unknown: true })), [], 'a failed check is not a logout')
  assert.deepEqual(authChanges({ claude: true }, s({ ok: false, detail: 'Not logged in' })).map((c) => [c.provider, c.ok]), [['claude', false]])
  assert.deepEqual(authChanges({ claude: false, codex: true }, s({ ok: true })).map((c) => [c.provider, c.ok]), [['claude', true]])
})

test('auth-watch emits auth:changed on first definite Codex sign-in without sending a baseline text', async (t) => {
  const { EventEmitter } = await import('node:events')
  const { tick } = await import('./load-module.mjs')
  const bus = new EventEmitter()
  const events = []
  const texts = []
  const kv = new Map()
  bus.on('auth:changed', (e) => events.push(e))
  const status = {
    claude: { ok: false, installed: false, detail: 'not installed' },
    codex: { ok: true, installed: true, detail: 'ChatGPT subscription' }
  }
  const mod = await loadModule('src/main/auth-watch.ts', {
    './auth': { authStatus: async () => status },
    './bus': { bus },
    './db': { audit() {}, kvGet: (k) => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    './gateways': { deliver: async (_g, _to, text) => texts.push(text) }
  })
  t.after(mod.stopAuthWatch)
  mod.startAuthWatch()
  await tick()
  await tick()
  assert.deepEqual(events, [{ provider: 'codex', ok: true }])
  assert.deepEqual(texts, [])

  // Starting again with unchanged state must not re-emit.
  mod.startAuthWatch()
  await tick()
  await tick()
  assert.deepEqual(events, [{ provider: 'codex', ok: true }])
})
test('displayAuthStatus serves fresh persisted cache with zero CLI spawns, and refreshes stale cache in background with auth:updated', async () => {
  const saved = {
    claude: { ok: true, installed: true, method: 'claude.ai', plan: 'pro', detail: 'Claude pro subscription' },
    codex: { ok: true, installed: true, method: 'chatgpt', detail: 'ChatGPT subscription' }
  }
  // Fresh persisted cache -> 0 CLI calls
  const freshKv = new Map([['auth:last', { at: Date.now() - 30_000, value: saved }]])
  const fresh = await setup(loggedOut, freshKv)
  assert.deepEqual(await fresh.m.displayAuthStatus(), saved)
  assert.equal(fresh.calls.length, 0)
  // Explicit force=true bypasses cache
  const forced = await fresh.m.displayAuthStatus(true)
  assert.equal(forced.claude.ok, false)
  assert.equal(fresh.calls.length, 2)

  // Stale persisted cache -> returns immediately, refreshes in background, pushes auth:updated
  const staleKv = new Map([['auth:last', { at: Date.now() - 20 * 60_000, value: saved }]])
  const stale = await setup(loggedOut, staleKv)
  assert.deepEqual(await stale.m.displayAuthStatus(), saved)
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(stale.calls.length, 2)
  assert.equal(stale.authUpdates.length, 1)
  assert.equal(stale.authUpdates[0].claude.ok, false)
  assert.equal(staleKv.get('auth:last').value.claude.ok, false)
})

test('transient unknown background auth failure preserves persisted good cache and does not emit false auth:updated', async () => {
  const saved = {
    claude: { ok: true, installed: true, method: 'claude.ai', plan: 'pro', detail: 'Claude pro subscription' },
    codex: { ok: true, installed: true, method: 'chatgpt', detail: 'ChatGPT subscription' }
  }
  const kv = new Map([['auth:last', { at: Date.now() - 20 * 60_000, value: saved }]])
  const { m, authUpdates } = await setup(failure('', { killed: true }), kv)
  assert.deepEqual(await m.displayAuthStatus(), saved)
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(authUpdates.length, 0, 'unknown failure must not push a false logout')
  assert.equal(kv.get('auth:last').value.claude.ok, true, 'persisted good auth is preserved')
  assert.equal((await m.displayAuthStatus()).claude.ok, true, 'cached good status is retained during transient failure')
})

test('corrupt persisted auth cache safely falls back to live CLI check', async () => {
  const kv = new Map([['auth:last', { at: 'bad', value: null }]])
  const { m, calls } = await setup(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' }), kv)
  const status = await m.displayAuthStatus()
  assert.equal(status.claude.ok, true)
  assert.equal(calls.length, 2)
})

test('forced boot auth check preserves persisted status on unknown failure and emits auth:updated on definite change', async () => {
  const saved = {
    claude: { ok: true, installed: true, method: 'claude.ai', plan: 'pro', detail: 'Claude pro subscription' },
    codex: { ok: true, installed: true, method: 'chatgpt', detail: 'ChatGPT subscription' }
  }
  const unknownBoot = await setup(failure('', { killed: true }), new Map([['auth:last', { at: Date.now() - 20 * 60_000, value: saved }]]))
  const live = await unknownBoot.m.authStatus(true)
  assert.equal(live.claude.unknown, true, 'explicit force returns the live result')
  assert.equal((await unknownBoot.m.displayAuthStatus()).claude.ok, true, 'in-memory cache retains persisted good status on unreadable boot check')
  assert.equal(unknownBoot.authUpdates.length, 0)

  const changedBoot = await setup(loggedOut, new Map([['auth:last', { at: Date.now() - 20 * 60_000, value: saved }]]))
  await changedBoot.m.authStatus(true)
  assert.equal(changedBoot.authUpdates.length, 1, 'definite change on forced boot check emits auth:updated')
  assert.equal(changedBoot.authUpdates[0].claude.ok, false)
})

test('persisted display status does not authorize a run after logout', async () => {
  const saved = {
    claude: { ok: true, installed: true, method: 'claude.ai', plan: 'pro', detail: 'Claude pro subscription' },
    codex: { ok: true, installed: true, method: 'chatgpt', detail: 'ChatGPT subscription' }
  }
  const kv = new Map([['auth:last', { at: Date.now(), value: saved }]])
  const { m, calls } = await setup(loggedOut, kv)
  assert.deepEqual(await m.displayAuthStatus(), saved)
  assert.equal(calls.length, 0)
  await assert.rejects(m.assertSubscription('claude'), m.BillingGuardError)
  assert.deepEqual(calls.map(args => args[0]), ['auth', 'auth'])
})

const claudeOk = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro', email: 'alex@example.test' })

async function setupDynamic(handler, extraMocks = {}) {
  const calls = []
  const execFile = () => { throw new Error('Use the promisified execFile') }
  execFile[promisify.custom] = async (_bin, args) => {
    const provider = args[0] === 'login' ? 'codex' : 'claude'
    calls.push(provider)
    return handler(provider, args)
  }
  const m = await loadModule('src/main/auth.ts', {
    'node:child_process': { execFile },
    './config': { cfg: () => ({ providers: { claude: { executable: '/bin/echo' }, codex: { executable: '/bin/echo' } } }) },
    './env': { agentEnv: () => ({ CODEX_HOME: '/nonexistent/jarvis-auth-test' }) },
    './paths': { expandHome: (p) => p, which: () => null },
    './db': { kvGet: () => null, kvSet() {} },
    ...extraMocks
  })
  return { m, calls }
}

test('assertSubscription checks only the requested provider and ignores a hung other provider', async () => {
  const never = new Promise(() => {})
  const { m, calls } = await setupDynamic((provider) => {
    if (provider === 'codex') return never
    return { stdout: claudeOk, stderr: '' }
  })
  await m.assertSubscription('claude')
  assert.deepEqual(calls, ['claude'])

  const { m: m2, calls: calls2 } = await setupDynamic((provider) => {
    if (provider === 'claude') return never
    return { stdout: '', stderr: 'Logged in using ChatGPT' }
  })
  await m2.assertSubscription('codex')
  assert.deepEqual(calls2, ['codex'])
})

test('stale-while-revalidate returns immediately on expired ok, coalesces concurrent turns, and blocks next turn after logout', async (t) => {
  const { deferred, tick } = await import('./load-module.mjs')
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  t.after(() => { Date.now = realNow })

  let nextClaude = async () => ({ stdout: claudeOk, stderr: '' })
  const { m, calls } = await setupDynamic((provider) => {
    if (provider === 'codex') throw new Error('codex must not be called')
    return nextClaude()
  })

  // Cold start populates cache with ok=true.
  await m.assertSubscription('claude')
  assert.deepEqual(calls, ['claude'])

  // Fresh cache hit: no CLI call.
  await m.assertSubscription('claude')
  assert.equal(calls.length, 1)

  // Advance past 10-minute TTL; next background revalidation is slow and will report logged out.
  now += 11 * 60_000
  const revalidate = deferred()
  const started = deferred()
  nextClaude = () => { started.resolve(); return revalidate.promise }

  // Concurrent turns at expiry return immediately without waiting for revalidation, and spawn only 1 background check.
  await Promise.all([m.assertSubscription('claude'), m.assertSubscription('claude'), m.assertSubscription('claude')])
  await started.promise
  assert.equal(calls.length, 2)

  // Background revalidation finishes with definite logout.
  revalidate.resolve({ stdout: loggedOut, stderr: '' })
  await tick()
  await tick()

  // Next turn sees known-bad status, re-checks synchronously, and blocks immediately.
  nextClaude = async () => ({ stdout: loggedOut, stderr: '' })
  await assert.rejects(m.assertSubscription('claude'), m.BillingGuardError)
  assert.equal(calls.length, 3)

  // Once the user signs back in, the next turn re-checks and unblocks immediately without waiting for TTL.
  nextClaude = async () => ({ stdout: claudeOk, stderr: '' })
  await m.assertSubscription('claude')
  assert.equal(calls.length, 4)
})

test('known-bad status never serves stale and transient unknown during SWR recovers cleanly', async (t) => {
  const { tick } = await import('./load-module.mjs')
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  t.after(() => { Date.now = realNow })

  let claudeResult = { stdout: claudeOk, stderr: '' }
  const { m, calls } = await setupDynamic((provider) => {
    if (provider === 'codex') throw new Error('codex must not be called')
    if (claudeResult instanceof Error) throw claudeResult
    return claudeResult
  })

  await m.assertSubscription('claude')
  assert.equal(calls.length, 1)

  // Stale ok -> background revalidation times out (unknown: true).
  now += 11 * 60_000
  claudeResult = failure('', { killed: true })
  await m.assertSubscription('claude')
  await tick()
  await tick()
  assert.equal(calls.length, 2)

  // Next turn sees ok=false (unknown), re-checks synchronously, still unknown -> fails open.
  await m.assertSubscription('claude')
  assert.equal(calls.length, 3)

  // Network recovers -> next turn caches ok=true again.
  claudeResult = { stdout: claudeOk, stderr: '' }
  await m.assertSubscription('claude')
  assert.equal(calls.length, 4)
  await m.assertSubscription('claude')
  assert.equal(calls.length, 4)
})

test('authStatus reuses per-provider cache populated by assertSubscription and recovers after loadLoginEnv failure', async () => {
  let failEnv = false
  const { m, calls } = await setupDynamic(
    (provider) => provider === 'claude' ? { stdout: claudeOk, stderr: '' } : { stdout: '', stderr: 'Logged in using ChatGPT' },
    { './paths': { expandHome: (p) => p, which: () => null, loadLoginEnv: async () => { if (failEnv) throw new Error('env boom') } } }
  )

  // Status waits for the shell; a failed lookup must not prevent later checks.
  failEnv = true
  await assert.rejects(m.authStatus(), /env boom/)
  failEnv = false

  // Warm only Claude via assertSubscription.
  await m.assertSubscription('claude')
  assert.deepEqual(calls, ['claude'])

  // authStatus() reuses cached Claude and only checks Codex.
  const status = await m.authStatus()
  assert.equal(status.claude.ok, true)
  assert.equal(status.codex.ok, true)
  assert.deepEqual(calls, ['claude', 'codex'])
})

test('authStatus invalidates 10m cache immediately when an auth file changes on disk', async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-auth-mtime-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const codexAuthFile = join(dir, 'auth.json')
  writeFileSync(codexAuthFile, JSON.stringify({ auth_mode: 'chatgpt' }))

  let codexOk = true
  const calls = []
  const execFile = () => { throw new Error('Use the promisified execFile') }
  execFile[promisify.custom] = async (_bin, args) => {
    calls.push(args[0])
    if (args[0] === 'login') {
      if (codexOk) return { stdout: '', stderr: 'Logged in using ChatGPT' }
      throw Object.assign(new Error('Not logged in'), { code: 1, stdout: '', stderr: 'Not logged in' })
    }
    return { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '' }
  }
  const m = await loadModule('src/main/auth.ts', {
    'node:child_process': { execFile },
    './config': { cfg: () => ({ providers: { claude: { executable: '/bin/echo' }, codex: { executable: '/bin/echo' } } }) },
    './env': { agentEnv: () => ({ CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir }) },
    './db': { kvGet: () => null, kvSet() {} },
    './paths': { expandHome: (p) => p, which: () => null }
  })

  // First call populates cache; second call within 10m hits cache without spawning.
  assert.equal((await m.authStatus()).codex.ok, true)
  assert.equal(calls.length, 2)
  assert.equal((await m.authStatus()).codex.ok, true)
  assert.equal(calls.length, 2)

  // Modifying auth.json invalidates the cache immediately (even within 10m).
  codexOk = false
  writeFileSync(codexAuthFile, JSON.stringify({ auth_mode: null, updated: 'logout' }))
  await assert.rejects(m.assertSubscription('codex'), m.BillingGuardError)
  assert.equal(calls.length, 3)
  assert.equal(calls.at(-1), 'login')
})

test('auth-watch gates idle checks on auth-file mtime, polls every 2h, and backs off on unknown', async (t) => {
  const { EventEmitter } = await import('node:events')
  const { deferred, tick } = await import('./load-module.mjs')
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const origDateNow = Date.now

  let now = Date.UTC(2027, 0, 1, 0, 0, 0)
  let intervalFn = null
  let intervalMs = 0
  globalThis.setInterval = (fn, ms) => {
    intervalFn = fn
    intervalMs = ms
    return { unref() { return this } }
  }
  globalThis.clearInterval = () => { intervalFn = null }
  Date.now = () => now

  const bus = new EventEmitter()
  const kv = new Map()
  const texts = []
  let fp = 'fp-1'
  let checks = 0
  let currentStatus = {
    claude: { ok: true, installed: true, detail: 'ok' },
    codex: { ok: true, installed: true, detail: 'ok' }
  }
  let pendingCheck = null

  const mod = await loadModule('src/main/auth-watch.ts', {
    './auth': {
      authFileFingerprint: () => fp,
      authStatus: async () => {
        checks++
        if (pendingCheck) return pendingCheck.promise
        return currentStatus
      }
    },
    './bus': { bus },
    './db': { audit() {}, kvGet: (k) => kv.get(k), kvSet: (k, v) => kv.set(k, v) },
    './gateways': { deliver: async (_g, _to, text) => texts.push(text) }
  })

  t.after(() => {
    mod.stopAuthWatch()
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    Date.now = origDateNow
  })

  const step = async (ms) => {
    now += ms
    intervalFn()
    for (let i = 0; i < 4; i++) await tick()
  }

  mod.startAuthWatch()
  for (let i = 0; i < 4; i++) await tick()
  assert.equal(checks, 1)
  assert.equal(intervalMs, 5 * 60_000)

  // Unchanged fingerprint for 1h55m spawns 0 additional checks.
  for (let i = 0; i < 23; i++) await step(5 * 60_000)
  assert.equal(checks, 1)

  // At 2h mark, periodic fallback check runs.
  await step(5 * 60_000)
  assert.equal(checks, 2)

  // Auth-file fingerprint change triggers an immediate check on the very next 5m tick.
  fp = 'fp-2'
  currentStatus = {
    claude: { ok: true, installed: true, detail: 'ok' },
    codex: { ok: false, installed: true, detail: 'Not logged in' }
  }
  await step(5 * 60_000)
  assert.equal(checks, 3)
  assert.equal(texts.length, 1)
  assert.match(texts[0], /ChatGPT \(Codex\) is signed out/)

  // Unknown result backs off (5m -> 15m -> 30m) instead of polling every 5m.
  currentStatus = {
    claude: { ok: false, installed: true, unknown: true, detail: 'timeout' },
    codex: { ok: true, installed: true, detail: 'ok' }
  }
  fp = 'fp-3'
  await step(5 * 60_000) // triggers check #4 -> unknown -> next in 5m
  assert.equal(checks, 4)
  await step(5 * 60_000) // triggers check #5 -> unknown -> next in 15m
  assert.equal(checks, 5)
  await step(5 * 60_000) // 5m elapsed (< 15m): skipped
  assert.equal(checks, 5)
  await step(10 * 60_000) // 15m elapsed: triggers check #6 -> unknown -> next in 30m
  assert.equal(checks, 6)

  // Re-entrancy guard: overlapping tick while a CLI check is hung does not start a second check.
  pendingCheck = deferred()
  fp = 'fp-4'
  await step(5 * 60_000) // starts check #7 (in flight)
  assert.equal(checks, 7)
  fp = 'fp-5'
  await step(5 * 60_000) // still in flight -> must not overlap
  assert.equal(checks, 7)
  pendingCheck.resolve({
    claude: { ok: true, installed: true, detail: 'ok' },
    codex: { ok: true, installed: true, detail: 'ok' }
  })
  pendingCheck = null
  for (let i = 0; i < 4; i++) await tick()
})

test('authStatus does not call agentEnv before loadLoginEnv completes on cold startup', async () => {
  const { deferred } = await import('./load-module.mjs')
  const loginReady = deferred()
  let loginResolved = false
  let envCallsBeforeLogin = 0
  const execFile = () => { throw new Error('Use the promisified execFile') }
  execFile[promisify.custom] = async (_bin, args) => {
    if (args[0] === 'login') return { stdout: '', stderr: 'Logged in using ChatGPT' }
    return { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '' }
  }
  const m = await loadModule('src/main/auth.ts', {
    'node:child_process': { execFile },
    './config': { cfg: () => ({ providers: { claude: { executable: '/bin/echo' }, codex: { executable: '/bin/echo' } } }) },
    './db': { kvGet: () => null, kvSet() {} },
    './env': {
      agentEnv: () => {
        if (!loginResolved) envCallsBeforeLogin++
        return { CODEX_HOME: '/nonexistent/jarvis-cold-start' }
      }
    },
    './paths': {
      expandHome: (p) => p,
      which: () => null,
      loadLoginEnv: async () => { await loginReady.promise; loginResolved = true }
    }
  })

  const pending = m.authStatus(true)
  assert.equal(envCallsBeforeLogin, 0, 'must not call agentEnv/loginEnv synchronously before loadLoginEnv')
  loginReady.resolve()
  const status = await pending
  assert.equal(status.claude.ok, true)
  assert.equal(status.codex.ok, true)
  assert.equal(envCallsBeforeLogin, 0)
})
