import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

async function harness({ active = [], claude = '/native/claude', codex = '/jarvis/cli/bin/codex', pauseOk = true } = {}) {
  const calls = [], audits = [], faults = [], kv = new Map()
  const versions = { [claude]: ['2.1.0', '2.2.0'], [codex]: ['0.160.0', '0.161.0'] }
  let paused = 0
  const mod = await loadModule('src/main/cli-update.ts', {
    'node:child_process': {
      execFile: (cmd, args, opts, cb) => {
        calls.push([cmd, ...args])
        if (args[0] === '--version') { const v = versions[cmd]; return cb(null, { stdout: `${v.length > 1 && calls.some(c => c[0] === cmd && c[1] === 'update' || c.includes('@openai/codex@latest') && cmd === codex) ? v[1] : v[0]}\n`, stderr: '' }) }
        cb(null, { stdout: 'updated\n', stderr: '' })
      }
    },
    'node:fs': { realpathSync: (p) => p },
    './auth': { claudeBinary: () => claude, codexBinary: () => codex, authStatus: async () => ({}) },
    './config': { cfg: () => ({}) },
    './db': { audit: (...a) => audits.push(a), kvGet: (k) => kv.get(k) ?? null, kvSet: (k, v) => kv.set(k, v) },
    './env': { agentEnv: () => ({}) },
    './faults': { recordFault: (f) => faults.push(f) },
    './provider-login': { loginsBusyForUpdate: () => false },
    './runs': { activeRunIds: () => active, pauseRunAdmissions: () => { if (!pauseOk) return false; paused++; return true }, resumeRunAdmissions: () => { paused-- } },
    './paths': { which: () => '/usr/bin/npm', HOME: '/jarvis' },
    './late-bound': { publishCliUpdates() {} }
  })
  return { mod, calls, audits, faults, kv, paused: () => paused }
}

test('each CLI updates the way it was installed, and versions are recorded', async () => {
  const h = await harness()
  const results = await h.mod.updateClis(true)
  assert.ok(h.calls.some((c) => c[0] === '/native/claude' && c[1] === 'update'), 'a native install updates itself')
  assert.ok(h.calls.some((c) => c[0] === '/usr/bin/npm' && c.includes('--prefix') && c.includes('/jarvis/cli') && c.includes('@openai/codex@latest')), 'a Jarvis npm install updates in its own prefix')
  assert.deepEqual(results.map((r) => [r.provider, r.before, r.after]), [['claude', '2.1.0', '2.2.0'], ['codex', '0.160.0', '0.161.0']])
  assert.equal(h.audits.length, 2)
  assert.equal(h.paused(), 0, 'admissions resume after an npm update')
  assert.deepEqual(await h.mod.updateClis(), [], 'not due again within a day')
})

test('nothing is updated while a run is active', async () => {
  const h = await harness({ active: ['r1'] })
  await assert.rejects(h.mod.updateClis(true), /idle/)
  assert.equal(h.calls.length, 0)
})

test('a run that starts before an npm update leaves the pass unrecorded so it retries soon', async () => {
  const h = await harness({ pauseOk: false })
  await assert.rejects(h.mod.updateClis(true), /when Jarvis is idle/)
  assert.equal(h.kv.get('cli:update:last'), undefined, 'a busy pass must not count as today\'s update')
  assert.equal(h.paused(), 0)
})
