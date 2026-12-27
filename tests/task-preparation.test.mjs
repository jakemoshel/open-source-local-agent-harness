import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

test('preparation queue time is bounded even if another worker holds the child slot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const cancelled = []
  const { prepareTask } = await loadModule('src/main/task-preparation.ts', {
    './memory': { buildContext: () => '' },
    './runs': { startRun: () => ({ id: 'queued-intake' }), waitForRun: () => new Promise(() => {}), cancelRun: id => cancelled.push(id) }
  })
  const pending = prepareTask({ id: 'parent', prompt: 'Research the request', title: 'Research', provider: 'codex', model: 'sol', cwd: '/tmp', conversationKey: 'chat' }, new AbortController().signal)
  t.mock.timers.tick(120001)
  assert.equal(await pending, '')
  assert.deepEqual(cancelled, ['queued-intake'])
})

test('revision intake keeps the full user request and asks for earlier edit constraints', async () => {
  let childPrompt
  const { prepareTask } = await loadModule('src/main/task-preparation.ts', {
    './memory': { buildContext: () => 'Partial recap' },
    './runs': {
      startRun: ({ prompt }) => { childPrompt = prompt; return { id: 'intake' } },
      cancelRun: () => {},

      waitForRun: async () => ({ status: 'succeeded', result: 'Revision brief' })
    }
  })
  const prompt = 'Keep the intro at the top. Cut the Rho references. The DM is already sent.'
  assert.equal(await prepareTask({ id: 'parent', prompt }, new AbortController().signal), 'Revision brief')
  assert.ok(childPrompt.includes(prompt))
  assert.match(childPrompt, /details to keep, things to cut, and what the user already did/)
  assert.match(childPrompt, /if a source is clipped, recover it or mark it partial/)
})

test('stalled or dropped intake times out at the default 20s bound instead of stalling for 2 minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const cancelled = []
  const { prepareTask, DEFAULT_PREPARATION_TIMEOUT_MS } = await loadModule('src/main/task-preparation.ts', {
    './memory': { buildContext: () => '' },
    './runs': { startRun: () => ({ id: 'stalled-intake' }), waitForRun: () => new Promise(() => {}), cancelRun: id => cancelled.push(id) }
  })
  assert.equal(DEFAULT_PREPARATION_TIMEOUT_MS, 20_000)
  const pending = prepareTask({ id: 'parent', prompt: 'Check status', title: 'Check', provider: 'claude', model: null, cwd: '/tmp', conversationKey: 'chat' }, new AbortController().signal)
  t.mock.timers.tick(20_001)
  assert.equal(await pending, '')
  assert.deepEqual(cancelled, ['stalled-intake'])
})
