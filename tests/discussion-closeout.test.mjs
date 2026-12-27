import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule, deferred } from './load-module.mjs'

test('discussion cleanup waits 15 minutes, resets on activity and stays scoped to its conversation', async () => {
  const { discussionCloseout } = await loadModule('src/main/discussion-closeout.ts')
  const timers = new Set()
  const queue = discussionCloseout((run, ms) => {
    assert.equal(ms, 900_000)
    const timer = { unref() {}, run }
    timers.add(timer)
    return timer
  }, timer => timers.delete(timer))
  const calls = []
  const listing = deferred()
  queue.add('chat', async stillIdle => {
    await listing.promise
    if (stillIdle()) calls.push('chat')
  })
  queue.idle('chat')
  const original = [...timers][0]
  const closing = original.run()
  queue.pause('chat')
  listing.resolve()
  await closing
  assert.deepEqual(calls, [])
  assert.equal(timers.size, 0)
  queue.idle('other-chat')
  assert.equal(timers.size, 0)
  queue.idle('chat')
  const resumed = [...timers][0]
  assert.notEqual(resumed, original)
  await resumed.run()
  assert.deepEqual(calls, ['chat'])
})
