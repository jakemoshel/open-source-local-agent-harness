import test from 'node:test'
import assert from 'node:assert/strict'
import { bothPaths, loadModule, OPS, opsMocks } from './load-module.mjs'

async function fixture({ binary = '/bin/codex', accountType = 'chatgpt', limits = {}, failure } = {}) {
  const calls = []
  let closed = 0
  class Rpc {
    async request(method) {
      calls.push(method)
      if (method === 'account/read') return { account: { type: accountType } }
      if (method === 'account/rateLimits/read') {
        if (failure) throw new Error(failure)
        return limits
      }
      return {}
    }
    notify() {}
    close() { closed++ }
  }
  const reader = await loadModule('src/main/codex-resets.ts', {
    './auth': { codexBinary: () => binary },
    './env': { agentEnv: () => ({}) },
    './config': { cfg: () => ({ timezone: 'UTC' }) },
    './providers/codex-rpc': { CodexRpc: Rpc }
  })
  const mocks = opsMocks()
  const api = await loadModule(OPS, bothPaths({
    ...mocks,
    electron: { shell: {} },
    './codex-resets': reader,
    './run-ops': { runOps: {} },
    './schedule-ops': { scheduleOps: {} },
    './settings-ops': { settingsOps: {} },
    './knowledge-ops': { knowledgeOps: {} },
    './improvement-ops': { improvementOps: {} },
    './desktop-ops': { desktopOps: {} },
    './runs': { ...mocks['./runs'], runKind: () => 'task' },
    './faults': { ...mocks['./faults'], recordFault() {} },
    './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
  }))
  const catalog = await loadModule('src/main/harness-tools.ts', {
    './ops': api,
    './paths': { paths: { home: '/profile' }, HOME: '/profile' },
    './memory': { writeAtomic() {} },
    './runs': { runKind: () => 'task' }
  })
  return { api, catalog, calls, closed: () => closed, read: () => api.invoke('codex_usage', {}, { actor: 'agent' }) }
}

test('agents can discover and read live Codex quota/reset data without consuming credits', async () => {
  const limits = {
    rateLimits: { primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: 1900000000 } },
    rateLimitsByLimitId: { codex: { secondary: { usedPercent: 31, windowDurationMins: 10080, resetsAt: 1900001000 } } },
    rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'credit', status: 'available', resetType: 'codexRateLimits', expiresAt: 1900002000 }] }
  }
  const f = await fixture({ limits })
  assert.ok(f.api.opInfos().some(o => o.name === 'codex_usage' && o.agent), 'Codex usage must be exposed to agents')
  assert.match(f.catalog.describeOps(undefined, 'codex'), /codex_usage/)
  const search = JSON.parse(f.catalog.describeOps(undefined, undefined, 'Codex quota reset remaining usage'))
  assert.equal(search.matches[0].id, 'codex_usage')
  assert.deepEqual(await f.read(), { available: true, ...limits })
  assert.deepEqual(f.calls, ['initialize', 'account/read', 'account/rateLimits/read'])
  assert.equal(f.closed(), 1)
})

test('Codex usage distinguishes missing data from zero and reports unsupported readers', async () => {
  const empty = await fixture()
  assert.deepEqual(await empty.read(), { available: true, rateLimits: null, rateLimitsByLimitId: null, rateLimitResetCredits: null })
  const zero = await fixture({ limits: { rateLimitResetCredits: { availableCount: 0, credits: [] } } })
  assert.deepEqual((await zero.read()).rateLimitResetCredits, { availableCount: 0, credits: [] })
  for (const [options, reason, closed] of [
    [{ binary: null }, /not installed/, 0],
    [{ accountType: 'apiKey' }, /ChatGPT subscription/, 1],
    [{ failure: 'Method not found' }, /Method not found/, 1]
  ]) {
    const f = await fixture(options)
    const result = await f.read()
    assert.equal(result.available, false)
    assert.match(result.reason, reason)
    assert.equal(f.closed(), closed)
    assert.ok(!f.calls.includes('account/rateLimitResetCredit/consume'))
  }
})
