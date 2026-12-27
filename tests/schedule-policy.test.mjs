import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

const { isMemorySchedule } = await loadModule('src/main/schedule-policy.ts')

test('built-in memory identity survives edited prompts and silent delivery policy', () => {
  for (const id of ['memory-ingest', 'memory-review']) {
    assert.equal(isMemorySchedule({ id, source: 'default', prompt: 'edited\n\nrun silently' }), true)
  }
})

test('custom, imported, unrelated and direct jobs never acquire reconciler privileges', () => {
  for (const patch of [{ source: 'hermes' }, { source: undefined }, { source: 'custom' }, { id: 'context-cleanup' }, { op: 'memory_backup' }]) {
    assert.equal(isMemorySchedule({ id: 'memory-ingest', source: 'default', ...patch }), false)
  }
})
