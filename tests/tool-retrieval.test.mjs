import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { z } from 'zod'
import { bothPaths, loadModule, OPS, opsMocks } from './load-module.mjs'

async function fixture(t, registry) {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-tool-rag-')); t.after(() => rmSync(home, { recursive: true, force: true }))
  let kind = 'task'
  const calls = []
  const bus = new EventEmitter()
  const operation = (description, input = z.object({})) => ({ description, input, agent: true })
  const catalog = await loadModule('src/main/harness-tools.ts', {
    './paths': { paths: { home } },
    './runs': { runKind: () => kind }, './bus': { bus },
    './memory': { writeAtomic: writeFileSync },
    './ops': { invoke: async (...args) => { calls.push(args); return { text: 'large result '.repeat(4000) } }, ops: registry ?? {
      schedules_upsert: operation('Create or update scheduled jobs', z.object({ runAt: z.string(), prompt: z.string() })),
      meetings_search: operation('Search meeting notes and transcripts', z.object({ query: z.string() })),
      terminal_open: operation('Open an interactive terminal shell', z.object({ command: z.string() })),
      context_read: operation('Read linked memory records', z.object({ ref: z.string() })),
      memory_edit: operation('Edit compact operational memory'),
      skills_get: operation('Read a reusable skill'),
      hidden: { ...operation('Internal'), agent: false }
    } }
  })
  return { home, catalog, bus, calls: () => calls.length, invoked: calls, kind: v => kind = v }
}

test('schedule creation queries discover the canonical write schema in the real registry', async t => {
  const config = await loadModule('src/main/config.ts', { './db': { audit() {} } })
  const mocks = opsMocks()
  const { ops } = await loadModule(OPS, bothPaths({
    ...mocks,
    electron: { shell: {} },
    './config': config,
    './runs': { ...mocks['./runs'], runKind: () => 'task' },
    './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
  }))
  const f = await fixture(t, ops)
  f.catalog.initializeToolLibrary()
  for (const query of ['schedule add update', 'scheduler create', 'create a schedule']) {
    const result = JSON.parse(await f.catalog.runHarnessTool('harness_ops', { query, limit: 2 }, 'active-run'))
    const match = result.matches.find(m => m.op === 'schedules_upsert')
    assert.ok(match, `${query} must return schedules_upsert within the requested two schemas`)
    assert.deepEqual(match.args.properties.runAt.type, ['string', 'null'])
    assert.ok(match.args.properties.prompt)
  }
  assert.equal(f.calls(), 0, 'discovery must not invoke any operation')
})

test('dedicated state writes use the existing operation dispatcher and reject other operations', async t => {
  const f = await fixture(t)
  const input = { op: 'memory_edit', args: { text: 'fixture' } }
  await f.catalog.runHarnessTool('harness_save_state', input, 'active-run')
  assert.deepEqual(f.invoked, [['memory_edit', input.args, { actor: 'agent', runId: 'active-run' }]])
  await assert.rejects(f.catalog.runHarnessTool('harness_save_state', { ...input, op: 'terminal_open' }, 'active-run'), /Choose a memory or skill write/)
  await assert.rejects(f.catalog.runHarnessTool('harness_save_state', { op: 'memory_edit' }, 'active-run'), /Pass the operation/)
  assert.equal(f.calls(), 1)
})

test('discovery rejects oversized definitions without truncating their schemas', async t => {
  const f = await fixture(t, {
    context_read: { description: 'Read a record', input: z.object({ ref: z.string().describe('x'.repeat(4000)) }), agent: true }
  })
  assert.throws(() => f.catalog.describeOps('context_read'), /Shorten the description or split the operation/)
})

test('local numeric tool retrieval returns directly usable schemas and ranks natural-language aliases', async t => {
  const f = await fixture(t)
  const search = query => JSON.parse(f.catalog.describeOps(undefined, undefined, query, 5, 'active-run')).matches
  assert.equal(search('remind me tomorrow')[0].op, 'schedules_upsert')
  assert.equal(search('meeting notes')[0].op, 'meetings_search')
  assert.equal(search('terminal_open')[0].op, 'terminal_open')
  const hit = search('remind me tomorrow')[0]
  assert.ok(hit.similarity > 0 && hit.similarity <= 1)
  assert.equal(hit.args.properties.runAt.type, 'string')
  assert.match(hit.path, /schedules\/schedules_upsert.md$/)
  assert.deepEqual(search('zzzz_nonexistent'), [])
  f.kind('repair'); assert.equal(search('shell')[0].op, 'terminal_open', 'RSI can discover all normal agent operations')
  f.kind('memory'); assert.ok(search('memory').every(r => r.op === 'context_read'))
  f.kind('reflection')
  assert.throws(() => f.catalog.describeOps('memory_edit', undefined, undefined, 3, 'active-run'), /Unknown op/)
  assert.equal(JSON.parse(f.catalog.describeOps('skills_get', undefined, undefined, 3, 'active-run')).op, 'skills_get')
  f.kind('curation'); assert.equal(search('memory_edit')[0].op, 'memory_edit')
})

test('generated tool files match the searchable registry and hide inaccessible operations', async t => {
  const f = await fixture(t)
  f.catalog.initializeToolLibrary()
  const index = readFileSync(join(f.home, 'tools/index.md'), 'utf8')
  assert.match(index, /schedules\/schedules_upsert.md/)
  assert.match(index, /terminals\/terminal_open.md/)
  assert.doesNotMatch(index, /hidden/)
  const doc = readFileSync(join(f.home, 'tools/schedules/schedules_upsert.md'), 'utf8')
  assert.match(doc, /remind|reminder/); assert.match(doc, /"runAt"/)
})

test('large tool results remain pageable without repeating side effects and cannot cross runs', async t => {
  const f = await fixture(t)
  let page = JSON.parse(await f.catalog.runHarnessTool('harness_call', { op: 'meetings_search' }, 'run-a'))
  const id = page.resultId; let text = page.content
  while (page.nextOffset !== null) { page = JSON.parse(await f.catalog.runHarnessTool('harness_call', { op: 'meetings_search', resultId: id, offset: page.nextOffset }, 'run-a')); text += page.content }
  assert.equal(JSON.parse(text).text.length, 'large result '.repeat(4000).length); assert.equal(f.calls(), 1)
  await assert.rejects(f.catalog.runHarnessTool('harness_call', { op: 'meetings_search', resultId: id }, 'run-b'), /unavailable/)
  f.bus.emit('run:finished', { id: 'run-a' })
  await assert.rejects(f.catalog.runHarnessTool('harness_call', { op: 'meetings_search', resultId: id }, 'run-a'), /unavailable/)
})

test('docs for a retired category are removed; hand-written files there are kept', async t => {
  const f = await fixture(t)
  const { mkdirSync, existsSync } = await import('node:fs')
  mkdirSync(join(f.home, 'tools/profiles'), { recursive: true })
  writeFileSync(join(f.home, 'tools/profiles/profiles_list.md'), '<!-- Generated Jarvis tool reference; edit the operation definition in source. -->\n# profiles_list\n')
  writeFileSync(join(f.home, 'tools/profiles/notes.md'), 'my own notes\n')
  f.catalog.initializeToolLibrary()
  assert.ok(!existsSync(join(f.home, 'tools/profiles/profiles_list.md')))
  assert.ok(existsSync(join(f.home, 'tools/profiles/notes.md')))
  // Once only generated docs were left, the retired folder itself goes.
  mkdirSync(join(f.home, 'tools/retired'), { recursive: true })
  writeFileSync(join(f.home, 'tools/retired/old_op.md'), '<!-- Generated Jarvis tool reference; edit the operation definition in source. -->\n# old_op\n')
  f.catalog.initializeToolLibrary()
  assert.ok(!existsSync(join(f.home, 'tools/retired')))
  assert.ok(existsSync(join(f.home, 'tools/profiles')))
})

test('names-only discovery does not include schemas and honors the run policy', async t => {
  const f = await fixture(t)
  const list = () => f.catalog.runHarnessTool('harness_ops', { names: true, category: 'context' }, 'active')
  assert.deepEqual(JSON.parse(await list()), { operations: ['context_read', 'memory_edit'] })
  f.kind('memory')
  assert.deepEqual(JSON.parse(await list()), { operations: ['context_read'] })
})

test('staged replies require explicit opt-in for existing configurations', async () => {
  const { configSchema } = await loadModule('src/main/config.ts', { './db': { audit() {} } })
  assert.equal(configSchema.parse({}).explicitReplies, false)
  assert.equal(configSchema.parse({ explicitReplies: true }).explicitReplies, true)
})
