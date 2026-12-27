import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync, statfsSync } from 'node:fs'
import test from 'node:test'
import { loadModule } from './load-module.mjs'

async function check(status, { cli = true, error = false, bundledTailscale = false } = {}) {
  // Isolate the other Doctor checks; this test must never run system commands.
  const mocks = Object.fromEntries([...readFileSync('src/main/doctor.ts', 'utf8').matchAll(/import \{ ([^}]+) \} from '(\.\/[^']+)'/g)].map(([, names, path]) => [
    path, Object.fromEntries(names.split(',').map(name => [name.trim().replace(/^type /, ''), () => { throw new Error(`Unexpected ${path} call`) }]))
  ]))
  const calls = []
  const doctor = await loadModule('src/main/doctor.ts', {
    ...mocks,
    'node:fs': { existsSync: (path) => path === '/Applications/Tailscale.app/Contents/MacOS/Tailscale' ? bundledTailscale : existsSync(path), statSync, statfsSync },
    electron: { app: { isPackaged: false } },
    './paths': { ...mocks['./paths'], loadLoginEnv: async () => {}, which: () => cli ? '/usr/local/bin/tailscale' : null },
    'node:util': { promisify: () => async (bin, args, options) => {
      calls.push({ bin, args, options })
      if (error) throw new Error('Tailscale unavailable')
      return { stdout: typeof status === 'string' ? status : JSON.stringify(status) }
    } }
  })
  const result = (await doctor.runDoctor()).checks.find(c => c.id === 'phone-tailscale')
  assert.ok(calls.every(c => c.options.timeout === 10_000))
  const expectedBin = cli ? '/usr/local/bin/tailscale' : bundledTailscale ? '/Applications/Tailscale.app/Contents/MacOS/Tailscale' : null
  const serveCalls = calls.filter(c => c.bin === expectedBin)
  assert.deepEqual(serveCalls.map(c => c.args), expectedBin ? [['serve', 'status', '--json']] : [])
  return result
}

const host = 'mini.tailnet.ts.net:443'
const route = (proxy = 'http://127.0.0.1:8765') => ({
  TCP: { '443': { HTTPS: true } }, Web: { [host]: { Handlers: { '/': { Proxy: proxy } } } }
})

test('Doctor recognizes the persistent private phone route among unrelated routes', async () => {
  const status = route()
  status.Web['mini.tailnet.ts.net:18080'] = { Handlers: { '/': { Proxy: 'http://127.0.0.1:7999' } } }
  const result = await check(status)
  assert.equal(result.status, 'ok')
  assert.match(result.detail, /mini\.tailnet\.ts\.net:443/)
})

test('Doctor reports missing, wrong-port, HTTP-only and foreground phone routes', async () => {
  for (const status of [{}, route('http://127.0.0.1:7999'), { ...route(), TCP: { '443': { HTTP: true } } },
    { ...route(), Web: { 'mini.tailnet.ts.net:18080': route().Web[host] } },
    { Foreground: { 'session': route() } }]) {
    const result = await check(status)
    assert.equal(result.status, 'warn')
    assert.equal(result.title, 'Private phone HTTPS route missing')
    assert.match(result.fix, /serve --bg/)
  }
})

test('Doctor flags public phone exposure without confusing unrelated Funnel routes', async () => {
  assert.equal((await check({ ...route(), AllowFunnel: { [host]: true } })).status, 'fail')
  assert.equal((await check({ ...route(), AllowFunnel: { 'mini.tailnet.ts.net:8443': true } })).status, 'ok')
})

test('Doctor handles absent CLI, failed status and malformed output without crashing', async () => {
  for (const [status, options] of [[{}, { cli: false }], [{}, { error: true }], ['invalid', {}], [null, {}]]) {
    const result = await check(status, options)
    assert.equal(result.status, 'warn')
    assert.doesNotMatch(result.title, /crashed/)
  }
})

test('Doctor uses the Tailscale CLI bundled in the installed app when it is absent from PATH', async () => {
  const result = await check(route(), { cli: false, bundledTailscale: true })
  assert.equal(result.status, 'ok')
  assert.match(result.detail, /mini\.tailnet\.ts\.net:443/)
})
