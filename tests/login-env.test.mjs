import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { loadModule } from './load-module.mjs'

/** Real encryption with a key that, like the Keychain's, outlives a restart but is not beside the file. */
function memoryVault() {
  const key = randomBytes(32)
  return {
    encrypt: async (text) => {
      const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([c.update(text, 'utf8'), c.final()])
      return Buffer.concat([iv, c.getAuthTag(), body])
    },
    decrypt: async (data) => {
      const d = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)).setAuthTag(data.subarray(12, 28))
      return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString('utf8')
    }
  }
}

async function until(check, message) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail(message)
}

/** A fresh paths module whose login shell is `script`; `$1`/`$2` are the real shell arguments. `restart` is the next boot, with another script if given. */
async function withShell(t, script, { vault = memoryVault(), entry = 'src/main/paths.ts', mocks } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'jarvis-login-env-')))
  const shell = join(dir, 'shell'), file = join(dir, 'home/data/login-env.enc'), before = { ...process.env }
  const setScript = (body) => writeFileSync(shell, `#!/bin/bash\necho run >> "${dir}/runs"\n${body}\n`, { mode: 0o755 })
  setScript(script)
  Object.assign(process.env, { SHELL: shell, JARVIS_HOME: join(dir, 'home') })
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k]
    Object.assign(process.env, before)
    rmSync(dir, { recursive: true, force: true })
  })
  const boot = async () => { const m = await loadModule(entry, mocks); m.keepLoginEnv(vault); return m }
  const stored = async () => { try { return JSON.parse(await vault.decrypt(readFileSync(file))) } catch { return null } }
  return {
    dir, file, vault, stored,
    /** The next start's environment is on disk. */
    saved: (name) => until(async () => (await stored())?.env.FROM_RC === name, `${name} was not saved`),
    runs: () => readFileSync(join(dir, 'runs'), 'utf8').trim().split('\n').length,
    restart: (body) => { if (body !== undefined) setScript(body); return boot() },
    paths: await boot()
  }
}
const PRINT = 'exec /bin/sh -c "$2"'

test('loading the login environment leaves the event loop free and starts one shell for concurrent callers', async (t) => {
  const { paths, runs } = await withShell(t, `echo "rc noise"; sleep 0.3; export FROM_RC="a=b
c"; ${PRINT}`)
  let beats = 0
  const timer = setInterval(() => beats++, 10)
  await Promise.all([paths.loadLoginEnv(), paths.loadLoginEnv()])
  clearInterval(timer)
  assert.ok(beats >= 5, `event loop ran ${beats} times`)
  assert.equal(paths.loginEnv().FROM_RC, 'a=b\nc')
  assert.equal(paths.loginEnv().PWD, undefined)
  await paths.loadLoginEnv()
  assert.equal(runs(), 1)
})

test('a caller that cannot wait gets the same environment while the load is running', async (t) => {
  const { paths } = await withShell(t, `export FROM_RC=yes; ${PRINT}`)
  const loading = paths.loadLoginEnv()
  const env = paths.loginEnv()
  assert.equal(env.FROM_RC, 'yes')
  await loading
  assert.equal(paths.loginEnv(), env)
})

test('an rc file that reads stdin sees end of input', async (t) => {
  const { paths } = await withShell(t, `read -r line; export FROM_RC=yes; ${PRINT}`)
  const started = Date.now()
  await paths.loadLoginEnv()
  assert.equal(paths.loginEnv().FROM_RC, 'yes')
  assert.ok(Date.now() - started < 5000)
})

test('a failed or missing login shell falls back to the standard PATH', async (t) => {
  const { paths, dir } = await withShell(t, 'exit 3')
  await paths.loadLoginEnv()
  assert.deepEqual(paths.loginEnv(), {})
  assert.ok(paths.resolveLoginPath().split(':').includes('/usr/bin'))
  assert.equal(paths.which('sh') !== null, true)

  writeFileSync(join(dir, 'shell'), '#!/bin/bash\nprintf "__ENV_START__PATH=/partial"\nkill -9 $$\n')
  const crashed = await loadModule('src/main/paths.ts')
  await crashed.loadLoginEnv()
  assert.deepEqual(crashed.loginEnv(), {}, 'a shell that dies midway leaves nothing half-read')

  process.env.SHELL = join(dir, 'missing')
  const missing = await loadModule('src/main/paths.ts')
  await missing.loadLoginEnv()
  assert.deepEqual(missing.loginEnv(), {})
})

test('a stalled shell that ignores SIGTERM is ended at the timeout, with the command it was waiting for', async (t) => {
  const { paths, dir } = await withShell(t, `trap '' TERM; /bin/sh -c 'echo $$ > "$0.pid"; exec sleep 60' "$0"; ${PRINT}`)
  const started = Date.now()
  await paths.loadLoginEnv()
  assert.ok(Date.now() - started < 11_000)
  assert.deepEqual(paths.loginEnv(), {})
  const pid = Number(readFileSync(join(dir, 'shell.pid'), 'utf8'))
  const running = () => { try { return process.kill(pid, 0) } catch { return false } }
  for (let i = 0; i < 50 && running(); i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal(running(), false, 'the stalled command does not outlive the shell')
})

test('which returns the first executable file on the login PATH and refreshes on invalidation, verify, or TTL', async (t) => {
  const { paths, dir } = await withShell(t, 'export PATH="$(dirname "$0")/a:$(dirname "$0")/b:$PATH"; ' + PRINT)
  for (const d of ['a', 'b']) mkdirSync(join(dir, d))
  await paths.loadLoginEnv()
  assert.equal(paths.which('jarvis-tool'), null)
  writeFileSync(join(dir, 'b/jarvis-tool'), '', { mode: 0o755 })
  // Negative result is cached briefly, then cleared on invalidation.
  assert.equal(paths.which('jarvis-tool'), null)
  paths.clearWhichCache('jarvis-tool')
  assert.equal(paths.which('jarvis-tool'), join(dir, 'b/jarvis-tool'))
  writeFileSync(join(dir, 'a/jarvis-tool'), '', { mode: 0o644 })
  paths.clearWhichCache('jarvis-tool')
  assert.equal(paths.which('jarvis-tool'), join(dir, 'b/jarvis-tool'), 'a file without the execute bit is skipped')
  chmodSync(join(dir, 'a/jarvis-tool'), 0o755)
  paths.clearWhichCache('jarvis-tool')
  assert.equal(paths.which('jarvis-tool'), join(dir, 'a/jarvis-tool'))
  // Removing the cached binary is caught immediately when verify: true is passed.
  rmSync(join(dir, 'a/jarvis-tool'))
  assert.equal(paths.which('jarvis-tool', { verify: true }), join(dir, 'b/jarvis-tool'))
  mkdirSync(join(dir, 'a/jarvis-dir'))
  assert.equal(paths.which('jarvis-dir'), null)
  assert.equal(paths.which(join(dir, 'b/jarvis-tool')), join(dir, 'b/jarvis-tool'))
})

const GOOD = `export FROM_RC=good PATH="/good/bin:$PATH"; ${PRINT}`

test('the first start ever has nothing saved, so it waits for the shell', async (t) => {
  const { paths, file, saved } = await withShell(t, `sleep 0.3; ${GOOD}`)
  assert.equal(existsSync(file), false)
  await paths.lastGoodLoginEnv()
  assert.equal(paths.loginEnv().FROM_RC, 'good')
  await saved('good')
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('nothing from the environment is on disk in plaintext', async (t) => {
  const names = ['FOO_API_KEY', 'FOO_TOKEN', 'FOO_SECRET', 'PLAIN_NAME']
  const { dir, restart, saved, stored } = await withShell(t, `export ${names.map((n) => `${n}=value-of-${n}`).join(' ')}; ${GOOD}`)
  await saved('good')
  // Only the script that exports them may contain them: scan everything Jarvis wrote.
  const scan = () => {
    const files = readdirSync(join(dir, 'home'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
    assert.ok(files.length)
    for (const f of files) {
      const text = readFileSync(join(f.parentPath, f.name), 'latin1')
      for (const secret of [...names, 'value-of-', '/good/bin', 'FROM_RC']) assert.equal(text.includes(secret), false, `${f.name} contains ${secret}`)
    }
  }
  scan()
  const env = (await stored()).env
  for (const n of names) assert.equal(env[n], `value-of-${n}`, 'yet the next start has it')
  await restart(`export FOO_TOKEN=value-of-rotated; export FROM_RC=new; ${PRINT}`)
  await saved('new')
  scan()
})

for (const [name, vault] of [
  ['unavailable', { encrypt: async () => { throw new Error('locked') }, decrypt: async () => { throw new Error('locked') } }],
  ['waiting for the owner', { encrypt: () => new Promise(() => {}), decrypt: () => new Promise(() => {}) }]
]) test(`with encryption ${name}, nothing is written and runs wait for the shell`, async (t) => {
  const { dir, file, restart } = await withShell(t, GOOD, { vault })
  mkdirSync(join(dir, 'home/data'), { recursive: true })
  writeFileSync(file, 'sealed')
  const next = await restart(`sleep 0.2; ${GOOD}`)
  await next.lastGoodLoginEnv()
  assert.equal(next.loginEnv().FROM_RC, 'good')
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(readdirSync(join(dir, 'home/data')), ['login-env.enc'])
  assert.equal(readFileSync(file, 'utf8'), 'sealed')
  // A failing shell must not leave the run waiting on the vault for ever.
  const failed = await restart('exit 3')
  const started = Date.now()
  await failed.lastGoodLoginEnv()
  assert.ok(Date.now() - started < 3000)
  assert.deepEqual(failed.loginEnv(), {})
})

test('later starts use the last good environment at once and swap to the shell\'s answer when it arrives', async (t) => {
  const { restart, runs, saved } = await withShell(t, GOOD)
  await saved('good')
  const next = await restart(`sleep 0.5; export FROM_RC=new ADDED=1 PATH="/new/bin:$PATH"; ${PRINT}`)
  const started = Date.now()
  await next.lastGoodLoginEnv()
  assert.ok(Date.now() - started < 300, 'does not wait for the shell')
  const before = next.loginEnv()
  assert.equal(before.FROM_RC, 'good')
  assert.match(next.resolveLoginPath(), /^\/good\/bin:/)
  // Everything that installs, updates or signs in still waits for the shell itself.
  await next.loadLoginEnv()
  assert.equal(next.loginEnv().FROM_RC, 'new')
  assert.equal(next.loginEnv().ADDED, '1')
  assert.match(next.resolveLoginPath(), /^\/new\/bin:/, 'PATH changes with the environment')
  assert.doesNotMatch(next.resolveLoginPath(), /\/good\/bin/)
  assert.equal(before.FROM_RC, 'good', 'an environment already handed out is never edited')
  assert.equal(runs(), 2)
  await saved('new')
})

test('once the shell answers, the environment is exactly what it reported, whatever was saved', async (t) => {
  const { restart, file, saved } = await withShell(t, GOOD)
  await saved('good')
  const cached = await restart(`export ONLY="x=1
two"; ${PRINT}`)
  await cached.lastGoodLoginEnv()
  await cached.loadLoginEnv()
  await saved(undefined)
  rmSync(file)
  const clean = await restart()
  await clean.loadLoginEnv()
  assert.deepEqual(cached.loginEnv(), clean.loginEnv())
  assert.equal('FROM_RC' in cached.loginEnv(), false, 'a variable removed from the rc is gone')
  assert.equal(cached.resolveLoginPath(), clean.resolveLoginPath())
})

for (const [name, script] of [
  ['hung', 'trap "" TERM; sleep 60'],
  ['failing', 'printf "__ENV_START__PATH=/partial\\0"; exit 3'],
  ['killed', 'printf "__ENV_START__PATH=/partial\\0"; kill -9 $$'],
  ['silent (rc calls exit 0)', 'exit 0']
]) test(`a ${name} shell leaves the last good environment in use and on disk`, async (t) => {
  const { paths, restart, file, saved } = await withShell(t, GOOD)
  await saved('good')
  const kept = readFileSync(file), good = paths.loginEnv()
  const next = await restart(script)
  await next.lastGoodLoginEnv()
  assert.deepEqual(next.loginEnv(), good)
  await next.loadLoginEnv()
  assert.deepEqual(next.loginEnv(), good)
  assert.match(next.resolveLoginPath(), /^\/good\/bin:/)
  assert.deepEqual(readFileSync(file), kept)
})

test('a shell that fails before the saved environment is read still ends up with it', async (t) => {
  const vault = memoryVault(), slow = { ...vault, decrypt: async (d) => { await new Promise((r) => setTimeout(r, 300)); return vault.decrypt(d) } }
  const { restart, saved } = await withShell(t, GOOD, { vault: slow })
  await saved('good')
  const next = await restart('exit 3')
  await next.lastGoodLoginEnv()
  assert.equal(next.loginEnv().FROM_RC, 'good')
  assert.match(next.resolveLoginPath(), /^\/good\/bin:/)
})

test('access the owner grants late is still used when the shell failed', async (t) => {
  const vault = memoryVault(), slow = { ...vault }
  const { restart, saved } = await withShell(t, GOOD, { vault: slow })
  await saved('good')
  slow.decrypt = async (d) => { await new Promise((r) => setTimeout(r, 2500)); return vault.decrypt(d) }
  const next = await restart('exit 3')
  await next.lastGoodLoginEnv()
  assert.deepEqual(next.loginEnv(), {}, 'the run did not wait for the owner')
  await until(() => next.loginEnv().FROM_RC === 'good', 'the saved environment was dropped')
  assert.match(next.resolveLoginPath(), /^\/good\/bin:/)
})

test('a damaged, incomplete or other shell\'s saved environment is ignored', async (t) => {
  const { restart, file, saved, stored, vault } = await withShell(t, GOOD)
  await saved('good')
  const last = await stored(), sealed = readFileSync(file)
  for (const bad of [Buffer.alloc(0), sealed.subarray(0, 40), await vault.encrypt('null'), await vault.encrypt(JSON.stringify({ ...last, env: { FROM_RC: 'stale' } })),
    await vault.encrypt(JSON.stringify({ ...last, shell: '/bin/other', env: { ...last.env, FROM_RC: 'stale' } }))]) {
    writeFileSync(file, bad)
    const next = await restart(`sleep 0.1; ${GOOD}`)
    await next.lastGoodLoginEnv()
    assert.equal(next.loginEnv().FROM_RC, 'good')
    await saved('good')
  }
})

test('variables the shell only passed through come from the current session, not the saved one', async (t) => {
  Object.assign(process.env, { JARVIS_TEST_SOCK: '/old.sock', JARVIS_TEST_GONE: 'kept' })
  t.after(() => { delete process.env.JARVIS_TEST_SOCK; delete process.env.JARVIS_TEST_GONE })
  const { restart, saved } = await withShell(t, GOOD)
  await saved('good')
  process.env.JARVIS_TEST_SOCK = '/new.sock'
  delete process.env.JARVIS_TEST_GONE
  const next = await restart(`sleep 0.3; ${GOOD}`)
  await next.lastGoodLoginEnv()
  assert.equal(next.loginEnv().JARVIS_TEST_SOCK, '/new.sock')
  assert.equal(next.loginEnv().JARVIS_TEST_GONE, 'kept', 'one this session lacks is still there')
})

test('the Keychain vault refuses to work without real encryption', async (t) => {
  let available = true, backend = 'gnome_libsecret'
  const { loginEnvVault } = await loadModule('src/main/login-env-vault.ts', { electron: { safeStorage: {
    isAsyncEncryptionAvailable: async () => available, getSelectedStorageBackend: () => backend,
    encryptStringAsync: async (s) => Buffer.from(s).reverse(), decryptStringAsync: async (b) => ({ result: Buffer.from(b).reverse().toString(), shouldReEncrypt: false })
  } } })
  assert.equal(await loginEnvVault.decrypt(await loginEnvVault.encrypt('abc')), 'abc')
  available = false
  await assert.rejects(loginEnvVault.encrypt('abc'))
  await assert.rejects(loginEnvVault.decrypt(Buffer.from('cba')))
  available = true
  backend = 'basic_text'
  if (process.platform === 'linux') await assert.rejects(loginEnvVault.encrypt('abc'), /password manager/)
})

/** The real auth check over a real shell; `claude` is signed in only where its directory's stub says so. */
async function withAuth(t, script) {
  const entries = realpathSync(mkdtempSync(join(tmpdir(), 'jarvis-login-env-entry-')))
  t.after(() => rmSync(entries, { recursive: true, force: true }))
  const entry = join(entries, 'entry.ts')
  writeFileSync(entry, ['auth', 'paths'].map((m) => `export * from ${JSON.stringify(resolve(`src/main/${m}.ts`))}\n`).join(''))
  const shell = await withShell(t, script, { entry, mocks: { './config': { cfg: () => ({ providers: { claude: {}, codex: { executable: 'jarvis-no-codex' } } }) } } })
  return {
    ...shell,
    cli: (dir, loggedIn) => {
      mkdirSync(join(shell.dir, dir), { recursive: true })
      writeFileSync(join(shell.dir, dir, 'claude'), `#!/bin/sh\necho "$FROM_RC" >> "${shell.dir}/checks"\nsleep \${CHECK_S:-0}\necho '{"loggedIn":${loggedIn},"authMethod":"claude.ai"}'\n`, { mode: 0o755 })
    },
    checks: () => readFileSync(join(shell.dir, 'checks'), 'utf8').trim().split('\n')
  }
}
const rc = (dir, name, rest = '') => `export FROM_RC=${name} PATH="$(dirname "$0")/${dir}:/usr/bin:/bin" ${rest}; ${PRINT}`

test('a run starts on the last good environment while the shell hangs', async (t) => {
  const { restart, cli, checks, saved } = await withAuth(t, rc('a', 'good'))
  cli('a', true)
  await saved('good')
  const next = await restart('trap "" TERM; sleep 60')
  const started = Date.now()
  await next.assertSubscription('claude')
  assert.ok(Date.now() - started < 4000, 'does not wait for the 8 s timeout')
  assert.deepEqual(checks(), ['good'])
})

test('an older saved PATH never refuses a run: the CLI is looked up again on the shell\'s own PATH', async (t) => {
  const { restart, cli, checks, saved } = await withAuth(t, rc('a', 'old'))
  await saved('old')
  cli('b', true)
  const next = await restart(`sleep 0.3; ${rc('b', 'new')}`)
  await next.assertSubscription('claude')
  assert.deepEqual(checks(), ['new'])
})

test('a sign-in read with the last good environment is not trusted after the shell reports another', async (t) => {
  const { restart, cli, checks, saved } = await withAuth(t, rc('a', 'old', 'CHECK_S=0.8'))
  cli('a', true)
  cli('b', false)
  await saved('old')
  const next = await restart(`sleep 0.2; ${rc('b', 'new')}`)
  await assert.rejects(next.assertSubscription('claude'), next.BillingGuardError, 'the environment changed during the check')
  assert.deepEqual(checks(), ['old', 'new'])
})

test('the status shown to the owner waits for the shell, so an older PATH cannot report a missing CLI', async (t) => {
  const { restart, cli, saved } = await withAuth(t, rc('a', 'old'))
  await saved('old')
  cli('b', true)
  const next = await restart(`sleep 0.3; ${rc('b', 'new')}`)
  assert.equal((await next.authStatus()).claude.ok, true)
})

test('a run already given its environment starts the CLI from that PATH, even if the shell has since reported another', async (t) => {
  const { dir, cli } = await withAuth(t, rc('b', 'new'))
  cli('a', true)
  cli('b', true)
  let started
  const config = { cfg: () => ({ timezone: 'UTC', providers: { claude: {} } }) }
  const { claudeProvider } = await loadModule('src/main/providers/claude.ts', {
    '@anthropic-ai/claude-agent-sdk': { createSdkMcpServer: () => ({}), tool: () => ({}), query: ({ options }) => { started = options; throw new Error('started') } },
    './config': config, '../config': config,
    '../harness-tools': { HARNESS_TOOL_DEFS: ['a', 'b', 'c'].map((name) => ({ name, description: '' })), runHarnessTool: async () => '' }
  })
  const run = claudeProvider.run({
    runId: 'r', prompt: 'hi', cwd: dir, env: { PATH: join(dir, 'a') }, mcpServers: {}, context: '', signal: new AbortController().signal,
    gate: async () => ({ allow: true }), steering: { register() {}, async close() {} }, keepWarm: false
  })
  await assert.rejects(run.next(), /started/)
  assert.equal(started.pathToClaudeCodeExecutable, join(dir, 'a/claude'))
  assert.equal(started.env.PATH, join(dir, 'a'))
})

test('which caches positive hits for 60s and negative hits for a short 2s TTL', async (t) => {
  const { paths, dir } = await withShell(t, 'export PATH="$(dirname "$0")/a:$PATH"; ' + PRINT)
  mkdirSync(join(dir, 'a'))
  await paths.loadLoginEnv()
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  assert.equal(paths.which('late-tool'), null)
  writeFileSync(join(dir, 'a/late-tool'), '', { mode: 0o755 })
  assert.equal(paths.which('late-tool'), null, 'still within 2s negative TTL')
  t.mock.timers.tick(2_001)
  assert.equal(paths.which('late-tool'), join(dir, 'a/late-tool'), 'found after short negative TTL expires')
  rmSync(join(dir, 'a/late-tool'))
  assert.equal(paths.which('late-tool'), join(dir, 'a/late-tool'), 'served from positive cache within 60s TTL')
  t.mock.timers.tick(60_001)
  assert.equal(paths.which('late-tool'), null, 'positive cache expires after 60s TTL')
})
