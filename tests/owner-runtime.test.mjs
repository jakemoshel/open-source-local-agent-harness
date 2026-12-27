import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadModule } from './load-module.mjs'
const source = p => readFileSync(p, 'utf8')

test('owner runtime removes configurable approval rules and GUI controls', () => {
  assert.doesNotMatch(source('src/main/runs.ts'), /SELF_GUARD_OPS|requestApproval\(|evaluate\(tool/)
  assert.doesNotMatch(source('src/main/config.ts'), /safeguardsSchema|DEFAULT_SAFEGUARDS/)
  assert.doesNotMatch(source('src/main/ops/settings-ops.ts'), /safeguards_(get|set|update|revert):/)
  assert.doesNotMatch(source('src/renderer/src/components/Shell.tsx'), /ApprovalsBar|\/safeguards/)
  assert.doesNotMatch(source('src/renderer/src/App.tsx'), /pages\/Safeguards|path="safeguards"/)
})

test('core operating prompt is compact, decision-based and not coding-specific', async () => {
  const { systemPrompt } = await loadModule('src/main/providers/types.ts', {})
  const prompt = systemPrompt('', '/tmp', 'UTC')
  assert.ok(prompt.length < 1050, `operating wrapper has ${prompt.length} chars`)
  assert.match(prompt, /Think from first principles on every task/)
  assert.match(prompt, /Challenge assumptions that could change the outcome, test them against evidence/)
  assert.match(prompt, /clearly scoped, low-risk action, accept the owner’s “ok” in context/)
  assert.match(prompt, /bare “ok” to a draft with no pending action is not approval/)
  assert.match(prompt, /irreversible or high-impact steps, confirm the specific action and consequences/)
  assert.doesNotMatch(prompt, /file tools|cat\/sed|independent tool calls|outward-facing/)
})
