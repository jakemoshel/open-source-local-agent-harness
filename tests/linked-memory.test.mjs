import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, statSync, utimesSync, renameSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { loadModule } from './load-module.mjs'

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-linked-memory-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const memories = join(home, 'memories'); mkdirSync(memories)
  writeFileSync(join(memories, 'USER.md'), 'Prefers concise replies; stated 2026-09-20.')
  const config = { memory: { memoriesDir: memories, contextRoots: [], soulFile: join(home, 'SOUL.md'), limits: {}, inject: [{ file: 'PROFILE.md', maxChars: 1200 }, { file: 'NOW.md', maxChars: 1600 }, { file: 'TASKS.md', maxChars: 800 }], durableMaxChars: 3600 } }
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, conversation_key TEXT, trigger TEXT, created_at INTEGER); CREATE TABLE events (id INTEGER PRIMARY KEY, run_id TEXT, ts INTEGER, type TEXT, data TEXT)')
  const kv = new Map()
  const mocks = { './rsi-metrics': { recordRsiMetric() {} }, './config': { cfg: () => config }, './paths': { paths: { home }, expandHome: x => x }, './skills': { skillsIndex() {} }, './db': { getDb: () => db, kvGet: key => kv.get(key), kvSet: (key, value) => kv.set(key, value), listRuns: () => [] } }
  const store = await loadModule('src/main/context-store.ts', mocks)
  const context = await loadModule('src/main/context.ts', mocks)
  const root = join(memories, 'Context')
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  return { home, root, memories, config, db, store, context, git, kv, mocks }
}

test('private memory initializes linked folders, compact one-pagers, imported user source and local Git without overwriting notes', async t => {
  const f = await fixture(t)
  await f.store.initializeContextStore()
  for (const path of ['SCHEMA.md', 'PROFILE.md', 'NOW.md', 'TASKS.md', 'index.md', 'knowledge/facts/user-profile.md']) assert.ok(readFileSync(join(f.root, path), 'utf8'))
  assert.match(readFileSync(join(f.root, 'knowledge/facts/user-profile.md'), 'utf8'), /native:USER.md|concise replies/)
  const before = f.git('rev-parse', 'HEAD')
  await f.store.initializeContextStore()
  assert.equal(f.git('rev-parse', 'HEAD'), before, 'initialization is idempotent')
  assert.equal(readFileSync(join(f.memories, 'USER.md'), 'utf8'), 'Prefers concise replies; stated 2026-09-20.')
})

test('record corrections preserve Git history; alias search, link hops, dates and paged reads stay available', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const input = { id: 'dining', type: 'preference', aliases: ['food', 'lunch'], body: '2026-09-20 | Likes pasta | source: event:1 | confidence: high\nRelated: [[user-profile]]\n' + 'details '.repeat(150), sources: ['event:1'] }
  f.store.writeContextRecord(input); await f.store.commitContext('Save dining preference')
  f.context.invalidateContext()
  const hit = f.context.contextSearch('lunch')[0]
  assert.equal(hit.id, 'dining'); assert.deepEqual(hit.sources, ['event:1']); assert.equal(hit.status, 'current')
  const first = f.context.contextRead('dining', 0, 500)
  assert.equal(first.content.length, 500); assert.equal(first.nextOffset, 500)
  assert.match(first.content, /^2026-09-20 \| Likes pasta/, 'content is the body; frontmatter comes back as fields')
  assert.equal(first.type, 'preference')
  assert.equal(first.links[0].id, 'user-profile'); assert.ok(first.links[0].path); assert.equal(first.links[0].type, 'profile')
  assert.ok(f.context.contextRead('user-profile').backlinks.some(r => r.id === 'dining'))
  f.store.writeContextRecord({ ...input, body: '2026-10-02 | No longer likes pasta; previous statement historical | source: event:2 | confidence: high', sources: ['event:2'] })
  await f.store.commitContext('Correct dining preference')
  const history = await f.store.contextHistory('dining')
  assert.match(history.history, /Correct dining preference/); assert.match(history.history, /Save dining preference/)
  assert.match((await f.store.contextHistory('dining', 5, f.git('rev-parse', 'HEAD~1'))).content, /Likes pasta/)
})

test('completed workstreams move to the historical folder and commits leave unrelated staged files alone', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const input = { id: 'launch', type: 'workstream', aliases: ['project'], body: 'Launch the site.', sources: ['event:1'] }
  f.store.writeContextRecord(input); await f.store.commitContext('Start launch')
  writeFileSync(join(f.root, 'unrelated.txt'), 'user work'); f.git('add', 'unrelated.txt')
  const result = f.store.writeContextRecord({ ...input, status: 'historical', body: 'Launch completed on 2026-10-02.' })
  assert.match(result.path, /workstreams\/completed\/launch.md$/)
  await f.store.commitContext('Complete launch')
  assert.equal(f.git('diff', '--cached', '--name-only'), 'unrelated.txt')
  assert.equal(f.git('ls-files', 'workstreams/active/launch.md'), '')
  assert.equal(f.git('ls-files', 'workstreams/completed/launch.md'), 'workstreams/completed/launch.md')
})

test('uncommitted memory edits survive a process restart without committing unrelated staged files', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  f.store.writeContextRecord({ id: 'launch', type: 'workstream', aliases: [], body: 'Launch pending.', sources: ['event:1'] })
  writeFileSync(join(f.root, 'unrelated.txt'), 'user work'); f.git('add', 'unrelated.txt')
  const restarted = await loadModule('src/main/context-store.ts', f.mocks)
  assert.equal((await restarted.commitContext('Recover pending memory')).committed, true)
  assert.match(f.git('show', 'HEAD:workstreams/active/launch.md'), /Launch pending/)
  assert.equal(f.git('diff', '--cached', '--name-only'), 'unrelated.txt')
  assert.equal(f.kv.get(`context:${f.root}:dirty`), null)
  assert.equal((await restarted.commitContext('Already recovered')).committed, false)
})

test('expired/historical facts require explicit history search; forgetting clears retrieval and derived snapshots', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  f.store.writeContextRecord({ id: 'exams', type: 'workstream', aliases: ['school'], body: 'Exams this weekend.', sources: ['event:1'], expires: '2020-01-01' })
  await f.store.commitContext('Exams'); f.context.invalidateContext()
  assert.deepEqual(f.context.contextSearch('school'), [])
  assert.equal(f.context.contextSearch('school', 5, true)[0].status, 'historical')
  f.store.writeContextSnapshot('NOW.md', 'Exams this weekend [[exams]].', ['exams'])
  const result = await f.store.forgetContextRecord('exams')
  assert.match(result.note, /Git history/)
  f.context.invalidateContext()
  assert.deepEqual(f.context.contextSearch('school', 5, true), [])
  assert.throws(() => f.context.contextRead('exams'), /forgotten/)
  await assert.rejects(() => f.store.contextHistory('exams'), /forgotten/)
  assert.doesNotMatch(readFileSync(join(f.root, 'NOW.md'), 'utf8'), /Exams this weekend/)
  assert.throws(() => f.store.writeContextRecord({ id: 'exams', type: 'workstream', aliases: [], body: 'old memory', sources: ['event:1'] }), /forgotten/)
})

test('memory updates reject traversal, reserved snapshots and symlink escapes', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const input = { id: '../escape', type: 'preference', aliases: [], body: 'no', sources: ['event:1'] }
  assert.throws(() => f.store.writeContextRecord(input), /Invalid/)
  assert.throws(() => f.store.writeContextRecord({ ...input, id: 'profile', type: 'profile' }), /snapshot|reserved/i)
  rmSync(join(f.root, 'knowledge/preferences'), { recursive: true }); symlinkSync(f.home, join(f.root, 'knowledge/preferences'))
  assert.throws(() => f.store.writeContextRecord({ ...input, id: 'escape' }), /symlink escapes/)
})

test('transcript paging includes late follow-ups, splits large messages losslessly, and freezes out new events', async t => {
  const f = await fixture(t)
  const now = Date.now()
  f.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run('old-run', 'chat', 'imessage', now - 10 * 86400000)
  f.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run('maintenance', null, 'schedule', now)
  const insert = (id, run, text, type = 'user') => f.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(id, run, now, type, JSON.stringify({ text }))
  insert(1, 'old-run', 'A'.repeat(15000)); insert(2, 'maintenance', 'DO_NOT_INGEST_SELF'); insert(3, 'old-run', 'Late follow-up')
  let page = f.context.transcriptPage(26, 1000), all = page.content, pages = 1
  assert.ok(page.nextCursor); insert(4, 'old-run', 'NEW_AFTER_WINDOW')
  while (page.nextCursor) { page = f.context.transcriptPage(26, 1000, page.nextCursor); all += page.content; pages++; assert.ok(pages < 30) }
  assert.equal((all.match(/A/g) || []).length, 15000)
  assert.match(all, /Late follow-up/); assert.doesNotMatch(all, /DO_NOT_INGEST_SELF|NEW_AFTER_WINDOW/)
  assert.equal(page.throughEventId, 3)
  const fresh = f.context.transcriptPage(26, 1000, undefined, page.throughEventId)
  assert.match(fresh.content, /NEW_AFTER_WINDOW/)
})

test('transcript pages keep Unicode characters whole at the boundary', async t => {
  const f = await fixture(t)
  const now = Date.now()
  f.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run('run', 'chat', 'ui', now)
  f.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(1, 'run', now, 'user', '{}')
  const header = f.context.transcriptPage(26, 500).content
  const prefix = 'a'.repeat(500 - header.length - 1)
  const text = prefix + '😀tail'
  f.db.prepare('UPDATE events SET data=? WHERE id=1').run(JSON.stringify({ text }))
  const first = f.context.transcriptPage(26, 500)
  assert.equal(first.content, header + prefix)
  assert.equal(first.nextCursor.offset, prefix.length)
  const second = f.context.transcriptPage(26, 500, first.nextCursor)
  assert.ok(second.content.endsWith('😀tail'))
  assert.equal(second.nextCursor, null)
})

test('ingestion rejects skipped pages and checkpoints complete event boundaries across a restart', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  f.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run('run', 'chat', 'ui', Date.now())
  const insert = (id, text) => f.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(id, 'run', Date.now(), 'user', JSON.stringify({ text }))
  insert(1, 'first fact '.repeat(20)); insert(2, 'second fact '.repeat(20)); insert(3, 'third fact')
  f.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(4, 'run', Date.now(), 'text', JSON.stringify({ text: 'assistant summary'.repeat(400) }))
  const first = f.store.readIngestionPage('ingest-a', 500)
  assert.ok(first.nextCursor); assert.equal(first.nextCursor.offset, 0)
  assert.throws(() => f.store.readIngestionPage('ingest-a', 500, { ...first.nextCursor, eventId: 3 }), /exact nextCursor/)
  await assert.rejects(() => f.store.commitIngestion('ingest-a', { message: 'skip', throughEventId: 3 }), /every transcript page/)
  await assert.rejects(() => f.store.commitIngestion('ingest-a', { message: 'skip', resumeCursor: { ...first.nextCursor, offset: 1 } }), /complete event boundary/)
  const partial = await f.store.commitIngestion('ingest-a', { message: 'verified first event', resumeCursor: first.nextCursor })
  assert.deepEqual(partial.checkpoint, { state: 'partial', nextCursor: first.nextCursor })
  assert.deepEqual(f.kv.get(`context:${f.root}:cursor`), first.nextCursor)
  const restarted = await loadModule('src/main/context-store.ts', f.mocks)
  let next = restarted.readIngestionPage('ingest-b', 500)
  assert.doesNotMatch(next.content, /first fact/); assert.match(next.content, /second fact/)
  while (next.nextCursor) next = restarted.readIngestionPage('ingest-b', 500, next.nextCursor)
  const completed = await restarted.commitIngestion('ingest-b', { message: 'complete window', throughEventId: next.throughEventId })
  assert.deepEqual(completed.checkpoint, { state: 'complete', throughEventId: 4 })
  assert.equal(f.kv.get(`context:${f.root}:throughEventId`), 4); assert.equal(f.kv.get(`context:${f.root}:cursor`), null)
  assert.deepEqual((await restarted.commitIngestion('review', { message: 'review does not advance ingestion' })).checkpoint, { state: 'unchanged' })
  assert.equal(f.kv.get(`context:${f.root}:throughEventId`), 4)
  insert(5, 'new fact after checkpoint')
  assert.match(restarted.readIngestionPage('ingest-c').content, /new fact after checkpoint/)
})

test('ingestion checkpoints belong to a root and cannot be committed after a root switch', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  f.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run('run', 'chat', 'ui', Date.now())
  f.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(1, 'run', Date.now(), 'user', JSON.stringify({ text: 'Original evidence' }))
  const page = f.store.readIngestionPage('first')
  await f.store.commitIngestion('first', { message: 'first root', throughEventId: page.throughEventId })
  assert.equal(f.store.readIngestionPage('done').content, '')
  f.config.memory.contextRoots = [join(f.home, 'other-root')]
  await assert.rejects(() => f.store.commitIngestion('first', { message: 'wrong root', throughEventId: page.throughEventId }), /root changed/)
  assert.throws(() => f.store.readIngestionPage('first'), /root changed/)
  assert.match(f.store.readIngestionPage('second').content, /Original evidence/)
  f.config.memory.contextRoots = []
  assert.equal(f.store.readIngestionPage('back').content, '', 'the original checkpoint is preserved')
})

test('legacy ingestion checkpoints migrate once without following later root switches', async t => {
  const f = await fixture(t)
  f.kv.set('context:throughEventId', 1)
  f.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run('run', 'chat', 'ui', Date.now())
  f.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(1, 'run', Date.now(), 'user', JSON.stringify({ text: 'Old evidence' }))
  assert.equal(f.store.readIngestionPage('legacy').content, '')
  assert.equal(f.kv.get(`context:${f.root}:throughEventId`), 1)
  f.config.memory.contextRoots = [join(f.home, 'other-root')]
  assert.match(f.store.readIngestionPage('new-root').content, /Old evidence/)
})

test('graph retrieval points from a named person to current preferences without crossing roots', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const write = (id, type, body, extra = {}) => f.store.writeContextRecord({ id, type, aliases: [id], body, sources: ['event:1'], ...extra })
  write('sam', 'person', 'Related: [[dining]], [[expired]], [[disputed]], [[forgotten]], [[remote-only]].')
  write('dining', 'preference', 'Sam prefers quiet restaurants. Related: [[sam]].')
  write('expired', 'fact', 'Old plans.', { expires: '2020-01-01' })
  write('disputed', 'fact', 'Uncertain.', { status: 'disputed' })
  write('forgotten', 'fact', 'Remove me.')
  await f.store.forgetContextRecord('forgotten')
  const other = join(f.home, 'other'); mkdirSync(other)
  writeFileSync(join(other, 'remote-only.md'), '---\nid: remote-only\ntype: fact\nstatus: current\n---\nOther profile. [[sam]]')
  f.config.memory.contextRoots = [f.root, other]
  f.context.invalidateContext()
  const hints = f.context.memoryHints('Dinner with sam')
  assert.deepEqual(hints, [{ id: 'sam', type: 'person' }, { id: 'dining', type: 'preference', via: 'sam' }])
  assert.deepEqual(f.context.contextSearch('sam')[0].related, [{ id: 'dining', type: 'preference' }])
  assert.ok(!f.context.contextRead('sam').backlinks.some(r => r.id === 'remote-only'))
  assert.equal(f.context.contextRead('sam').links.find(r => r.id === 'remote-only').path, null)
})

test('a record created and moved before its first commit does not wedge later commits', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const input = { id: 'sprint', type: 'workstream', aliases: [], body: 'Ship it.', sources: ['event:1'] }
  f.store.writeContextRecord(input)
  f.store.writeContextRecord({ ...input, status: 'historical', body: 'Shipped.' })
  assert.equal((await f.store.commitContext('Sprint done')).committed, true)
  assert.equal(f.git('ls-files', 'workstreams/completed/sprint.md'), 'workstreams/completed/sprint.md')
  f.store.writeContextRecord({ id: 'next', type: 'fact', aliases: [], body: 'Later fact.', sources: ['event:2'] })
  assert.equal((await f.store.commitContext('Later')).committed, true)
  assert.equal((await f.store.commitContext('Nothing left')).committed, false)
})

test('search snippets centre on a matched term and backlinks follow alias and filename links', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  f.store.writeContextRecord({ id: 'acme', type: 'organization', aliases: ['acme corp'], body: 'Customer.', sources: ['event:1'] })
  f.store.writeContextRecord({ id: 'deal', type: 'fact', aliases: [], body: 'filler '.repeat(200) + 'Signed with Acme on Friday. See [[acme corp]].', sources: ['event:2'] })
  f.context.invalidateContext()
  const hit = f.context.contextSearch('zebra signed').find(h => h.id === 'deal')
  assert.match(hit.snippet, /Signed with Acme/)
  assert.deepEqual(f.context.contextRead('acme').backlinks.map(b => b.id), ['deal'])
})

test('a malformed transcript event does not break the page', async t => {
  const f = await fixture(t)
  f.db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run('run', 'chat', 'ui', Date.now())
  f.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(1, 'run', Date.now(), 'user', '{broken')
  f.db.prepare('INSERT INTO events VALUES (?,?,?,?,?)').run(2, 'run', Date.now(), 'user', JSON.stringify({ text: 'still readable' }))
  const page = f.context.transcriptPage(26, 1000)
  assert.match(page.content, /unreadable event/); assert.match(page.content, /still readable/)
})

test('memory_edit add is idempotent and remove/replace leave no empty entries', async t => {
  const f = await fixture(t)
  const memory = await loadModule('src/main/memory.ts', { ...f.mocks, './context': { compactionRecap: () => '', injectedSnapshot: () => [], memoryMap: () => '' } })
  memory.editMemory('MEMORY.md', 'add', 'one'); memory.editMemory('MEMORY.md', 'add', 'two'); memory.editMemory('MEMORY.md', 'add', 'three')
  assert.equal(memory.editMemory('MEMORY.md', 'add', ' two '), 'one\n§\ntwo\n§\nthree')
  assert.equal(memory.editMemory('MEMORY.md', 'remove', '', 'two'), 'one\n§\nthree')
  assert.equal(memory.editMemory('MEMORY.md', 'replace', '', 'one'), 'three')
  assert.equal(readFileSync(join(f.memories, 'MEMORY.md'), 'utf8'), 'three')
  assert.equal(memory.searchMemoryFiles('thrée three')[0].file, 'MEMORY.md')
})

test('records stay one subject: oversized bodies are rejected with a split instruction; recaps get more room', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  assert.throws(() => f.store.writeContextRecord({ id: 'everything', type: 'person', aliases: [], body: 'x'.repeat(1501), sources: ['event:1'] }), /holds at most 1500.*Split it into narrower records/)
  assert.ok(f.store.writeContextRecord({ id: 'week', type: 'recap', aliases: [], body: 'x'.repeat(3900), sources: ['event:1'] }))
  assert.ok(f.store.writeContextRecord({ id: 'travel', type: 'topic', aliases: [], body: '- [[flights]]: airline preferences', sources: ['event:1'] }).path.endsWith('knowledge/topics/travel.md'))
})

test('a retyped record moves to its new folder in the managed tree', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  f.store.writeContextRecord({ id: 'sam', type: 'fact', aliases: [], body: 'Sam is a friend.', sources: ['event:1'] })
  const moved = f.store.writeContextRecord({ id: 'sam', type: 'person', aliases: [], body: 'Friend.', sources: ['event:1'] })
  assert.match(moved.path, /entities\/people\/sam\.md$/)
  assert.equal(f.context.records().filter(r => r.id === 'sam').length, 1)
  assert.equal((await f.store.commitContext('Retype')).committed, true)
})

test('the index is rebuilt once at commit, not on every write', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  f.store.writeContextRecord({ id: 'acme', type: 'organization', aliases: [], body: 'Customer.', sources: ['event:1'] })
  assert.doesNotMatch(readFileSync(join(f.root, 'index.md'), 'utf8'), /\[\[acme\]\]/)
  await f.store.commitContext('Add acme')
  assert.match(readFileSync(join(f.root, 'index.md'), 'utf8'), /\[\[acme\]\]/)
  assert.equal(f.git('status', '--porcelain'), '')
})

test('a large USER.md imports as small linked records under a user-profile hub', async t => {
  const f = await fixture(t)
  const sections = Array.from({ length: 6 }, (_, i) => `## Topic ${i}\n` + `Line about topic ${i}. `.repeat(30))
  writeFileSync(join(f.memories, 'USER.md'), sections.join('\n\n') + '\n§\nPrefers concise replies.')
  await f.store.initializeContextStore()
  const hub = f.context.contextRead('user-profile')
  assert.ok(hub.links.length >= 7, `hub links: ${hub.links.length}`)
  for (const link of hub.links) {
    const r = f.context.contextRead(link.id)
    assert.ok(r.totalChars <= 1500, `${link.id} is ${r.totalChars} chars`)
    assert.ok(r.links.some(l => l.id === 'user-profile'), 'entries link back to the hub')
  }
  assert.ok(f.context.contextSearch('topic 3').some(h => h.id.startsWith('user-topic-3')))
  assert.equal(f.git('status', '--porcelain'), '')
})

test('an earlier monolithic profile import is split once on startup', async t => {
  const f = await fixture(t)
  mkdirSync(join(f.root, 'knowledge/facts'), { recursive: true })
  execFileSync('git', ['init', '--quiet'], { cwd: f.root })
  const body = Array.from({ length: 5 }, (_, i) => `Entry ${i}: ` + 'detail '.repeat(60)).join('\n§\n')
  writeFileSync(join(f.root, 'knowledge/facts/user-profile.md'), `---\nid: user-profile\ntype: profile\nsources: ['native:USER.md']\n---\n\n${body}\n`)
  await f.store.initializeContextStore()
  const hub = f.context.contextRead('user-profile')
  assert.ok(hub.totalChars <= 1500); assert.equal(hub.links.length, 5)
  const head = f.git('rev-parse', 'HEAD')
  f.context.invalidateContext(); await f.store.initializeContextStore()
  assert.equal(f.git('rev-parse', 'HEAD'), head, 'the split runs once')
})

test('context_list pages, filters by type and folder, and flags oversized records', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  for (let i = 0; i < 5; i++) f.store.writeContextRecord({ id: `p${i}`, type: 'person', aliases: [], body: `Person ${i}.`, sources: ['event:1'] })
  writeFileSync(join(f.root, 'knowledge/facts/legacy.md'), '---\nid: legacy\ntype: fact\n---\n' + 'y'.repeat(2000))
  f.context.invalidateContext()
  const page = f.context.contextList({ type: 'person', limit: 2 })
  assert.equal(page.total, 5); assert.equal(page.records.length, 2); assert.equal(page.nextOffset, 2)
  assert.equal(page.records[0].path, 'entities/people/p0.md')
  assert.equal(f.context.contextList({ folder: 'entities/people/' }).total, 5)
  assert.deepEqual(f.context.contextList({ oversized: true }).records.map(r => r.id), ['legacy'])
  assert.ok(!f.context.contextList({ limit: 200 }).records.some(r => ['index', 'SCHEMA'].includes(r.id)))
})

test('splitEntries keeps headings with their text and packs short lines', async t => {
  const f = await fixture(t)
  const parts = f.store.splitEntries('## Work\n\n' + 'Builds agents. '.repeat(20) + '\n\n' + Array.from({ length: 80 }, (_, i) => `- item ${i}`).join('\n'), 300)
  assert.ok(parts.every(p => p.length <= 300))
  assert.ok(parts[0].startsWith('## Work\n\nBuilds'), 'a heading is never its own record')
  assert.ok(parts.length < 20, `bullets are packed, got ${parts.length} parts`)
})

test('a misspelt name still finds its record; an unknown body word does not invent matches', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  f.store.writeContextRecord({ id: 'samantha-lee', type: 'person', aliases: ['Sam', 'my gf'], body: 'Partner.', sources: ['event:1'] })
  f.store.writeContextRecord({ id: 'dining', type: 'preference', aliases: ['food', 'restaurants'], body: 'Loves pasta.', sources: ['event:1'] })
  f.context.invalidateContext()
  assert.equal(f.context.contextSearch('samanthaa')[0]?.id, 'samantha-lee', 'one extra character')
  assert.equal(f.context.contextSearch('restuarants')[0]?.id, 'dining', 'a transposition in a long word')
  assert.equal(f.context.contextSearch('my gf')[0].id, 'samantha-lee')
  assert.equal(f.context.contextSearch('my gf')[0].named, true)
  assert.deepEqual(f.context.contextSearch('pazta'), [], 'body words are not fuzzed')
})

test('memory hints name records a message mentions by id or alias, folding plurals', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  f.store.writeContextRecord({ id: 'samantha-lee', type: 'person', aliases: ['Sam', 'my gf'], body: 'Partner.', sources: ['event:1'] })
  f.store.writeContextRecord({ id: 'dining', type: 'preference', aliases: ['restaurant', 'takeout'], body: 'Loves pasta.', sources: ['event:1'] })
  f.store.writeContextRecord({ id: 'week-1', type: 'recap', aliases: ['sam'], body: 'Recap.', sources: ['event:1'] })
  f.context.invalidateContext()
  assert.deepEqual(new Set(f.context.memoryHints('book restaurants for me and my gf').map(h => h.id)), new Set(['dining', 'samantha-lee']))
  assert.deepEqual(f.context.memoryHints('samsung phone'), [], 'whole words only')
  assert.ok(!f.context.memoryHints('ask sam').some(h => h.id === 'week-1'), 'recaps are not pointed at')
})

test('the memory map lists current ids by kind within its budget and skips snapshots and history', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  for (let i = 0; i < 40; i++) f.store.writeContextRecord({ id: `fact-${String(i).padStart(2, '0')}`, type: 'fact', aliases: [], body: 'x', sources: ['event:1'] })
  f.store.writeContextRecord({ id: 'sam-lee', type: 'person', aliases: [], body: 'x', sources: ['event:1'] })
  f.store.writeContextRecord({ id: 'old-job', type: 'workstream', aliases: [], body: 'x', sources: ['event:1'], status: 'historical' })
  f.context.invalidateContext()
  const map = f.context.memoryMap(300)
  assert.ok(map.length <= 300, map)
  assert.match(map, /^people \(1\): sam-lee$/m)
  assert.match(map, /^facts \(4\d\): .*…$/m, 'a long kind is cut with an ellipsis')
  assert.doesNotMatch(map, /old-job|profile|tasks/)
  assert.equal(f.context.memoryMap(0), '')
})

test('credentials are refused; monthly recaps get their own tier', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  assert.throws(() => f.store.writeContextRecord({ id: 'slack', type: 'fact', aliases: [], body: 'Bot token xoxb-12345678901-abcdefghij', sources: ['event:1'] }), { name: 'UsageError', message: /credential/ })
  assert.throws(() => f.store.writeContextSnapshot('NOW.md', 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz', []), /credential/)
  assert.match(f.store.writeContextRecord({ id: '2026-09', type: 'recap', aliases: [], body: 'September.', sources: ['event:1'], period: 'monthly' }).path, /timeline\/monthly\/2026-09\.md$/)
})

test('a rotated session leads its recap with the old session\'s own handover', async t => {
  const f = await fixture(t)
  f.mocks['./db'].listRuns = () => [{ id: 'r1', prompt: 'plan the launch', result: 'drafted', status: 'succeeded', createdAt: 1, finishedAt: Date.now() }]
  const context = await loadModule('src/main/context.ts', f.mocks)
  f.config.memory.recap = { enabled: true, maxTurns: 4, maxChars: 2400 }
  const recap = context.compactionRecap('chat', undefined, 1, 'Open loops: confirm venue.')
  assert.match(recap, /Its own handover[\s\S]*Open loops: confirm venue\.[\s\S]*Its last turns:\nUser: plan the launch/)
  assert.match(context.compactionRecap('chat'), /Its last turns, for continuity/)
})

test('the credential guard covers every stored field and glued keys, without flagging ordinary hyphenated words', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const base = { id: 'ok', type: 'fact', aliases: [], body: 'Plain.', sources: ['event:1'] }
  for (const bad of [{ body: 'token_sk-ant-api03abcdefghijklmnop1234' }, { aliases: ['xoxb-1234567890-abcdef'] }, { sources: ['ghp_abcdefghijklmnopqrstuvwxyz0123456789'] }, { body: 'keyAKIAABCDEFGHIJKLMNOP' }, { body: '-----BEGIN RSA PRIVATE KEY-----\nMIIE' }])
    assert.throws(() => f.store.writeContextRecord({ ...base, ...bad }), /credential/, JSON.stringify(bad))
  assert.ok(f.store.writeContextRecord({ ...base, body: 'Owns the risk-management-framework-review and the desk-organization-project-plan.' }))
  assert.throws(() => f.store.writeContextSnapshot('NOW.md', 'ok', ['sk-proj-abcdefghij0123456789abcd']), /credential/)
})

test('a credential in USER.md is redacted on import and never blocks memory startup', async t => {
  const f = await fixture(t)
  writeFileSync(join(f.memories, 'USER.md'), 'Prefers short replies.\n§\nSlack bot token xoxb-1234567890-abcdefghij for the workspace.')
  await f.store.initializeContextStore()
  // git grep exits 1 when nothing matches.
  assert.throws(() => f.git('grep', '-l', 'xoxb-', 'HEAD'), 'no committed file holds the token')
  assert.match(f.context.contextRead('user-profile').content, /\[\[user-/, 'the rest of the profile was imported')
  assert.ok(f.context.contextSearch('slack bot token').some(h => /credential removed/.test(h.snippet)))
})


test('Markdown graph traces connect decisions through aliases and backlinks with source evidence, without crossing roots or stale bridges', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const save = (id, type, body, extra = {}) => f.store.writeContextRecord({ id, type, body, aliases: [], sources: ['event:42'], ...extra })
  save('alex', 'person', 'Works on: [[launch]]', { aliases: ['Al'] })
  save('launch', 'workstream', 'Owner: [[Al]]\nDepends on: [[release-choice]]\nOther: [[gone]], [[expired]], [[disputed]], [[missing]]')
  save('release-choice', 'decision', '2026-11-17 | Alex chose Friday because QA needs Thursday | source: event:42\nApplies to: [[launch]]')
  save('gone', 'fact', 'Hidden [[secret]]', { status: 'historical' })
  save('expired', 'fact', 'Old [[secret]]', { expires: '2020-01-01' })
  save('disputed', 'fact', 'Uncertain [[secret]]', { status: 'disputed' })
  save('secret', 'fact', 'Only reachable through stale bridges')
  const foreign = join(f.home, 'foreign'); mkdirSync(foreign)
  writeFileSync(join(foreign, 'foreign.md'), '---\nid: foreign\ntype: fact\n---\n[[launch]]')
  f.config.memory.contextRoots = [f.root, foreign]
  f.context.invalidateContext()
  const trace = f.context.contextTrace('Al')
  assert.deepEqual(trace.records.map(r => r.id), ['alex', 'launch', 'release-choice'])
  assert.deepEqual(trace.records[2].via, ['alex', 'launch'])
  assert.equal(trace.records[2].hops, 2)
  assert.deepEqual(trace.records[2].sources, ['event:42'])
  assert.ok(trace.connections.some(e => e.from === 'launch' && e.to === 'release-choice' && e.evidence === 'Depends on: [[release-choice]]'))
  assert.ok(trace.connections.some(e => e.from === 'launch' && e.to === 'alex'), 'backlink direction is preserved')
  assert.equal(trace.truncated, false)
  assert.deepEqual(f.context.contextTrace('release-choice', 1).records.map(r => r.id), ['release-choice', 'launch'])
  assert.equal(f.context.contextTrace('alex', 3, 2).truncated, true)
  assert.equal(f.context.contextTrace('alex', 3, 2).records.length, 2)
  assert.throws(() => f.context.contextTrace('expired'), /current record/)
  assert.throws(() => f.context.contextTrace('SCHEMA'), /current record/)
  assert.throws(() => f.context.contextTrace('alex', 99), /depth/)
  assert.throws(() => f.context.contextTrace('alex', 1, 100), /limit/)
})

test('Markdown traces stop at cycles and cap dense connections and excerpts', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  for (let i = 0; i < 8; i++) f.store.writeContextRecord({ id: `node-${i}`, type: 'topic', aliases: [], sources: ['event:1'], body: 'Context '.repeat(80) + '\n' + Array.from({ length: 8 }, (_, j) => `Related: [[node-${j}]]`).join('\n') })
  f.context.invalidateContext()
  const trace = f.context.contextTrace('node-0', 3, 12)
  assert.equal(trace.records.length, 8)
  assert.equal(trace.connections.length, 24)
  assert.equal(trace.truncated, true)
  assert.ok(trace.records.every(r => r.snippet.length <= 400))
  assert.ok(trace.connections.every(e => e.evidence.length <= 240))
})

test('FTS incremental sync tracks fts_rowid for updates and deletes without leaving orphan rows', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const a = f.store.writeContextRecord({ id: 'alpha', type: 'fact', aliases: ['first'], body: 'Original alphav1 token.', sources: ['event:1'] })
  const b = f.store.writeContextRecord({ id: 'beta', type: 'fact', aliases: ['second'], body: 'Original betav1 token.', sources: ['event:1'] })
  f.context.invalidateContext()
  const recs = f.context.records()
  const stamps = f.db.prepare('SELECT path, fts_rowid FROM context_stamps').all()
  assert.equal(stamps.length, recs.length)
  assert.ok(stamps.every(s => s.fts_rowid != null), 'every indexed record stores its fts_rowid')
  assert.equal(Number(f.db.prepare('SELECT count(*) AS n FROM context_fts').get().n), recs.length)

  f.store.writeContextRecord({ id: 'alpha', type: 'fact', aliases: ['first'], body: 'Rewritten alphav2 replacement content.', sources: ['event:2'] })
  rmSync(b.path)
  f.context.invalidateContext()
  const after = f.context.records()
  assert.equal(after.length, recs.length - 1)
  assert.equal(Number(f.db.prepare('SELECT count(*) AS n FROM context_fts').get().n), after.length)
  const newRowid = f.db.prepare('SELECT fts_rowid FROM context_stamps WHERE path = ?').get(a.path).fts_rowid
  const ftsRow = f.db.prepare('SELECT path, body FROM context_fts WHERE rowid = ?').get(newRowid)
  assert.equal(ftsRow.path, a.path)
  assert.match(ftsRow.body, /alphav2/)
  assert.equal(f.db.prepare('SELECT fts_rowid FROM context_stamps WHERE path = ?').get(b.path), undefined)
  assert.deepEqual(f.context.contextSearch('alphav1'), [])
  assert.equal(f.context.contextSearch('alphav2')[0]?.id, 'alpha')
  assert.deepEqual(f.context.contextSearch('betav1'), [])
})

test('FTS incremental sync migrates legacy context_stamps without fts_rowid and self-heals stale rowids', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const a = f.store.writeContextRecord({ id: 'legacy-keep', type: 'fact', aliases: [], body: 'Keep keepv1 body.', sources: ['event:1'] })
  const b = f.store.writeContextRecord({ id: 'legacy-edit', type: 'fact', aliases: [], body: 'Obsolete editv1 body.', sources: ['event:1'] })
  const c = f.store.writeContextRecord({ id: 'legacy-drop', type: 'fact', aliases: [], body: 'Drop dropv1 body.', sources: ['event:1'] })
  f.context.invalidateContext()
  f.context.records()

  // Downgrade context_stamps to the pre-migration schema (no fts_rowid column)
  f.db.exec(`CREATE TABLE context_stamps_old(path TEXT PRIMARY KEY, stamp TEXT NOT NULL);
    INSERT INTO context_stamps_old(path, stamp) SELECT path, stamp FROM context_stamps;
    DROP TABLE context_stamps;
    ALTER TABLE context_stamps_old RENAME TO context_stamps;`)

  f.store.writeContextRecord({ id: 'legacy-edit', type: 'fact', aliases: [], body: 'Updated editv2 fresh words.', sources: ['event:2'] })
  rmSync(c.path)
  const restarted = await loadModule('src/main/context.ts', f.mocks)
  const recs = restarted.records()
  const cols = f.db.prepare('PRAGMA table_info(context_stamps)').all().map(col => col.name)
  assert.ok(cols.includes('fts_rowid'))
  assert.equal(Number(f.db.prepare('SELECT count(*) AS n FROM context_fts').get().n), recs.length)
  assert.ok(f.db.prepare('SELECT fts_rowid FROM context_stamps WHERE path = ?').get(a.path).fts_rowid != null, 'unchanged legacy row is backfilled')
  assert.deepEqual(restarted.contextSearch('editv1'), [])
  assert.equal(restarted.contextSearch('editv2')[0]?.id, 'legacy-edit')
  assert.deepEqual(restarted.contextSearch('dropv1'), [])

  // Corrupt stored fts_rowid to a nonexistent rowid and verify fallback-by-path prevents orphan duplicates
  f.db.prepare('UPDATE context_stamps SET fts_rowid = ? WHERE path = ?').run(999999, b.path)
  f.store.writeContextRecord({ id: 'legacy-edit', type: 'fact', aliases: [], body: 'Self-healed editv3 after stale rowid.', sources: ['event:3'] })
  restarted.invalidateContext()
  const healed = restarted.records()
  assert.equal(Number(f.db.prepare('SELECT count(*) AS n FROM context_fts').get().n), healed.length)
  assert.deepEqual(restarted.contextSearch('editv2'), [])
  assert.equal(restarted.contextSearch('editv3')[0]?.id, 'legacy-edit')
})

test('FTS incremental sync rolls back cleanly on mid-transaction failure and works across WAL restart with concurrent reader', async t => {
  const f = await fixture(t)
  const dbPath = join(f.home, 'wal-context.db')
  const walDb = new DatabaseSync(dbPath)
  t.after(() => walDb.close())
  walDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
  const reader = new DatabaseSync(dbPath)
  t.after(() => reader.close())

  let failInsert = false
  const wrappedDb = {
    exec: sql => walDb.exec(sql),
    prepare: sql => {
      const st = walDb.prepare(sql)
      if (sql.startsWith('INSERT INTO context_fts')) {
        return {
          ...st,
          run: (...args) => {
            if (failInsert) throw new Error('simulated crash mid-sync')
            return st.run(...args)
          }
        }
      }
      return st
    }
  }
  const mocks = { ...f.mocks, './db': { getDb: () => wrappedDb, kvGet: key => f.kv.get(key), kvSet: (key, value) => f.kv.set(key, value), listRuns: () => [] } }
  const store = await loadModule('src/main/context-store.ts', mocks)
  const context = await loadModule('src/main/context.ts', mocks)
  await store.initializeContextStore()
  store.writeContextRecord({ id: 'atomic', type: 'fact', aliases: [], body: 'Version one quasarv1 text.', sources: ['event:1'] })
  context.invalidateContext()
  const initialCount = context.records().length

  // Trigger a mid-transaction failure during an update: ROLLBACK must preserve version one in FTS + stamps
  // across both the incremental write path and a subsequent full rescan.
  failInsert = true
  store.writeContextRecord({ id: 'atomic', type: 'fact', aliases: [], body: 'Version two nebulav2 text.', sources: ['event:2'] })
  context.invalidateContext()
  context.records()
  failInsert = false
  assert.equal(Number(reader.prepare('SELECT count(*) AS n FROM context_fts').get().n), initialCount)
  assert.equal(reader.prepare("SELECT path FROM context_fts WHERE context_fts MATCH '\"quasarv1\"'").all().length, 1)
  assert.equal(reader.prepare("SELECT path FROM context_fts WHERE context_fts MATCH '\"nebulav2\"'").all().length, 0)

  // After simulated restart, the next sync commits cleanly and concurrent reader sees the new version
  const restarted = await loadModule('src/main/context.ts', mocks)
  restarted.records()
  assert.equal(Number(reader.prepare('SELECT count(*) AS n FROM context_fts').get().n), initialCount)
  assert.equal(reader.prepare("SELECT path FROM context_fts WHERE context_fts MATCH '\"quasarv1\"'").all().length, 0)
  assert.equal(reader.prepare("SELECT path FROM context_fts WHERE context_fts MATCH '\"nebulav2\"'").all().length, 1)
})

/** A tree whose files are old enough to be reused, and restart(), a fresh process that lists every record file it reads. */
async function restartable(t, files) {
  const f = await fixture(t), skew = { ms: 0 }
  mkdirSync(f.root, { recursive: true })
  const path = name => join(f.root, name)
  for (const [name, text] of Object.entries(files)) writeFileSync(path(name), text)
  const restart = async () => {
    const read = []
    const context = await loadModule('src/main/context.ts', { ...f.mocks, 'node:fs': {
      ...fs, readFileSync: (file, ...rest) => { read.push(file.slice(f.root.length + 1)); return fs.readFileSync(file, ...rest) },
      // An older clock on the files, so the test does not wait for them to settle.
      statSync: file => { const s = fs.statSync(file); return { mtimeMs: skew.clock ?? s.mtimeMs - skew.ms, ctimeMs: skew.clock ?? s.ctimeMs - skew.ms, size: s.size, ino: s.ino } }
    } })
    return { ...context, read }
  }
  return { ...f, path, restart, skew }
}
const note = (id, body, extra = '') => `---\nid: ${id}\ntype: fact\naliases: [${id} alias]\nsources: [event:1]\n${extra}---\n\n${body}\n`

test('a restart reuses unchanged records and reads only edited, added and renamed files', async t => {
  const f = await restartable(t, { 'a.md': note('a', 'Alpha links [[b]].'), 'b.md': note('b', 'Bravo.'), 'c.md': note('c', 'Charlie.'), 'd.md': note('d', 'Delta.', 'expires: 2020-01-01\n') })
  f.skew.ms = 10_000
  const first = await f.restart(), before = first.records().map(r => ({ ...r, body: r.body }))
  assert.equal(first.read.length, 4)
  const second = await f.restart()
  assert.deepEqual(second.records().map(r => ({ ...r, body: r.body })), before, 'every field, body included, survives the restart')
  assert.deepEqual(second.read, [], 'nothing is read again')
  assert.equal(second.contextRead('a').links[0].id, 'b')

  // Same length and same mtime as before: only the change time tells.
  const { atime, mtime } = statSync(f.path('b.md'))
  await new Promise(resolve => setTimeout(resolve, 20))
  writeFileSync(f.path('b.md'), note('b', 'Break.')); utimesSync(f.path('b.md'), atime, mtime)
  renameSync(f.path('c.md'), f.path('moved.md')); rmSync(f.path('d.md')); writeFileSync(f.path('e.md'), note('e', 'Echo.'))
  const third = await f.restart()
  assert.deepEqual(third.records().map(r => r.id).sort(), ['a', 'b', 'c', 'e'])
  assert.deepEqual(third.read.sort(), ['b.md', 'e.md', 'moved.md'])
  assert.equal(third.contextSearch('bravo').length, 0); assert.equal(third.contextSearch('break')[0].id, 'b')
  assert.equal(third.contextRead('c').path, f.path('moved.md'))
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM context_fts').get().n, 4)
})

test('a file written moments before a scan is read again after a restart', async t => {
  const f = await restartable(t, { 'a.md': note('a', 'Alpha.') })
  ;(await f.restart()).records()
  // An edit the stamp cannot show, as on a volume with coarse timestamps.
  writeFileSync(f.path('a.md'), note('a', 'Aleph.'))
  const s = statSync(f.path('a.md')); f.db.prepare('UPDATE context_stamps SET stamp = ?').run(`${s.mtimeMs}:${s.ctimeMs}:${s.size}:${s.ino}`)
  const next = await f.restart()
  assert.equal(next.contextSearch('aleph')[0].id, 'a'); assert.equal(next.contextSearch('alpha').length, 0)
})

test('saved records are rebuilt after an update, a rollback, a parser change or damage', async t => {
  const f = await restartable(t, { 'a.md': note('a', 'Alpha.'), 'b.md': note('b', 'Bravo.') })
  f.skew.ms = 10_000
  // The tables as the previous build left them.
  f.db.exec("CREATE VIRTUAL TABLE context_fts USING fts5(path UNINDEXED, id, aliases, body, tokenize='unicode61'); CREATE TABLE context_stamps(path TEXT PRIMARY KEY, stamp TEXT NOT NULL)")
  f.db.prepare('INSERT INTO context_fts VALUES (?, ?, ?, ?)').run(f.path('a.md'), 'a', '', 'stale')
  f.db.prepare('INSERT INTO context_stamps VALUES (?, ?)').run(f.path('a.md'), 'old')
  const check = async (label, reads) => {
    const c = await f.restart()
    assert.deepEqual(c.contextSearch('alpha').map(h => h.id), ['a'], label); assert.equal(c.contextSearch('stale').length, 0, label)
    assert.equal(c.contextRead('b').content, 'Bravo.', label); assert.equal(c.read.length, reads, label)
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM context_fts').get().n, 2, label)
  }
  await check('update', 2); await check('settled', 0)
  // A build without rowids replaces rows and leaves nothing to tie them to their search row: a partial index.
  const { stamp } = f.db.prepare('SELECT stamp FROM context_stamps WHERE path = ?').get(f.path('a.md'))
  f.db.prepare('INSERT OR REPLACE INTO context_stamps(path, stamp) VALUES (?, ?)').run(f.path('a.md'), stamp)
  await check('rollback', 2); await check('settled', 0)
  // Rolling back to the build with rowids still discards the saved parser metadata.
  const row = f.db.prepare('SELECT stamp, fts_rowid FROM context_stamps WHERE path = ?').get(f.path('b.md'))
  f.db.prepare('INSERT OR REPLACE INTO context_stamps(path, stamp, fts_rowid) VALUES (?, ?, ?)').run(f.path('b.md'), row.stamp, row.fts_rowid)
  await check('rollback with rowid', 1); await check('settled', 0)
  f.db.exec('UPDATE context_stamps SET parser = 0'); await check('parser change', 2); await check('settled', 0)
  // As the build before inodes left it.
  f.db.exec("UPDATE context_stamps SET parser = 1, stamp = rtrim(rtrim(stamp, '0123456789'), ':')"); await check('older version', 2); await check('settled', 0)
  f.db.exec("UPDATE context_stamps SET meta = '{'"); await check('damaged row', 2); await check('settled', 0)
  f.db.exec("UPDATE context_stamps SET meta = '{}'"); await check('incomplete row', 2); await check('settled', 0)
})

test('one missing, extra or unreadable part of the saved index has every file read again', async t => {
  const f = await restartable(t, { 'a.md': note('a', 'Alpha.'), 'b.md': note('b', 'Bravo.'), 'c.md': note('c', 'Charlie.') })
  f.skew.ms = 10_000
  ;(await f.restart()).records()
  for (const [label, sql] of [
    ['search row missing', "DELETE FROM context_fts WHERE id = 'b b'"],
    ['stamp missing', `DELETE FROM context_stamps WHERE path = '${f.path('b.md')}'`],
    ['extra search row', "INSERT INTO context_fts(path, id, aliases, body) SELECT path, id, aliases, 'zombie' FROM context_fts WHERE id = 'b b'"],
    ['two files on one search row', 'UPDATE context_stamps SET fts_rowid = (SELECT MIN(fts_rowid) FROM context_stamps)'],
    ['search rows swapped', 'UPDATE context_stamps SET fts_rowid = (SELECT MIN(fts_rowid) + MAX(fts_rowid) FROM context_stamps) - fts_rowid'],
    ['search row without text', "UPDATE context_fts SET body = NULL WHERE id = 'b b'"],
    ['search table missing', 'DROP TABLE context_fts'],
    ['stamps of another shape', 'DROP TABLE context_stamps; CREATE TABLE context_stamps(path TEXT PRIMARY KEY, other TEXT)']
  ]) {
    f.db.exec(sql)
    const next = await f.restart()
    assert.deepEqual(next.contextSearch('bravo').map(h => h.id), ['b'], label); assert.equal(next.contextSearch('zombie').length, 0, label)
    assert.equal(next.read.length, 3, label)
    const after = await f.restart()
    assert.equal(after.contextSearch('charlie')[0].id, 'c', label); assert.deepEqual(after.read, [], `${label}: repaired`)
  }
})

test('an index that cannot be repaired costs one read per file, not one per scan', async t => {
  const f = await restartable(t, { 'a.md': note('a', 'Alpha.'), 'b.md': note('b', 'Bravo.') })
  f.skew.ms = 10_000
  const db = { prepare: sql => f.db.prepare(sql), exec: () => { throw new Error('database disk image is malformed') } }
  f.mocks['./db'] = { ...f.mocks['./db'], getDb: () => db }
  const c = await f.restart()
  assert.equal(c.contextSearch('alpha')[0].id, 'a')
  c.invalidateContext()
  assert.equal(c.contextSearch('bravo')[0].id, 'b'); assert.equal(c.read.length, 2)
})

test('files replaced, swapped or moved without a new time or size are read again', async t => {
  const f = await restartable(t, { 'a.md': note('a', 'Alpha.'), 'b.md': note('b', 'Bravo.'), 'c.md': note('c', 'Cello.') })
  // Every file reports one old time, as after a restore or a sync that keeps times.
  f.skew.clock = Date.now() - 60_000
  ;(await f.restart()).records()
  const same = await f.restart(); same.records()
  assert.deepEqual(same.read, [])
  writeFileSync(f.path('tmp'), note('a', 'Aleph.')); renameSync(f.path('tmp'), f.path('a.md'))
  renameSync(f.path('b.md'), f.path('tmp')); renameSync(f.path('c.md'), f.path('b.md')); renameSync(f.path('tmp'), f.path('c.md'))
  const swapped = await f.restart()
  assert.equal(swapped.contextSearch('aleph')[0].id, 'a'); assert.equal(swapped.contextSearch('alpha').length, 0)
  assert.equal(swapped.contextRead('b').path, f.path('c.md')); assert.equal(swapped.contextRead('b').content, 'Bravo.'); assert.equal(swapped.contextRead('c').content, 'Cello.')
  mkdirSync(f.path('folder')); renameSync(f.path('c.md'), f.path('folder/c.md')); rmSync(f.path('a.md'))
  const moved = await f.restart(); moved.records()
  assert.deepEqual(moved.read, ['folder/c.md']); assert.equal(moved.contextRead('b').path, f.path('folder/c.md'))
  assert.equal(moved.contextSearch('aleph').length, 0); assert.throws(() => moved.contextRead('a'), /No context record/)
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM context_fts').get().n, 2)
})

test('text lost from the search index while running is read from the file', async t => {
  const f = await restartable(t, { 'a.md': note('a', 'Alpha.'), 'b.md': note('beta', 'Bravo.') })
  f.skew.ms = 10_000
  const c = await f.restart(); c.records()
  f.db.exec("UPDATE context_fts SET body = NULL WHERE id = 'beta b'")
  assert.equal(c.contextRead('beta').content, 'Bravo.')
  assert.equal(c.contextSearch('beta')[0].snippet, 'Bravo.')
})

test('records hold no body of their own, on the first scan or a restart, and a forgotten one still has its text', async t => {
  const f = await restartable(t, { 'a.md': note('a', 'Alpha.'), 'gone.md': note('gone', 'Withdrawn.', 'status: forgotten\n') })
  f.skew.ms = 10_000
  for (const c of [await f.restart(), await f.restart()]) {
    assert.ok(c.records().every(r => !Object.keys(r).includes('body')))
    assert.deepEqual(c.records().map(r => r.body.trim()), ['Alpha.', 'Withdrawn.'])
    assert.equal(c.contextSearch('withdrawn', 12, true).length, 0)
  }
})

test('memory still loads when the saved index fails mid-write, and the next restart recovers', async t => {
  const f = await restartable(t, { 'a.md': note('a', 'Alpha.'), 'b.md': note('b', 'Bravo.') })
  f.skew.ms = 10_000
  ;(await f.restart()).records()
  f.db.exec("CREATE TRIGGER fail BEFORE INSERT ON context_stamps BEGIN SELECT RAISE(ABORT, 'disk full'); END")
  writeFileSync(f.path('b.md'), note('b', 'Bravo changed.'))
  const failing = await f.restart()
  assert.equal(failing.contextSearch('changed')[0].id, 'b'); assert.equal(failing.contextRead('a').content, 'Alpha.')
  f.db.exec('DROP TRIGGER fail')
  const next = await f.restart()
  assert.equal(next.contextSearch('changed')[0].id, 'b'); assert.deepEqual(next.read, ['b.md'])
})

test('two processes that index the same tree at once leave one search row per file', async t => {
  const f = await restartable(t, { 'a.md': note('a', 'Alpha.'), 'b.md': note('b', 'Bravo.') })
  f.skew.ms = 10_000
  const other = await f.restart()
  let raced = false
  const db = { prepare: sql => f.db.prepare(sql), exec: sql => {
    if (sql.startsWith('BEGIN') && !raced) { raced = true; other.records() }
    return f.db.exec(sql)
  } }
  const context = await loadModule('src/main/context.ts', { ...f.mocks, './db': { ...f.mocks['./db'], getDb: () => db } })
  assert.equal(context.contextSearch('alpha')[0].id, 'a'); assert.ok(raced)
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM context_fts').get().n, 2)
  assert.equal(other.contextRead('b').content, 'Bravo.')
})

test('memoryHints matches the reference linear scan across randomized records, links, aliases, and queries', async t => {
  const f = await fixture(t)
  const rootA = join(f.home, 'rootA')
  const rootB = join(f.home, 'rootB')
  mkdirSync(join(rootA, 'sub'), { recursive: true })
  mkdirSync(rootB, { recursive: true })
  f.config.memory.contextRoots = [rootA, rootB]

  // Deterministic PRNG (Mulberry32) so failures are 100% reproducible.
  let seed = 0x10a5beef
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
  const pick = arr => arr[Math.floor(rand() * arr.length)]

  const types = ['person', 'organization', 'preference', 'decision', 'fact', 'workstream', 'topic', 'recap', 'conversation', 'profile']
  const statuses = ['current', 'current', 'current', 'current', 'historical', 'disputed', 'forgotten']
  const vocab = ['sam', 'alex', 'maya', 'project', 'alpha', 'beta', 'dining', 'restaurants', 'takeout', 'my', 'gf', 'boss', 'café', 'launch', 'sprint', 'budget', 'travel', 'tokyo', 'paris', 'books', 'bikes', 'cloud', 'infra', 'api']
  const dates = ['2026-01-01', '2026-05-10', '2026-09-20', '2026-09-20', '2026-11-01', '']

  // Include NAV and SNAPSHOTS files that must always be excluded.
  writeFileSync(join(rootA, 'index.md'), '---\nid: alpha\ntype: fact\naliases: [sam]\nstatus: current\n---\nIndex.\n')
  writeFileSync(join(rootA, 'PROFILE.md'), '---\nid: sam\ntype: person\naliases: [my gf]\nstatus: current\n---\nProfile.\n')

  const ids = []
  for (let i = 0; i < 80; i++) {
    const id = i < 10 ? `${pick(vocab)}-${pick(vocab)}-${i}` : i < 20 ? `${pick(vocab)}_${i}` : `rec-${i}`
    ids.push(id)
  }
  for (let i = 0; i < ids.length; i++) {
    const root = i < 65 ? rootA : rootB
    const dir = i % 5 === 0 && root === rootA ? join(root, 'sub') : root
    const id = i === 70 ? ids[0] : ids[i] // intentional duplicate id across roots
    const type = pick(types)
    const status = pick(statuses)
    const updated = pick(dates)
    const expires = rand() < 0.12 ? '2020-01-01' : rand() < 0.12 ? '2099-01-01' : ''
    const aliasCount = Math.floor(rand() * 4)
    const aliases = []
    for (let a = 0; a < aliasCount; a++) {
      const len = rand() < 0.45 ? 1 : rand() < 0.85 ? 2 : 3
      aliases.push(Array.from({ length: len }, () => pick(vocab)).join(' '))
    }
    const linkCount = Math.floor(rand() * 4)
    const links = Array.from({ length: linkCount }, () => {
      if (rand() < 0.2) return `[[file-${Math.floor(rand() * ids.length)}.md]]`
      return `[[${pick(ids)}]]`
    }).join(' ')
    const fm = [
      '---',
      `id: ${id}`,
      `type: ${type}`,
      `status: ${status}`,
      ...(updated ? [`updated: ${updated}`] : []),
      ...(expires ? [`expires: ${expires}`] : []),
      `aliases: [${aliases.map(a => JSON.stringify(a)).join(', ')}]`,
      '---'
    ].join('\n')
    writeFileSync(join(dir, `file-${i}.md`), `${fm}\n\nBody ${i} ${links}\n`)
  }

  f.context.invalidateContext()
  const all = f.context.records()

  // Exact reference implementation matching pre-optimization memoryHints() & relatedRecords().
  const NAV_SET = new Set(['index.md', 'SCHEMA.md'])
  const SKIP_SET = new Set(['index.md', 'SCHEMA.md', 'PROFILE.md', 'NOW.md', 'TASKS.md'])
  const HINT_TYPES = new Set(['person', 'organization', 'preference', 'decision', 'fact', 'workstream', 'topic'])
  const refPhrase = text => ` ${text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(w => w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w).join(' ')} `
  const baseName = p => p.split('/').at(-1)
  const baseNoExt = p => baseName(p).replace(/\.md$/, '')
  const refRelated = (record) => {
    const live = all.filter(r => r !== record && r.root === record.root && f.context.effectiveStatus(r) === 'current' && !SKIP_SET.has(baseName(r.path)))
    const keys = new Set([record.id, baseNoExt(record.path), ...record.aliases].map(k => k.toLowerCase()))
    const outgoing = new Set(record.links.map(link => f.context.resolveRecord(link, live)))
    return live.filter(r => outgoing.has(r) || r.links.some(link => keys.has(link.toLowerCase())))
      .sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.id.localeCompare(b.id))
  }
  const refHints = (text, limit = 3) => {
    const said = refPhrase(text)
    if (said.trim().length < 2) return []
    const direct = all.filter(r => r.status !== 'forgotten' && HINT_TYPES.has(r.type ?? '') && f.context.effectiveStatus(r) === 'current' && !SKIP_SET.has(baseName(r.path)))
      .flatMap(r => {
        const keys = [...new Set([r.id.replace(/[-_]+/g, ' '), ...r.aliases].map(refPhrase).filter(k => k.trim().length > 2))]
        const matched = keys.filter(k => said.includes(k)).length
        return matched ? [{ r, matched }] : []
      })
      .sort((a, b) => b.matched - a.matched || (b.r.updated ?? '').localeCompare(a.r.updated ?? '') || a.r.id.localeCompare(b.r.id))
      .slice(0, limit)
    const hints = direct.map(({ r }) => ({ id: r.id, type: r.type }))
    for (const { r } of direct) {
      if (hints.length >= limit) break
      for (const related of refRelated(r).filter(x => HINT_TYPES.has(x.type ?? ''))) {
        if (hints.length >= limit) break
        if (!hints.some(h => h.id === related.id)) hints.push({ id: related.id, type: related.type, via: r.id })
      }
    }
    return hints
  }

  const edgeQueries = ['', 'a', '!!!', 'sam', 'Sam SAM sam', 'my gf restaurants', 'café takeout', 'project alpha beta', 'unknown xyzzy']
  for (const q of edgeQueries) {
    for (const limit of [0, 1, 2, 3, 5]) {
      assert.deepEqual(f.context.memoryHints(q, limit), refHints(q, limit), `edge query=${JSON.stringify(q)} limit=${limit}`)
    }
  }
  for (let q = 0; q < 200; q++) {
    const wordCount = 1 + Math.floor(rand() * 8)
    const query = Array.from({ length: wordCount }, () => (rand() < 0.15 ? pick(ids) : pick(vocab))).join(rand() < 0.2 ? ', ' : ' ')
    const limit = pick([1, 2, 3, 5])
    assert.deepEqual(f.context.memoryHints(query, limit), refHints(query, limit), `random query #${q}: ${JSON.stringify(query)} limit=${limit}`)
  }
  assert.ok(NAV_SET.size === 2)
})

test('memoryHints stops returning records once their expires date passes without needing cache invalidation', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const now = Date.now()
  const soon = new Date(now + 5_000).toISOString()
  f.store.writeContextRecord({ id: 'trip', type: 'workstream', aliases: ['kyoto'], body: 'Trip.', sources: ['event:1'], expires: soon })
  f.context.invalidateContext()
  assert.deepEqual(f.context.memoryHints('plan kyoto').map(h => h.id), ['trip'])

  const realNow = Date.now
  try {
    Date.now = () => now + 6_000
    assert.deepEqual(f.context.memoryHints('plan kyoto'), [])
  } finally {
    Date.now = realNow
  }
})

test('records() serves warm cache immediately after LIST_TTL and refreshes external edits asynchronously without blocking', async t => {
  const f = await fixture(t)
  mkdirSync(join(f.root, 'knowledge/facts'), { recursive: true })
  const filePath = join(f.root, 'knowledge/facts/alpha.md')
  writeFileSync(filePath, '---\nid: alpha\ntype: fact\naliases: [rocket]\nstatus: current\n---\nInitial.\n')

  let syncWalks = 0
  let asyncWalks = 0
  const asyncReads = []
  let delayNextAsync = null
  let onAsyncWalk
  let failNextAsync = false
  const fsMock = {
    ...fs,
    readdirSync: (...args) => { syncWalks++; return fs.readdirSync(...args) },
    promises: {
      ...fs.promises,
      readFile: async (path, ...args) => {
        asyncReads.push(path)
        return fs.promises.readFile(path, ...args)
      },
      readdir: async (...args) => {
        asyncWalks++
        if (failNextAsync) throw new Error('EIO: volume disconnected')
        onAsyncWalk?.()
        if (delayNextAsync) await delayNextAsync
        return fs.promises.readdir(...args)
      }
    }
  }
  const context = await loadModule('src/main/context.ts', { ...f.mocks, 'node:fs': fsMock })

  const realNow = Date.now
  let offset = 0
  Date.now = () => realNow() + offset
  try {
    // Cold load uses sync walk once.
    assert.deepEqual(context.memoryHints('launch rocket').map(h => h.id), ['alpha'])
    const syncAfterCold = syncWalks
    assert.ok(syncAfterCold > 0)

    // External edit without invalidateContext(): invisible within LIST_TTL, no extra walks.
    const extPath = join(f.root, 'knowledge/facts/beta.md')
    writeFileSync(extPath, '---\nid: beta\ntype: fact\naliases: [comet]\nstatus: current\n---\nExternal edit.\n')
    assert.deepEqual(context.memoryHints('watch comet'), [])
    assert.equal(syncWalks, syncAfterCold)
    assert.equal(asyncWalks, 0)

    // Advance past LIST_TTL (10s): returns immediately (no sync walk!) and triggers async refresh.
    offset += 15_000
    assert.deepEqual(context.memoryHints('watch comet'), [], 'stale-while-revalidate returns cached snapshot immediately')
    assert.equal(syncWalks, syncAfterCold, 'no synchronous walk on TTL expiry')
    await context.flushContextRefresh()
    assert.ok(asyncWalks > 0, 'background async refresh ran')
    assert.deepEqual(asyncReads, [extPath], 'refresh reads the new file without re-reading unchanged records')
    assert.deepEqual(context.memoryHints('watch comet').map(h => h.id), ['beta'], 'external edit visible after async refresh')
    assert.equal(context.contextSearch('External edit')[0]?.id, 'beta', 'FTS updated by async refresh')

    // Concurrent invalidation while an async refresh is in flight must win over the stale async scan.
    let releaseAsync
    delayNextAsync = new Promise(resolve => { releaseAsync = resolve })
    const started = new Promise(resolve => { onAsyncWalk = resolve })
    offset += 15_000
    context.records() // kicks off delayed async refresh
    await started
    onAsyncWalk = undefined
    writeFileSync(join(f.root, 'knowledge/facts/gamma.md'), '---\nid: gamma\ntype: fact\naliases: [quasar]\nstatus: current\n---\nNewer.\n')
    context.invalidateContext()
    assert.deepEqual(context.memoryHints('spot quasar').map(h => h.id), ['gamma'], 'invalidateContext forces immediate sync refresh')
    delayNextAsync = null
    releaseAsync()
    await context.flushContextRefresh()
    assert.deepEqual(context.memoryHints('spot quasar').map(h => h.id), ['gamma'], 'stale async refresh did not overwrite newer cache')

    // Fail-safe: a dropped/failing volume during background refresh keeps serving the last good cache and recovers later.
    failNextAsync = true
    offset += 15_000
    assert.deepEqual(context.memoryHints('spot quasar').map(h => h.id), ['gamma'])
    await context.flushContextRefresh()
    assert.deepEqual(context.memoryHints('spot quasar').map(h => h.id), ['gamma'], 'cache preserved after failed async refresh')

    failNextAsync = false
    writeFileSync(join(f.root, 'knowledge/facts/delta.md'), '---\nid: delta\ntype: fact\naliases: [nebula]\nstatus: current\n---\nRecovered.\n')
    offset += 15_000
    context.records()
    await context.flushContextRefresh()
    assert.deepEqual(context.memoryHints('see nebula').map(h => h.id), ['delta'], 'recovers cleanly after volume returns')
  } finally {
    Date.now = realNow
  }
})

test('writeContextRecord refreshes synchronously after LIST_TTL expiry so moved records in imported roots are not duplicated', async t => {
  const f = await fixture(t)
  const imported = join(f.home, 'imported-repo')
  mkdirSync(join(imported, 'people'), { recursive: true })
  mkdirSync(join(imported, 'team'), { recursive: true })
  const oldPath = join(imported, 'people/sam.md')
  const newPath = join(imported, 'team/sam.md')
  writeFileSync(oldPath, '---\nid: sam\ntype: person\naliases: [Sam]\nstatus: current\nsources: [event:1]\n---\nInitial.\n')
  f.config.memory.contextRoots = [imported]

  const realNow = Date.now
  let offset = 0
  Date.now = () => realNow() + offset
  try {
    // Prime the cache inside context-store's bundled context module.
    f.store.writeContextRecord({ id: 'sam', type: 'person', aliases: ['Sam'], body: 'First update.', sources: ['event:1'] })
    assert.equal(fs.existsSync(oldPath), true)
    assert.equal(fs.existsSync(newPath), false)

    // External move after LIST_TTL expires (no invalidateContext()).
    renameSync(oldPath, newPath)
    offset += 15_000

    // Updating 'sam' must detect the moved path synchronously instead of recreating oldPath.
    const written = f.store.writeContextRecord({ id: 'sam', type: 'person', aliases: ['Sam'], body: 'Second update.', sources: ['event:2'] })
    assert.equal(written.path, newPath)
    assert.equal(fs.existsSync(oldPath), false, 'old path must not be recreated')
    assert.match(readFileSync(newPath, 'utf8'), /Second update/)
  } finally {
    Date.now = realNow
  }
})

test('a file another process edits and indexes during a scan is never left stale', async t => {
  const f = await restartable(t, { 'a.md': note('a', 'Alpha.'), 'b.md': note('b', 'Bravo.') })
  f.skew.ms = 10_000
  const other = await f.restart()
  let raced = false
  const db = { prepare: sql => f.db.prepare(sql), exec: sql => {
    if (sql.startsWith('BEGIN') && !raced) { raced = true; writeFileSync(f.path('b.md'), note('b', 'Bravo rewritten.')); other.records() }
    return f.db.exec(sql)
  } }
  const mocks = f.mocks['./db']
  f.mocks['./db'] = { ...mocks, getDb: () => db }
  // Its scan saw the old text, and its write lands after the newer one.
  const slow = await f.restart()
  slow.records(); assert.ok(raced)
  slow.invalidateContext()
  assert.equal(slow.contextSearch('rewritten')[0].id, 'b')
  f.mocks['./db'] = mocks
  const next = await f.restart()
  assert.equal(next.contextRead('b').content, 'Bravo rewritten.'); assert.equal(next.contextSearch('rewritten')[0].id, 'b')
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM context_fts').get().n, 2)
})


test('incremental writes update cache and FTS in O(1) without rescanning the tree', async t => {
  const f = await fixture(t)
  let stats = 0, readdirs = 0, counting = false
  const wrappedFs = {
    ...fs,
    statSync(path, ...rest) {
      if (counting && String(path).startsWith(f.root)) stats++
      return fs.statSync(path, ...rest)
    },
    readdirSync(path, ...rest) {
      if (counting && String(path).startsWith(f.root)) readdirs++
      return fs.readdirSync(path, ...rest)
    }
  }
  const sharedMocks = { ...f.mocks, 'node:fs': wrappedFs }
  const context = await loadModule('src/main/context.ts', sharedMocks)
  const store = await loadModule('src/main/context-store.ts', { ...sharedMocks, './context': context })
  await store.initializeContextStore()

  // Seed 40 existing records and prime the cache.
  for (let i = 0; i < 40; i++) {
    store.writeContextRecord({ id: `seed-${i}`, type: 'fact', aliases: [`seed-alias-${i}`], body: `Seed fact ${i}.`, sources: [`event:${i}`] })
  }
  context.invalidateContext()
  const baseCount = context.records().length

  counting = true
  for (let i = 0; i < 10; i++) {
    store.writeContextRecord({ id: `seed-${i}`, type: 'fact', aliases: [`updated-${i}`], body: `Updated tokeninc${i} for seed ${i}.`, sources: [`event:10${i}`] })
  }
  for (let i = 0; i < 5; i++) {
    store.writeContextRecord({ id: `fresh-${i}`, type: 'workstream', aliases: [`ws-${i}`], body: `Active workstream tokenws${i}.`, sources: [`event:20${i}`] })
  }
  // Move a workstream to completed (writes new path + deletes old path).
  store.writeContextRecord({ id: 'fresh-0', type: 'workstream', status: 'historical', aliases: ['ws-0-done'], body: 'Completed workstream tokendone0.', sources: ['event:300'] })
  counting = false

  assert.equal(readdirs, 0, 'incremental writes must not re-walk directories')
  assert.ok(stats < 30, `expected O(W) statSync calls, got ${stats}`)
  assert.equal(context.records().length, baseCount + 5)
  assert.equal(Number(f.db.prepare('SELECT COUNT(*) AS n FROM context_fts').get().n), baseCount + 5)
  assert.equal(context.contextSearch('tokeninc9')[0]?.id, 'seed-9')
  assert.equal(context.contextSearch('tokenws4')[0]?.id, 'fresh-4')
  assert.equal(context.contextSearch('tokendone0', 5, true)[0]?.id, 'fresh-0')
  assert.equal(context.contextSearch('tokenws0', 5, true).length, 0, 'old moved file removed from FTS')
})

test('randomized write/move/snapshot/forget sequence matches a fresh full rescan identically', async t => {
  const f = await fixture(t)
  const context = await loadModule('src/main/context.ts', f.mocks)
  const store = await loadModule('src/main/context-store.ts', { ...f.mocks, './context': context })
  await store.initializeContextStore()

  // Deterministic LCG PRNG so failures are reproducible.
  let seed = 0x5eed1234
  const nextInt = max => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max }
  const types = ['fact', 'preference', 'decision', 'person', 'workstream']
  const activeIds = []
  const forgottenIds = new Set()

  const normalize = recs => recs
    .map(r => ({ id: r.id, type: r.type, aliases: r.aliases, status: r.status, updated: r.updated, created: r.created, expires: r.expires, sources: r.sources, path: r.path, root: r.root, links: r.links, body: r.body }))
    .sort((a, b) => a.path.localeCompare(b.path))

  const assertParity = async step => {
    const fresh = await loadModule('src/main/context.ts', f.mocks)
    assert.deepEqual(normalize(context.records()), normalize(fresh.records()), `records parity at step ${step}`)
    const ftsCount = Number(f.db.prepare('SELECT COUNT(*) AS n FROM context_fts').get().n)
    const stampCount = Number(f.db.prepare('SELECT COUNT(*) AS n FROM context_stamps').get().n)
    assert.equal(ftsCount, fresh.records().length, `FTS count parity at step ${step}`)
    assert.equal(stampCount, fresh.records().length, `stamps count parity at step ${step}`)
  }

  for (let step = 0; step < 50; step++) {
    const op = nextInt(10)
    if (op < 4 || activeIds.length === 0) {
      const id = `rand-${step}`
      const type = types[nextInt(types.length)]
      store.writeContextRecord({ id, type, aliases: [`al-${step}`, `grp-${step % 5}`], body: `Step ${step} body_tok_${step} [[user-profile]].`, sources: [`event:${step}`] })
      activeIds.push(id)
    } else if (op < 7) {
      const id = activeIds[nextInt(activeIds.length)]
      if (!forgottenIds.has(id)) {
        const type = types[nextInt(types.length)]
        const status = type === 'workstream' && nextInt(2) === 0 ? 'historical' : 'current'
        store.writeContextRecord({ id, type, status, aliases: [`al-upd-${step}`], body: `Updated ${id} at step ${step} body_tok_${step}.`, sources: [`event:${step}`] })
      }
    } else if (op === 7) {
      const files = ['PROFILE.md', 'NOW.md', 'TASKS.md']
      store.writeContextSnapshot(files[nextInt(files.length)], `Snapshot step ${step}`, [`event:${step}`])
    } else if (op === 8) {
      const candidate = activeIds.find(id => !forgottenIds.has(id))
      if (candidate) {
        await store.forgetContextRecord(candidate)
        forgottenIds.add(candidate)
      }
    } else {
      // Idempotent no-op write on an existing record.
      const id = activeIds[nextInt(activeIds.length)]
      if (!forgottenIds.has(id)) {
        const cur = context.resolveRecord(id)
        if (cur && cur.type && types.includes(cur.type)) {
          store.writeContextRecord({ id: cur.id, type: cur.type, status: cur.status ?? 'current', aliases: cur.aliases, body: cur.body.trim(), sources: cur.sources })
        }
      }
    }
    if (step % 10 === 9) await assertParity(step)
  }
  await assertParity('final')

  // Verify fuzzy/near-name search still reflects the latest aliases (WeakMap invalidation).
  const liveId = activeIds.find(id => !forgottenIds.has(id))
  store.writeContextRecord({ id: liveId, type: 'person', aliases: ['zephyrion'], body: 'Person note for zephyrion.', sources: ['event:999'] })
  assert.ok(context.contextSearch('zephyrion').some(h => h.id === liveId))
  assert.ok(context.contextSearch('zephyroin').some(h => h.id === liveId), 'nearNames WeakMap sees incrementally added alias')
})

test('ongoing incremental writes do not delay external edit detection past LIST_TTL', async t => {
  const f = await fixture(t)
  const realNow = Date.now
  let offset = 0
  Date.now = () => realNow() + offset
  t.after(() => { Date.now = realNow })

  const context = await loadModule('src/main/context.ts', f.mocks)
  const store = await loadModule('src/main/context-store.ts', { ...f.mocks, './context': context })
  await store.initializeContextStore()

  // Prime full scan at t = 0.
  context.invalidateContext()
  context.records()

  // External file created at t = 4s.
  offset = 4_000
  const extPath = join(f.root, 'knowledge/facts/external-note.md')
  writeFileSync(extPath, '---\nid: external-note\ntype: fact\nstatus: current\n---\n\nExternal tokenextvisible.\n')

  // Continuous in-process writes at t = 5s and t = 8s must NOT reset cache.at.
  offset = 5_000
  store.writeContextRecord({ id: 'inproc-1', type: 'fact', aliases: [], body: 'In-process write inprocone.', sources: ['event:1'] })
  offset = 8_000
  store.writeContextRecord({ id: 'inproc-2', type: 'fact', aliases: [], body: 'In-process write inproctwo.', sources: ['event:2'] })

  // At t = 11s (> LIST_TTL = 10s from initial scan, even though last write was only 3s ago),
  // records() rescans and picks up the external edit.
  offset = 11_000
  assert.equal(context.contextSearch('tokenextvisible')[0]?.id, 'external-note')
  assert.equal(context.contextSearch('inproctwo')[0]?.id, 'inproc-2')
})

test('incremental writes still work when database is unavailable and self-heal when it returns', async t => {
  const f = await fixture(t)
  let dbDown = true
  const mocks = {
    ...f.mocks,
    './db': {
      getDb: () => { if (dbDown) throw new Error('db unavailable'); return f.db },
      kvGet: key => f.kv.get(key),
      kvSet: (key, value) => f.kv.set(key, value),
      listRuns: () => []
    }
  }
  const context = await loadModule('src/main/context.ts', mocks)
  const store = await loadModule('src/main/context-store.ts', { ...mocks, './context': context })
  await store.initializeContextStore()

  store.writeContextRecord({ id: 'offline-rec', type: 'fact', aliases: ['offline'], body: 'Written while DB offline token_off.', sources: ['event:1'] })
  assert.equal(context.contextSearch('token_off')[0]?.id, 'offline-rec')

  // When DB comes back, next write invalidates and subsequent read populates FTS.
  dbDown = false
  store.writeContextRecord({ id: 'online-rec', type: 'fact', aliases: ['online'], body: 'Written after DB returned token_on.', sources: ['event:2'] })
  assert.equal(context.contextSearch('token_off')[0]?.id, 'offline-rec')
  assert.equal(context.contextSearch('token_on')[0]?.id, 'online-rec')
  assert.equal(Number(f.db.prepare('SELECT COUNT(*) AS n FROM context_fts').get().n), context.records().length)
})

test('incremental sync handles relative roots, multi-root precedence, nested roots, and kvSet failure retries', async t => {
  // 1. Multi-root precedence + nested root assignment.
  const f = await fixture(t)
  const root1 = join(f.home, 'root1')
  const root2 = join(f.home, 'root2')
  const nested = join(root1, 'knowledge', 'facts')
  mkdirSync(nested, { recursive: true })
  mkdirSync(join(root2, 'knowledge', 'facts'), { recursive: true })
  writeFileSync(join(root2, 'knowledge', 'facts', 'shared.md'), '---\nid: shared\ntype: fact\nstatus: current\n---\n\nFrom root2.\n')
  f.config.memory.contextRoots = [root1, root2]
  const ctx1 = await loadModule('src/main/context.ts', f.mocks)
  const store1 = await loadModule('src/main/context-store.ts', { ...f.mocks, './context': ctx1 })
  assert.equal(ctx1.resolveRecord('shared')?.root, root2)
  store1.writeContextRecord({ id: 'shared', type: 'fact', aliases: [], body: 'From root1.', sources: ['event:1'] })
  assert.equal(ctx1.resolveRecord('shared')?.root, root1, 'earlier root wins precedence for newly added record')

  // Nested root: a file inside nested root must be assigned to the nested root, not the outer root.
  f.config.memory.contextRoots = [root1, nested]
  ctx1.invalidateContext(); ctx1.records()
  store1.writeContextRecord({ id: 'nested-rec', type: 'fact', aliases: [], body: 'Inside nested root.', sources: ['event:2'] })
  assert.equal(ctx1.resolveRecord('nested-rec')?.root, nested, 'nested root retains ownership')

  // 2. Relative root does not produce duplicate entries on update.
  const relRoot = join(f.home, 'relroot')
  mkdirSync(join(relRoot, 'knowledge', 'facts'), { recursive: true })
  const relFromCwd = await import('node:path').then(p => p.relative(process.cwd(), relRoot))
  f.config.memory.contextRoots = [relFromCwd]
  const ctxRel = await loadModule('src/main/context.ts', f.mocks)
  const storeRel = await loadModule('src/main/context-store.ts', { ...f.mocks, './context': ctxRel })
  storeRel.writeContextRecord({ id: 'rel-note', type: 'fact', aliases: [], body: 'Version 1 relv1.', sources: ['event:1'] })
  ctxRel.invalidateContext(); ctxRel.records()
  storeRel.writeContextRecord({ id: 'rel-note', type: 'fact', aliases: [], body: 'Version 2 relv2.', sources: ['event:2'] })
  assert.equal(ctxRel.records().filter(r => r.id === 'rel-note').length, 1, 'relative root update must not duplicate record')
  assert.equal(ctxRel.contextSearch('relv1').length, 0)
  assert.equal(ctxRel.contextSearch('relv2')[0]?.id, 'rel-note')

  // 3. kvSet failure in markDirty must not poison in-memory pending set on retry.
  const f3 = await fixture(t)
  let failKv = false
  const mocks3 = {
    ...f3.mocks,
    './db': {
      ...f3.mocks['./db'],
      kvSet: (key, value) => {
        if (failKv && key.endsWith(':dirty')) throw new Error('transient kvSet error')
        f3.kv.set(key, value)
      }
    }
  }
  const ctx3 = await loadModule('src/main/context.ts', mocks3)
  const store3 = await loadModule('src/main/context-store.ts', { ...mocks3, './context': ctx3 })
  await store3.initializeContextStore()
  failKv = true
  assert.throws(() => store3.writeContextRecord({ id: 'retry-note', type: 'fact', aliases: [], body: 'Retry test.', sources: ['event:1'] }), /transient kvSet error/)
  failKv = false
  store3.writeContextRecord({ id: 'retry-note', type: 'fact', aliases: [], body: 'Retry test.', sources: ['event:1'] })
  assert.ok(f3.kv.get(`context:${f3.root}:dirty`)?.includes('knowledge/facts/retry-note.md'), 'retried write persists dirty path to kv')
})

test('initializeContextStore skips full tree scan on clean warm boot and after clean commits', async t => {
  const f = await fixture(t)
  await f.store.initializeContextStore()
  f.store.writeContextRecord({ id: 'alice', type: 'person', aliases: ['ali'], body: 'Friend.', sources: ['event:1'] })
  await f.store.commitContext('Add alice')

  let readdirs = 0, reads = 0
  const countingMocks = {
    ...f.mocks,
    'node:fs': {
      ...fs,
      readdirSync: (...args) => { readdirs++; return fs.readdirSync(...args) },
      readFileSync: (...args) => { reads++; return fs.readFileSync(...args) }
    }
  }
  const restarted = await loadModule('src/main/context-store.ts', countingMocks)
  await restarted.initializeContextStore()
  assert.equal(readdirs, 0, 'clean warm boot after commit does not walk directories')
  assert.equal(reads, 0, 'clean warm boot does not read record or index files')
})

test('initializeContextStore falls back to full scan on dirty paths, offline edits, USER.md, missing files, and day rollover', async t => {
  const f = await fixture(t)
  rmSync(join(f.memories, 'USER.md'))
  await f.store.initializeContextStore()

  // 1. Offline file addition updates directory mtime and rebuilds index.md.
  await new Promise(resolve => setTimeout(resolve, 20))
  writeFileSync(join(f.root, 'knowledge/facts/offline-note.md'), note('offline-note', 'Added while off.'))
  const afterAdd = await loadModule('src/main/context-store.ts', f.mocks)
  await afterAdd.initializeContextStore()
  assert.match(readFileSync(join(f.root, 'index.md'), 'utf8'), /\[\[offline-note\]\]/)

  // 2. Crash recovery: dirty path left in kv triggers full recovery and commit.
  writeFileSync(join(f.root, 'knowledge/facts/crashed.md'), note('crashed', 'Uncommitted before crash.'))
  f.kv.set(`context:${f.root}:dirty`, ['knowledge/facts/crashed.md'])
  const afterCrash = await loadModule('src/main/context-store.ts', f.mocks)
  await afterCrash.initializeContextStore()
  assert.equal(f.kv.get(`context:${f.root}:dirty`), null)
  assert.match(f.git('show', 'HEAD:knowledge/facts/crashed.md'), /Uncommitted before crash/)

  // 3. Legacy USER.md created while Jarvis was running (even before a memory commit) is still imported on next boot.
  await new Promise(resolve => setTimeout(resolve, 20))
  writeFileSync(join(f.memories, 'USER.md'), 'Lives in Austin; stated 2026-09-20.')
  afterCrash.writeContextRecord({ id: 'mid-session', type: 'fact', aliases: [], body: 'Committed after USER.md appeared.', sources: ['event:2'] })
  await afterCrash.commitContext('Commit after USER.md appeared')
  const afterLegacy = await loadModule('src/main/context-store.ts', f.mocks)
  await afterLegacy.initializeContextStore()
  assert.match(readFileSync(join(f.root, 'knowledge/facts/user-profile.md'), 'utf8'), /Lives in Austin/)

  // 4. Deleted snapshot and corrupted bootStamp each force full init.
  rmSync(join(f.root, 'NOW.md'))
  const afterMissing = await loadModule('src/main/context-store.ts', f.mocks)
  await afterMissing.initializeContextStore()
  assert.ok(readFileSync(join(f.root, 'NOW.md'), 'utf8').includes('# NOW'))

  // 5. Day rollover invalidates bootStamp so newly expired records update in index.md.
  const stampKey = `context:${f.root}:bootStamp`
  const savedStamp = f.kv.get(stampKey)
  assert.ok(savedStamp)
  f.kv.set(stampKey, { ...savedStamp, day: '2020-01-01' })
  let rolledReaddirs = 0
  const afterRollover = await loadModule('src/main/context-store.ts', {
    ...f.mocks,
    'node:fs': { ...fs, readdirSync: (...args) => { rolledReaddirs++; return fs.readdirSync(...args) } }
  })
  await afterRollover.initializeContextStore()
  assert.ok(rolledReaddirs > 0, 'day rollover triggers full index refresh')
  assert.equal(f.kv.get(stampKey).day, new Date().toISOString().slice(0, 10))
})

test('memoryMap memoizes per records snapshot, respects maxChars, and invalidates on writes and expiry', async t => {
  const f = await fixture(t)
  await f.store.initializeContextStore()
  f.store.writeContextRecord({ id: 'sam', type: 'person', aliases: [], body: 'Friend.', sources: ['event:1'] })
  f.store.writeContextRecord({ id: 'acme', type: 'organization', aliases: [], body: 'Company.', sources: ['event:1'] })
  const soon = new Date(Date.now() + 60).toISOString()
  f.store.writeContextRecord({ id: 'temp-task', type: 'workstream', aliases: [], body: 'Short-lived.', sources: ['event:1'], expires: soon })
  f.context.invalidateContext()

  const first1000 = f.context.memoryMap(1000)
  assert.match(first1000, /people \(1\): sam/)
  assert.match(first1000, /orgs \(1\): acme/)
  assert.match(first1000, /workstreams \(1\): temp-task/)
  assert.equal(f.context.memoryMap(1000), first1000)
  const small = f.context.memoryMap(120)
  assert.ok(small.length <= 120)
  assert.equal(f.context.memoryMap(0), '')

  // After expiry passes on the same records() array reference, temp-task drops out.
  await new Promise(resolve => setTimeout(resolve, 90))
  const afterExpiry = f.context.memoryMap(1000)
  assert.doesNotMatch(afterExpiry, /temp-task/)
  assert.match(afterExpiry, /people \(1\): sam/)

  // After a new write + invalidateContext, the new record appears.
  f.store.writeContextRecord({ id: 'tea', type: 'preference', aliases: [], body: 'Likes green tea.', sources: ['event:2'] })
  f.context.invalidateContext()
  const afterWrite = f.context.memoryMap(1000)
  assert.match(afterWrite, /preferences \(1\): tea/)
})

test('concurrent commits serialize per repo without interleaving or losing mid-commit writes', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  f.store.writeContextRecord({ id: 'first', type: 'fact', aliases: [], body: 'First fact.', sources: ['event:1'] })
  const c1 = f.store.commitContext('Commit first')
  // Yield one tick so c1 enters its async git subprocesses before the second write arrives.
  await new Promise(resolve => setImmediate(resolve))
  f.store.writeContextRecord({ id: 'second', type: 'fact', aliases: [], body: 'Second fact.', sources: ['event:2'] })
  const c2 = f.store.commitContext('Commit second')
  const h = f.store.contextHistory('first')
  const [r1, r2, hist] = await Promise.all([c1, c2, h])
  assert.equal(r1.committed, true)
  assert.equal(r2.committed, true)
  assert.notEqual(r1.commit, r2.commit)
  assert.match(hist.history, /Commit first/)
  assert.equal(f.git('status', '--porcelain'), '')
  assert.match(f.git('show', 'HEAD:knowledge/facts/second.md'), /Second fact/)
})

test('stale index.lock from a crashed commit is cleared automatically, while a fresh lock is preserved', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const lockPath = join(f.root, '.git', 'index.lock')
  // Simulate a stale lock left behind by a crash > 30s ago.
  writeFileSync(lockPath, '')
  const stale = new Date(Date.now() - 60_000)
  utimesSync(lockPath, stale, stale)
  f.store.writeContextRecord({ id: 'after-crash', type: 'fact', aliases: [], body: 'Recovered.', sources: ['event:1'] })
  assert.equal((await f.store.commitContext('Recover after stale lock')).committed, true)
  assert.equal(fs.existsSync(lockPath), false)

  // A fresh lock (< 30s) could belong to an external git process and must not be silently removed.
  writeFileSync(lockPath, '')
  f.store.writeContextRecord({ id: 'during-external', type: 'fact', aliases: [], body: 'Blocked.', sources: ['event:2'] })
  await assert.rejects(() => f.store.commitContext('Blocked by fresh lock'), /index\.lock/)
  assert.equal(fs.existsSync(lockPath), true)
  rmSync(lockPath, { force: true })
  // Queue must remain healthy after the error so the retry commits cleanly.
  assert.equal((await f.store.commitContext('Retry after lock released')).committed, true)
  assert.equal(f.git('status', '--porcelain'), '')
})

test('git timeout and missing binary reject cleanly, clean up owned index.lock, and do not wedge the queue', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  const realCp = await import('node:child_process')
  let mode = 'timeout'
  const lockPath = join(f.root, '.git', 'index.lock')
  const mockedStore = await loadModule('src/main/context-store.ts', {
    ...f.mocks,
    'node:child_process': {
      ...realCp,
      execFile(file, args, opts, cb) {
        if (mode === 'timeout' && args.includes('add')) {
          writeFileSync(lockPath, '')
          const err = Object.assign(new Error('Command timed out'), { killed: true, signal: 'SIGKILL', code: 'ETIMEDOUT' })
          return cb(err, '', '')
        }
        if (mode === 'missing') {
          const err = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })
          return cb(err, '', '')
        }
        return realCp.execFile(file, args, opts, cb)
      }
    }
  })

  mockedStore.writeContextRecord({ id: 'resilient', type: 'fact', aliases: [], body: 'Survives timeout.', sources: ['event:1'] })
  await assert.rejects(() => mockedStore.commitContext('Timed out commit'), /timed out/)
  assert.equal(fs.existsSync(lockPath), false, 'owned index.lock created during timed-out git is cleaned up')

  mode = 'missing'
  await assert.rejects(() => mockedStore.commitContext('Missing git'), /ENOENT/)

  // Next commit after recovery succeeds using the preserved dirty set.
  mode = 'normal'
  const ok = await mockedStore.commitContext('Recovered commit')
  assert.equal(ok.committed, true)
  assert.match(f.git('show', 'HEAD:knowledge/facts/resilient.md'), /Survives timeout/)
  assert.equal(f.git('status', '--porcelain'), '')
})

test('initializeContextStore aborts bootstrap if writable root switches during async git init', async t => {
  const f = await fixture(t)
  const imported = join(f.home, 'imported-repo')
  mkdirSync(join(imported, 'knowledge/facts'), { recursive: true })
  writeFileSync(join(imported, 'knowledge/facts/user-profile.md'), '---\nid: user-profile\ntype: profile\nstatus: current\n---\n\nOriginal imported profile.\n')
  const realCp = await import('node:child_process')
  const mockedStore = await loadModule('src/main/context-store.ts', {
    ...f.mocks,
    'node:child_process': {
      ...realCp,
      execFile(file, args, opts, cb) {
        if (args.includes('init')) f.config.memory.contextRoots = [imported]
        return realCp.execFile(file, args, opts, cb)
      }
    }
  })
  await mockedStore.initializeContextStore()
  assert.match(readFileSync(join(imported, 'knowledge/facts/user-profile.md'), 'utf8'), /Original imported profile/)
})

test('read-only git timeout in contextHistory does not remove a foreign index.lock', async t => {
  const f = await fixture(t); await f.store.initializeContextStore()
  f.store.writeContextRecord({ id: 'note', type: 'fact', aliases: [], body: 'Body.', sources: ['event:1'] })
  await f.store.commitContext('Add note')
  const lockPath = join(f.root, '.git', 'index.lock')
  const realCp = await import('node:child_process')
  const mockedStore = await loadModule('src/main/context-store.ts', {
    ...f.mocks,
    'node:child_process': {
      ...realCp,
      execFile(file, args, opts, cb) {
        if (args.includes('log')) {
          writeFileSync(lockPath, 'foreign')
          const err = Object.assign(new Error('Command timed out'), { killed: true, signal: 'SIGKILL', code: 'ETIMEDOUT' })
          return cb(err, '', '')
        }
        return realCp.execFile(file, args, opts, cb)
      }
    }
  })
  await assert.rejects(() => mockedStore.contextHistory('note'), /timed out/)
  assert.equal(fs.existsSync(lockPath), true, 'foreign index.lock must be preserved when read-only git times out')
  rmSync(lockPath, { force: true })
})
