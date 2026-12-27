import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import { loadModule, OPS, bothPaths, opsMocks } from './load-module.mjs'

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-memory-edit-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const memories = join(home, 'memories')
  mkdirSync(memories)
  const config = { memory: { memoriesDir: memories, limits: { 'MEMORY.md': 2200 } } }
  const faults = [], audits = []
  // Exercise real memory handlers and invoke's fault boundary, isolating unrelated operations.
  const mocks = (({ './memory': _m, './errors': _e, ...rest }) => rest)(opsMocks())
  const api = await loadModule(OPS, bothPaths({
    ...mocks,
    electron: { shell: {} },
    './config': { ...mocks['./config'], cfg: () => config, scheduleSchema: z.object({
      cron: z.string().default(''), prompt: z.string().default(''), enabled: z.boolean().default(true), deliver: z.unknown()
    }) },
    './skills': { ...mocks['./skills'], skillsIndex() {} },
    './context': { ...mocks['./context'], compactionRecap() {}, memoryMap() {} },
    './paths': { paths: { home }, expandHome: x => x },
    './db': { ...mocks['./db'], audit: (...args) => audits.push(args) },
    './faults': { ...mocks['./faults'], recordFault: fault => faults.push(fault) },
    './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
  }))
  return {
    memories, config, faults, audits,
    call: (op, args, actor = 'agent') => api.invoke(op, args, { actor, admin: true }),
    path: join(memories, 'MEMORY.md')
  }
}

test('oversized memory additions remain unchanged and do not become repair candidates', async t => {
  const f = await fixture(t)
  const original = 'a'.repeat(2100)
  writeFileSync(f.path, original)
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(f.call('memory_edit', { action: 'add', text: 'b'.repeat(203) }), /would be 2306 chars; limit is 2200/)
    assert.equal(readFileSync(f.path, 'utf8'), original)
  }
  assert.deepEqual(f.audits, [], 'rejected edits are not audited as changes')
  assert.deepEqual(f.faults, [], 'a routine size refusal must never queue harness repair')
})

test('size feedback supports consolidation and retry without raising limits or losing lessons', async t => {
  const f = await fixture(t)
  const lesson = 'Verified lesson: use the configured path.'
  const verbose = `${lesson}\n${'Redundant explanation. '.repeat(90)}`
  const other = 'Keep the existing backup lesson.'
  const original = `${verbose}\n§\n${other}`
  const added = `New verified lesson: ${'detail '.repeat(30)}`
  writeFileSync(f.path, original)
  await assert.rejects(f.call('memory_edit', { action: 'add', text: added }), {
    name: 'UsageError', message: /File unchanged.*memory_read.*memory_edit.*replace.*retry/i
  })
  assert.equal(readFileSync(f.path, 'utf8'), original)
  assert.equal((await f.call('memory_read', { file: 'MEMORY.md' })).content, original)
  await f.call('memory_edit', { action: 'replace', old_text: verbose, text: lesson })
  const result = await f.call('memory_edit', { action: 'add', text: added })
  assert.equal(readFileSync(f.path, 'utf8'), `${lesson}\n§\n${other}\n§\n${added.trim()}`)
  assert.equal(result.limit, 2200)
  assert.equal(result.chars, readFileSync(f.path, 'utf8').length)
  assert.deepEqual(f.faults, [])
})

test('memory writes accept the exact boundary and reject oversized replacements and overwrites', async t => {
  const f = await fixture(t)
  const exact = 'x'.repeat(2200)
  await f.call('memory_write', { file: 'MEMORY.md', content: exact }, 'user')
  assert.equal(readFileSync(f.path, 'utf8'), exact)
  await assert.rejects(f.call('memory_edit', { action: 'replace', old_text: exact, text: exact + 'x' }), { name: 'UsageError' })
  await assert.rejects(f.call('memory_write', { file: 'MEMORY.md', content: exact + 'x' }, 'user'), { name: 'UsageError' })
  assert.equal(readFileSync(f.path, 'utf8'), exact)
  assert.deepEqual(readdirSync(f.memories), ['MEMORY.md'], 'refusals leave no temporary files')
  assert.equal(f.audits.length, 1)
  assert.deepEqual(f.faults, [])
})

test('invalid memory edits are caller errors, while actual filesystem failures remain faults', async t => {
  const f = await fixture(t)
  await assert.rejects(f.call('memory_edit', { file: '../escape.md', action: 'add', text: 'note' }), { name: 'UsageError' })
  await assert.rejects(f.call('memory_write', { file: '../escape.md', content: 'note' }, 'user'), { name: 'UsageError' })
  await assert.rejects(f.call('memory_edit', { action: 'add', text: '   ' }), { name: 'UsageError' })
  await assert.rejects(f.call('memory_edit', { action: 'replace', old_text: 'missing', text: 'note' }), { name: 'UsageError' })
  await assert.rejects(f.call('memory_edit', { action: 'remove' }), { name: 'UsageError' })
  assert.deepEqual(f.faults, [])
  assert.deepEqual(f.audits, [])
  const blocked = join(f.memories, 'not-a-directory')
  writeFileSync(blocked, 'keep')
  f.config.memory.memoriesDir = blocked
  await assert.rejects(f.call('memory_write', { file: 'MEMORY.md', content: 'note' }, 'user'), /EEXIST|ENOTDIR/)
  assert.deepEqual(f.faults.map(fault => fault.source), ['op:memory_write'])
  assert.deepEqual(f.audits, [])
  assert.equal(readFileSync(blocked, 'utf8'), 'keep')
})
