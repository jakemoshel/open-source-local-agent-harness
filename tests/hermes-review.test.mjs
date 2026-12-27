import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { bothPaths, loadModule, OPS, opsMocks } from './load-module.mjs'

const policy = await loadModule('src/main/learning-policy.ts')
const calls = (...types) => types.map(type => ({ type, data: {} }))

test('Hermes counts tool rounds, not parallel calls, resets at the last successful skill write', () => {
  assert.equal(policy.skillReviewIterations(calls('tool_call', 'tool_call', 'tool_result', 'tool_result', 'tool_call')), 2)
  const events = [
    { type: 'tool_call', data: { id: 's', name: 'harness_call', input: { op: 'skills_patch' } } },
    { type: 'tool_result', data: { id: 's', isError: false } },
    ...calls('tool_call', 'tool_result', 'tool_call')
  ]
  assert.deepEqual(policy.skillReviewProgress(events), { iterations: 2, reset: true })
  events[1].data.isError = true
  assert.deepEqual(policy.skillReviewProgress(events), { iterations: 3, reset: false })
})

test('native Hermes prompt keeps update-first priority and maps tools without overriding pins', async () => {
  const { HERMES_SKILL_REVIEW: prompt } = await loadModule('src/main/hermes-review.ts')
  assert.match(prompt, /UPDATE A CURRENTLY-LOADED SKILL/)
  assert.match(prompt, /Be ACTIVE/)
  assert.match(prompt, /Read-before-write/)
  assert.match(prompt, /pinned skills remain protected/)
  assert.doesNotMatch(prompt, /skill_view|skill_manage/)
  assert.match(prompt, /Never delete a skill/)
})

test('skill-only review cannot mutate memory; scheduled curation retains its memory operation', () => {
  assert.equal(policy.reviewToolAllowed('harness_call', { op: 'memory_edit' }), false)
  assert.equal(policy.curationToolAllowed('harness_call', { op: 'memory_edit' }), true)
  assert.equal(policy.reviewToolAllowed('harness_call', { op: 'harness_report_defect' }), true)
})

test('review skill reads credit only returned pages and never suppress a fresh reload', async () => {
  const reads = []
  let content = 'a'.repeat(4000) + 'b'.repeat(2000)
  const mocks = opsMocks()
  const { knowledgeOps: ops } = await loadModule('src/main/ops/knowledge-ops.ts', bothPaths({
    ...mocks,
    './granola-sync': { syncGranola: async () => {} },
    './skill-notifications': { notifySkillCreated() {} },
    './db': { ...mocks['./db'], getRun: () => ({ provider: 'claude', sessionId: 'review-session' }) },
    './runs': { ...mocks['./runs'], runKind: () => 'reflection', reviewSkillAccess: (...args) => reads.push(args) },
    './skill-usage': { ...mocks['./skill-usage'], skillPageSeen: () => { throw Error('background reads must not be suppressed') } },
    './skills': { ...mocks['./skills'], readSkillPage: (_name, offset, maxChars, file) => ({
      skill: { name: 'deploy', description: 'Deploy safely', pinned: false },
      file: file ?? 'SKILL.md', content: content.slice(offset, offset + maxChars)
    }) }
  }))
  const ctx = { actor: 'agent', runId: 'review' }
  const defaultPage = ops.skills_get.input.parse({ name: 'deploy' })
  assert.equal(defaultPage.maxChars, 6000)
  assert.equal(ops.skills_get.handler({ ...defaultPage, name: 'deploy' }, ctx).content.length, 6000)
  const page = { name: 'deploy', offset: 0, maxChars: 4000, reload: false }
  assert.equal(ops.skills_get.handler(page, ctx).content.length, 4000)
  assert.deepEqual(reads.at(-1), ['review', 'deploy/SKILL.md', content, false, 0, 4000])
  content = 'a'.repeat(4000) + 'c'.repeat(2000)
  assert.equal(ops.skills_get.handler(page, ctx).content.length, 4000)
  assert.equal(reads.at(-1)[2], content, 'an unchanged first page still registers the current version')
  ops.skills_read_reference.handler({ ...page, file: 'references/recipe.md', offset: 4000 }, ctx)
  assert.deepEqual(reads.at(-1), ['review', 'deploy/references/recipe.md', content, false, 4000, 2000])
})

test('skills_patch explains how far a projected core exceeds its allowed size', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-skill-patch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'deploy')
  mkdirSync(dir)
  const path = join(dir, 'SKILL.md')
  const header = '---\nname: deploy\ndescription: Deploy safely\n---\n'
  const old = 'a'.repeat(375)
  const prefix = header.padEnd(5954 - old.length, 'x')
  const original = prefix + old
  writeFileSync(path, original)

  const mocks = opsMocks()
  delete mocks['./skills']
  delete mocks['./errors']
  const { invoke } = await loadModule(OPS, bothPaths({
    ...mocks,
    './config': { ...mocks['./config'], cfg: () => ({ skillsDir: root }) },
    './paths': { ...mocks['./paths'], expandHome: x => x },
    './db': { ...mocks['./db'], audit() {} },
    './provenance': { riskyAfterUntrusted: () => [] },
    './granola-sync': { syncGranola() {} },
    './skill-notifications': { notifySkillCreated() {} },
    ...Object.fromEntries(['run', 'schedule', 'settings', 'system', 'improvement', 'desktop'].map(group => [`./${group}-ops`, { [`${group}Ops`]: {} }]))
  }))
  const ctx = { actor: 'agent' }
  const patch = (old_text, new_text) => invoke('skills_patch', { name: 'deploy', old_text, new_text }, ctx)
  await assert.rejects(patch(old, 'b'.repeat(527)), /6,106 characters.*6,000.*106 over.*skills_write_reference/)
  assert.equal(readFileSync(path, 'utf8'), original)
  await patch(old, 'b'.repeat(421))
  assert.equal(readFileSync(path, 'utf8'), prefix + 'b'.repeat(421))

  // Existing oversized cores may shrink or stay the same size, but cannot grow.
  const legacy = prefix + 'c'.repeat(600)
  writeFileSync(path, legacy)
  await assert.rejects(patch('c'.repeat(600), 'd'.repeat(601)), /6,180 characters.*6,179.*1 over/)
  assert.equal(readFileSync(path, 'utf8'), legacy)
  await patch('c'.repeat(600), 'd'.repeat(599))
  assert.equal(readFileSync(path, 'utf8'), prefix + 'd'.repeat(599))
})

test('invoke enforces kind policy even without a provider hook; repairs can use normal harness operations', async () => {
  let kind = 'reflection', calls = 0
  const operation = value => ({ agent: true, input: z.object({}), handler: () => { calls++; return value } })
  const { invoke } = await loadModule('src/main/ops/index.ts', {
    '../faults': { recordFault() {} }, '../runs': { runKind: () => kind },
    './run-ops': { runOps: {} }, './schedule-ops': { scheduleOps: {} }, './settings-ops': { settingsOps: {} },
    './knowledge-ops': { knowledgeOps: { memory_edit: operation('edited'), context_upsert: operation('written'), context_read: operation('retrieved') } },
    './system-ops': { systemOps: { terminal_list: operation([]) } },
    './improvement-ops': { improvementOps: {} }, './desktop-ops': { desktopOps: {} }
  })
  const ctx = { actor: 'agent', runId: 'active' }
  await assert.rejects(invoke('memory_edit', {}, ctx), /outside the background/)
  await assert.rejects(invoke('terminal_list', {}, ctx), /outside the background/)
  assert.equal(calls, 0)
  kind = 'curation'
  assert.equal(await invoke('memory_edit', {}, ctx), 'edited')
  kind = 'repair'
  assert.deepEqual(await invoke('terminal_list', {}, ctx), [])
  await assert.rejects(invoke('context_upsert', {}, ctx), /background reconciler/, 'repair does not gain durable memory write privileges')
  assert.equal(calls, 2)
  kind = 'intake'
  assert.equal(await invoke('context_read', {}, ctx), 'retrieved')
  await assert.rejects(invoke('context_upsert', {}, ctx), /outside the background/)
  await assert.rejects(invoke('memory_edit', {}, ctx), /outside the background/)
  await assert.rejects(invoke('terminal_list', {}, ctx), /outside the background/)
  assert.equal(calls, 3, 'preparation cannot bypass its read-only role through direct operation invocation')
  kind = 'task'
  assert.equal(await invoke('context_read', {}, ctx), 'retrieved', 'the task agent retains direct memory access')
})
