import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { loadModule } from './load-module.mjs'

async function config(root) {
  const paths = Object.fromEntries(['config', 'safeguards', 'schedules', 'mcp', 'soul', 'memories', 'skills'].map(name => [name, join(root, name)])); paths.home = root
  return (await loadModule('src/main/config.ts', { './paths': { paths, migratedFromLegacy: false }, './db': { audit() {} } })).configSchema
}

test('compact defaults migrate the exact old defaults, preserve custom settings and support disabling snapshots', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-budget-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const schema = await config(root)
  const legacy = { inject: [{ file: 'PROFILE.md', maxChars: 18000 }, { file: 'NOW.md', maxChars: 8000 }, { file: 'TASKS.md', maxChars: 8000 }, { file: 'index.md', maxChars: 10000 }], recap: { enabled: false, maxTurns: 10, maxChars: 12000 } }
  const updated = schema.parse({ memory: legacy }).memory
  assert.equal(updated.inject.reduce((sum, entry) => sum + entry.maxChars, 0), 3600)
  assert.equal(updated.recap.maxChars, 2400); assert.equal(updated.recap.enabled, false)
  assert.deepEqual(updated.startupFiles, ['MEMORY.md'])
  const custom = schema.parse({ memory: { inject: [{ file: 'CUSTOM.md', maxChars: 500 }], recap: { maxTurns: 2, maxChars: 700 }, durableMaxChars: 0 } }).memory
  assert.deepEqual(custom.inject, [{ file: 'CUSTOM.md', maxChars: 500 }]); assert.equal(custom.recap.maxChars, 700); assert.equal(custom.durableMaxChars, 0)
})

test('startup excludes arbitrary memory files, bounds native/durable excerpts, preserves identity, and keeps full sources readable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-context-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const schema = await config(root), cfg = schema.parse({ memory: { contextRoots: [join(root, 'context')], startupInstructions: 'Explicit user startup rule' } })
  mkdirSync(cfg.memory.memoriesDir, { recursive: true }); mkdirSync(cfg.memory.contextRoots[0])
  writeFileSync(cfg.memory.soulFile, 'Identity rules must survive unchanged.')
  writeFileSync(join(cfg.memory.memoriesDir, 'USER.md'), 'U'.repeat(4000))
  writeFileSync(join(cfg.memory.memoriesDir, 'MEMORY.md'), 'M'.repeat(4000))
  writeFileSync(join(cfg.memory.memoriesDir, 'other.md'), 'NEVER_AUTO_LOAD_THIS '.repeat(10000))
  for (const name of ['PROFILE.md', 'NOW.md', 'TASKS.md', 'index.md']) writeFileSync(join(cfg.memory.contextRoots[0], name), `# ${name}\n` + 'detail '.repeat(4000))
  const context = await loadModule('src/main/context.ts', { './config': { cfg: () => cfg }, './rsi-metrics': { recordRsiMetric() {} }, './paths': { expandHome: x => x }, './db': { getDb() {}, listEvents() {}, kvGet: () => null, kvSet() {}, listRuns: ({ conversationKey }) => conversationKey === 'verify-stable' ? [{ id: 'prior', prompt: 'Previous request', result: 'Previous reply', status: 'succeeded', createdAt: 1740000000000 }] : [] } })
  const memory = await loadModule('src/main/memory.ts', { './config': { cfg: () => cfg }, './paths': { expandHome: x => x, paths: { home: root } }, './skills': { skillsIndex: () => '' }, './context': context })
  const text = memory.buildContext()
  assert.doesNotMatch(text, /NEVER_AUTO_LOAD_THIS|# index\.md/)
  assert.match(text, /Identity rules must survive unchanged/); assert.match(text, /Explicit user startup rule/)
  assert.match(text, /tell them immediately what is waiting before yielding/)
  assert.match(text, /do not block the turn waiting for human-help completion/)
  assert.ok(memory.startupMemoryFiles().reduce((n, file) => n + file.content.length, 0) <= 3600)
  assert.ok(context.injectedSnapshot().reduce((n, file) => n + file.chars, 0) <= 3600)
  let now = 1740000000000
  const date = t.mock.method(Date, 'now', () => now)
  const cold = memory.buildContext({ conversationKey: 'verify-stable' })
  assert.match(cold, /Previous reply/)
  assert.match(cold, /### NOW\.md \(updated \d{4}-\d{2}-\d{2}\)/)
  now += 60_000
  assert.equal(memory.buildContext({ conversationKey: 'verify-stable' }), cold)
  // Crossing midnight / 24h / 30d with no disk changes must keep snapshot and refreshContextMemory stable.
  now += 86_400_000
  assert.equal(memory.buildContext({ conversationKey: 'verify-stable' }), cold)
  assert.equal(memory.refreshContextMemory(cold).update, '')
  now += 30 * 86_400_000
  assert.equal(memory.buildContext({ conversationKey: 'verify-stable' }), cold)
  assert.equal(memory.refreshContextMemory(cold).update, '')
  date.mock.restore()
  assert.ok(text.length < 11000, `actual startup chars: ${text.length}`)
  assert.ok(memory.searchMemoryFiles('NEVER_AUTO_LOAD_THIS').length)
  assert.equal(memory.readMemoryFile('other.md').content.length, 4000)
  const first = context.contextRead('index')
  assert.equal(first.content.length, 4000); assert.equal(first.nextOffset, 4000)
  assert.ok(first.totalChars > 10000)
  assert.equal(readFileSync(join(cfg.memory.memoriesDir, 'USER.md'), 'utf8').length, 4000, 'source files untouched')
  const unchanged = memory.refreshContextMemory(text)
  assert.equal(unchanged.context, text); assert.equal(unchanged.update, '')
  writeFileSync(cfg.memory.soulFile, 'Use the Mini identity and run the matching closeout skill.')
  const identity = memory.refreshContextMemory(text)
  assert.match(identity.update, /Use the Mini identity and run the matching closeout skill/)
  assert.doesNotMatch(identity.context, /Identity rules must survive unchanged/)
  assert.match(identity.context, /Explicit user startup rule/)
  assert.equal(memory.refreshContextMemory(identity.context).update, '')
  writeFileSync(cfg.memory.soulFile, 'Identity rules must survive unchanged.')

  writeFileSync(join(cfg.memory.contextRoots[0], 'NOW.md'), '# NOW\n\n## Priorities\nLaunch completed; next priority is onboarding.')
  const refreshed = memory.refreshContextMemory(text)
  assert.match(refreshed.update, /Launch completed; next priority is onboarding/)
  assert.match(refreshed.context, /Explicit user startup rule/)
  assert.equal(memory.refreshContextMemory(refreshed.context).update, '', 'unchanged memory does not repeat on every turn')
  const recap = `${text}\n\n## Compaction recap\nKeep this conversation.`
  assert.match(memory.refreshContextMemory(recap).context, /## Compaction recap\nKeep this conversation\.$/)
  const later = `${text}\n\n## Future harness section\nMust survive.`
  assert.match(memory.refreshContextMemory(later).context, /## Future harness section\nMust survive\.$/)
  writeFileSync(cfg.memory.soulFile, '   ')
  assert.equal(memory.soul(), memory.DEFAULT_SOUL)
  rmSync(cfg.memory.soulFile)
  assert.equal(memory.soul(), memory.DEFAULT_SOUL)
  cfg.memory.durableMaxChars = 0; assert.deepEqual(context.injectedSnapshot(), [])
})

test('config watcher reloads an external edit immediately after a self-write and ignores unchanged content', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-watch-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = Object.fromEntries(['config', 'safeguards', 'schedules', 'mcp', 'soul', 'memories', 'skills'].map(name => [name, join(root, name)])); paths.home = root
  const bus = new EventEmitter(), changes = []
  bus.on('config:changed', kind => changes.push(kind))
  let event
  const config = await loadModule('src/main/config.ts', {
    'node:fs': { ...fs, watch: (_path, callback) => { event = callback; return { close() {}, on() {} } } },
    './paths': { paths, migratedFromLegacy: false }, './db': { audit() {} }, './bus': { bus }
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const file = config.files.config
  file.load(); file.watch(); file.write({ ...file.value, timezone: 'UTC' })
  changes.length = 0
  event('rename', 'config'); t.mock.timers.tick(201)
  assert.deepEqual(changes, [], 'self-write events do not re-emit unchanged config')
  writeFileSync(paths.config, JSON.stringify({ ...file.value, timezone: 'Europe/London' }))
  event('rename', 'config'); t.mock.timers.tick(201)
  assert.equal(file.value.timezone, 'Europe/London')
  assert.deepEqual(changes, ['config'])
})

test('recap is stable with unchanged inputs, bounded, and disabled by zero turns', async t => {
  const cfg = { memory: { recap: { enabled: true, maxTurns: 4, maxChars: 2400 } } }
  const tasks = Array.from({ length: 8 }, (_, i) => ({ id: `${i}`, prompt: `request-${i} ` + 'x'.repeat(1000), result: `answer-${i} ` + 'y'.repeat(1000), status: 'succeeded', createdAt: Date.now(), finishedAt: Date.now() }))
  const context = await loadModule('src/main/context.ts', { './config': { cfg: () => cfg }, './db': { getDb() {}, listEvents() {}, kvGet: () => null, kvSet() {}, listRuns: ({ limit }) => tasks.slice(0, limit) } })
  const recap = context.compactionRecap('chat')
  assert.match(recap, /^## Compaction recap\nThis is an index.*Newer messages win.*memory_search/)
  assert.doesNotMatch(recap, /request-4|answer-4/)
  assert.ok(recap.length < 2700)
  const later = Date.now() + 60_000
  t.mock.method(Date, 'now', () => later)
  assert.equal(context.compactionRecap('chat'), recap)
  cfg.memory.recap.maxTurns = 0; assert.equal(context.compactionRecap('chat'), '')
})

test('short skill cores, aliases, local reference search, pagination, pinning and path boundaries', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-skill-reference-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const s = await loadModule('src/main/skills.ts', { './config': { cfg: () => ({ skillsDir: root }) }, './paths': { expandHome: x => x } })
  const body = '---\nname: deployment\ndescription: Release applications\naliases: [ship, publish]\n---\n\n1. Select the target.\n2. Read the matching reference.'
  const skill = s.saveSkill('deployment', body, true, 'operations')
  assert.equal(skill.dir, join(root, 'operations', 'deployment'))
  s.writeSkillReference('deployment', 'references/azure.md', 'Azure Kubernetes rate-limit mitigation.\n' + 'recipe '.repeat(1000), true)
  assert.equal(s.searchSkills('ship')[0].name, 'deployment')
  assert.equal(s.searchSkills('Kubernetes mitigation')[0].matchedFile, 'references/azure.md')
  assert.doesNotMatch(s.skillHints('Kubernetes mitigation').text, /rate-limit mitigation/)
  const page = s.readSkillPage('deployment', 0, 4000, 'references/azure.md')
  assert.equal(page.content.length, 4000); assert.equal(page.nextOffset, 4000)
  assert.equal(s.readSkillPage('deployment', page.nextOffset, 4000, 'references/azure.md').nextOffset, null)
  assert.equal(s.readSkillPage('deployment').references[0].file, 'references/azure.md')
  assert.throws(() => s.writeSkillReference('deployment', 'references/../../outside.md', 'no'), /Markdown path/)
  const outside = join(root, 'outside'); mkdirSync(outside); symlinkSync(outside, join(skill.dir, 'references', 'escape'))
  assert.throws(() => s.writeSkillReference('deployment', 'references/escape/secret.md', 'no'), /escapes/)
  assert.throws(() => s.saveSkill('huge', '---\nname: huge\ndescription: Large\n---\n' + 'x'.repeat(7000), true), /6,000/)
  const unicodeCore = '---\nname: unicode\ndescription: Unicode procedure\n---\n' + '😀'.repeat(2990)
  assert.equal([...unicodeCore].length, 2990 + [...'---\nname: unicode\ndescription: Unicode procedure\n---\n'].length)
  assert.doesNotThrow(() => s.saveSkill('unicode', unicodeCore, true))
  s.saveSkill('deployment', body.replace('aliases:', 'pinned: true\naliases:'))
  assert.throws(() => s.writeSkillReference('deployment', 'references/azure.md', 'change', true), /Pinned/)
})

test('unchanged skill pages deduplicate within a session but reload, changed content and other sessions work', async () => {
  const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE skill_pages (key TEXT PRIMARY KEY, hash TEXT NOT NULL, ts INTEGER NOT NULL)')
  const s = await loadModule('src/main/skill-usage.ts', { './db': { getDb: () => db } })
  const page = ['session-a', 'deploy', 'SKILL.md', 0, 4000, 'procedure']
  assert.equal(s.skillPageSeen(...page), false); assert.equal(s.skillPageSeen(...page), true)
  assert.equal(s.skillPageSeen(...page, true), false)
  assert.equal(s.skillPageSeen('session-b', ...page.slice(1)), false)
  assert.equal(s.skillPageSeen(...page.slice(0, -1), 'updated'), false)
  assert.equal(s.skillPageSeen('session-a', 'deploy', 'SKILL.md', 4000, 4000, 'second page'), false)
  db.close()
})

test('shipped memory prompts upgrade in place so nightly jobs keep memory-run permissions; edited prompts are left alone', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-schedules-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = Object.fromEntries(['config', 'safeguards', 'schedules', 'mcp', 'soul', 'memories', 'skills'].map(name => [name, join(root, name)])); paths.home = root
  const config = await loadModule('src/main/config.ts', { './paths': { paths, migratedFromLegacy: false }, './db': { audit() {} } })
  const retired = JSON.parse(readFileSync('tests/fixtures/retired-memory-prompts.json', 'utf8'))
  const custom = { id: 'memory-review', name: 'Review', cron: '0 1 * * 0', enabled: false, source: 'default', prompt: retired['memory-review'] + ' Also check birthdays.' }
  const old = { id: 'memory-ingest', name: 'Reconcile', cron: '0 2 * * *', enabled: true, source: 'default', prompt: retired['memory-ingest'] }
  const [ingest, review] = config.migrateMemorySchedules([old, custom])
  assert.equal(ingest.prompt, config.MEMORY_INGEST_PROMPT); assert.equal(ingest.cron, '0 2 * * *', 'user timing is kept')
  assert.equal(review, custom, 'an edited prompt is not overwritten')
  const current = config.migrateMemorySchedules([ingest])
  assert.equal(current[0], ingest); assert.equal(current.length, 2, 'the missing review job is added')
})


test('pre-graph overnight prompts migrate without changing timing, delivery, model or paused state', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-overnight-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = Object.fromEntries(['config', 'safeguards', 'schedules', 'mcp', 'soul', 'memories', 'skills'].map(name => [name, join(root, name)])); paths.home = root
  const config = await loadModule('src/main/config.ts', { './paths': { paths, migratedFromLegacy: false }, './db': { audit() {} } })
  for (const [id, enabled, pendingEnable] of [['context-cleanup', true, false], ['context-review', false, true]]) {
    const legacy = { id, source: 'hermes', enabled, pendingEnable, prompt: 'Imported Hermes prompt' }
    const migrated = config.migrateMemorySchedules([legacy])
    assert.deepEqual(migrated[0], { ...legacy, enabled: false, pendingEnable: false })
    assert.equal(config.migrateMemorySchedules(migrated)[0], migrated[0])
    const custom = { ...legacy, source: 'custom' }
    assert.equal(config.migrateMemorySchedules([custom])[0], custom)
  }
  const shipped = JSON.parse(readFileSync('tests/fixtures/pre-graph-memory-prompts.json', 'utf8'))
  const schedules = Object.entries(shipped).map(([id, prompt]) => ({ id, prompt, name: id, source: 'default', enabled: false, cron: '0 2 * * *', timezone: 'America/New_York', provider: 'codex', model: 'gpt-5', deliver: { gateway: 'slack', target: 'C123' } }))
  const expected = [config.MEMORY_INGEST_PROMPT, config.MEMORY_REVIEW_PROMPT]
  const migrated = config.migrateMemorySchedules(schedules)
  for (let i = 0; i < schedules.length; i++) assert.deepEqual(migrated[i], { ...schedules[i], prompt: expected[i] })
  assert.deepEqual(config.migrateMemorySchedules(migrated), migrated, 'migration is idempotent')
  for (const schedule of schedules) {
    const custom = { ...schedule, prompt: schedule.prompt + ' Keep my own review order.' }
    assert.equal(config.migrateMemorySchedules([custom])[0], custom, 'custom instructions survive')
    const imported = { ...schedule, source: 'imported' }
    assert.equal(config.migrateMemorySchedules([imported])[0], imported, 'non-default jobs survive')
  }
})

test('compactionRecap honors an explicit recap config independent of memory.recap', async () => {
  const cfg = { memory: { recap: { enabled: false, maxTurns: 0, maxChars: 0 } } }
  const tasks = Array.from({ length: 8 }, (_, i) => ({ id: `${i}`, prompt: `request-${i} ` + 'x'.repeat(1000), result: `answer-${i} ` + 'y'.repeat(1000), status: 'succeeded', createdAt: Date.now(), finishedAt: Date.now() }))
  const context = await loadModule('src/main/context.ts', { './config': { cfg: () => cfg }, './db': { getDb() {}, listEvents() {}, kvGet: () => null, kvSet() {}, listRuns: ({ limit }) => tasks.slice(0, limit) } })
  assert.equal(context.compactionRecap('chat'), '', 'memory.recap off suppresses the default recap')
  const recap = context.compactionRecap('chat', undefined, 1, null, { enabled: true, maxTurns: 2, maxChars: 2400 })
  assert.match(recap, /^## Compaction recap/)
  assert.doesNotMatch(recap, /request-5|answer-5/, 'the explicit maxTurns bounds the recap')
  assert.equal(context.compactionRecap('chat', undefined, 1, null, { enabled: false, maxTurns: 4, maxChars: 2400 }), '', 'the daily recap can be disabled alone')
})

test('daily recap defaults survive missing memory files and an independently disabled normal recap', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-daily-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const schema = await config(root)
  const settings = schema.parse({ memory: { recap: { enabled: false } } })
  assert.deepEqual(settings.dailyLunaRecap, { enabled: true, maxTurns: 4, maxChars: 2400 })
  assert.deepEqual(schema.parse({ dailyLunaRecap: { enabled: false } }).dailyLunaRecap,
    { enabled: false, maxTurns: 4, maxChars: 2400 })
  const { buildContext } = await loadModule('src/main/memory.ts', {
    './config': { cfg: () => settings },
    './paths': { paths: { home: root }, expandHome: s => s },
    './skills': { skillsIndex: () => '' },
    './db': { kvSet() {}, kvGet: () => null, listRuns: () => [{ status: 'succeeded', id: 'previous', prompt: 'yesterday-marker', createdAt: 1234 }] }
  })
  assert.doesNotMatch(buildContext({ conversationKey: 'a' }), /yesterday-marker/)
  assert.match(buildContext({ conversationKey: 'a', recap: settings.dailyLunaRecap }), /yesterday-marker/)
})
