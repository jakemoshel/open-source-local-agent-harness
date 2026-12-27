import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'

test('only one Jarvis process starts services for a home, even if Electron admits both', { timeout: 15_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-startup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'shared')
  const { outputFiles } = await build({
    entryPoints: ['src/main/boot.ts'], bundle: true, write: false, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'startup-fixture', setup(build) {
      build.onResolve({ filter: /^(electron|\.\/index\.js)$/ }, ({ path }) => ({ path, namespace: 'fixture' }))
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: path === 'electron'
        ? `export const app = { requestSingleInstanceLock: () => !process.env.ELECTRON_DENIED, exit: code => process.exit(code),
            getPath: () => process.env.JARVIS_HOME, whenReady: async () => {} };
          export const dialog = { showErrorBox: (_, message) => console.error(message) };`
        : `console.log('services started'); if (process.env.HOLD) setInterval(() => {}, 1000);` }))
    } }]
  })
  const args = ['--input-type=module', '--eval', outputFiles[0].text]
  const options = (dir, hold = '', denied = '') => ({
    env: { ...process.env, JARVIS_HOME: dir, HOLD: hold, ELECTRON_DENIED: denied }, encoding: 'utf8', timeout: 5000
  })
  const first = spawn(process.execPath, args, options(home, '1'))
  const stopped = once(first, 'close')
  t.after(async () => { first.kill('SIGKILL'); await stopped })
  const ready = once(first.stdout, 'data').then(([data]) => data.toString())
  assert.equal(await Promise.race([ready, stopped.then(() => '')]), 'services started\n')
  assert.equal(execFileSync(process.execPath, args, options(home)), '', 'the duplicate must exit before loading service code')
  assert.equal(execFileSync(process.execPath, args, options(join(root, 'other'))), 'services started\n')
  assert.equal(execFileSync(process.execPath, args, options(join(root, 'denied'), '', '1')), '', 'preserve the normal Electron singleton')
  first.kill('SIGKILL')
  await stopped
  assert.equal(execFileSync(process.execPath, args, options(home)), 'services started\n', 'a crash must not leave a stale lock')
})
