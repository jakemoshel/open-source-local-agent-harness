import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

const { KIND_POLICY } = await loadModule('src/main/run-kinds.ts')

test('memory maintenance is told how to call memory operations through the harness MCP interface', () => {
  const context = KIND_POLICY.memory.context
  assert.match(context, /harness_ops/)
  assert.match(context, /harness_call/)
  assert.match(context, /\{ op, args \}/)
  assert.match(context, /not standalone tools/i)
})


test('preparation and memory maintenance can trace evidence while preparation remains read-only', () => {
  for (const kind of ['intake', 'memory']) {
    assert.equal(KIND_POLICY[kind].toolAllowed('harness_ops', { op: 'context_trace' }), true)
    assert.equal(KIND_POLICY[kind].toolAllowed('harness_call', { op: 'context_trace' }), true)
  }
  assert.equal(KIND_POLICY.intake.toolAllowed('harness_call', { op: 'context_upsert' }), false)
})
