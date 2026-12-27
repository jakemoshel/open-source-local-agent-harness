import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadModule } from './load-module.mjs'

const policy = await loadModule('src/main/learning-policy.ts')
const run = (id, patch = {}) => ({ id, conversationKey: 'chat:alex', prompt: 'Deploy the application', result: 'verified', status: 'succeeded', provider: 'codex', cwd: '/tmp', trigger: 'ui', ...patch })
const calls = n => Array.from({ length: n }, (_, i) => ({ type: 'tool_call', data: { name: 'shell', input: { command: `step ${i}` } } }))

test('review digest retains successful evidence and stays bounded; review cannot execute procedures', () => {
  const evidence = [...calls(5), { type: 'tool_result', data: { isError: false, output: 'deploy --target staging succeeded' } }]
  assert.match(policy.learningDigest(run('1'), evidence), /deploy --target staging succeeded/)
  assert.ok(policy.learningDigest(run('1', { prompt: 'x'.repeat(50_000) }), calls(100)).length <= 9000)
  assert.equal(policy.reviewToolAllowed('Bash', { command: 'anything' }), false)
  assert.equal(policy.reviewToolAllowed('mcp__harness__harness_call', { op: 'gateways_send' }), false)
  assert.equal(policy.reviewToolAllowed('mcp__harness__harness_call', { op: 'skills_patch' }), true)
})

test('review evidence preserves early failures and corrections across long successful tasks', () => {
  const evidence = [
    { type: 'user', data: { text: 'I meant the default model, not the fallback', steering: true } },
    { type: 'tool_call', data: { name: 'shell', input: { command: 'query wrong database' } } },
    { type: 'tool_result', data: { isError: true, output: 'no such table: kv' } },
    ...calls(100),
    { type: 'tool_result', data: { isError: false, output: 'all tests passed' } }
  ]
  const digest = policy.learningDigest(run('review-evidence'), evidence)
  assert.match(digest, /review-evidence/)
  assert.match(digest, /no such table: kv/)
  assert.match(digest, /I meant the default model/)
  assert.match(digest, /all tests passed/)
  assert.ok(digest.length <= 9000)
})

async function learningHarness(learningConfig = {}) {
  let active = false, recent = true, reject = false
  const bus = new EventEmitter(), stores = new Map(), tasks = new Map(), events = new Map(), activity = new Map(), started = []
  const config = { timezone: 'America/New_York', learning: { reflect: true, curate: false, skillNudgeInterval: 10, ...learningConfig } }
  const kv = () => stores
  const api = await loadModule('src/main/learning.ts', {
    './bus': { bus }, './config': { cfg: () => config },
    './db': { getDb: () => ({ prepare: sql => ({ get: () => sql.includes('title LIKE') ? active : recent, all: () => [...stores.keys()].filter(key => key.startsWith('learning:hermes-review:')).map(key => ({ key })) }) }), getRun: id => tasks.get(id), listEvents: id => events.get(id) ?? [], kvGet: k => structuredClone(kv().get(k) ?? null), kvSet: (k, v) => v === null ? kv().delete(k) : kv().set(k, structuredClone(v)) },
    './skill-usage': { runSkillActivity: id => activity.get(id) ?? { loaded: false, saved: false }, evaluateSkills: () => [] },
    './memory': { listMemoryFiles: () => [] }, './faults': { recordFault: () => null },
    './rsi': { rsiModel: () => ({ provider: 'codex', model: 'test-rsi' }), assessmentInstructions: 'Classify implementation scope' },
    './runs': { startRun: input => { if (reject) throw Error('maintenance'); const id = `review-${started.length + 1}`; started.push({ id, ...input }); return { id } } }
  })
  api.startLearning()
  return { api, bus, started, stores, tasks, config, setActive: v => { active = v }, setRecent: v => { recent = v }, setReject: v => { reject = v }, finish(id, ev = calls(12), patch = {}, kind = 'task', saved = false) { const r = run(id, patch); tasks.set(id, r); events.set(id, ev); activity.set(id, { loaded: false, saved }); bus.emit('run:finished', r, kind) } }
}

const frictionRound = () => [
  { type: 'tool_call', data: { name: 'shell', input: { command: 'npm test' } } },
  { type: 'tool_result', data: { isError: true, output: 'exit 1' } }
]

test('one completed ten-round task with friction immediately starts the Hermes skill and harness review; legacy threshold 0 matches clean tasks', async () => {
  const h = await learningHarness()
  const cleanRounds = Array.from({ length: 10 }, () => [
    { type: 'tool_call', data: {} }, { type: 'tool_result', data: { isError: false } }
  ]).flat()
  h.finish('clean-task', cleanRounds)
  assert.equal(h.started.length, 0, 'clean tasks queue for daily batch instead of spawning immediately')
  assert.deepEqual(h.stores.get('learning:clean-batch')?.pending, ['clean-task'])

  const frictionRounds = [...frictionRound(), ...cleanRounds.slice(2)]
  h.finish('long-task', frictionRounds)
  assert.equal(h.started.length, 1)
  assert.match(h.started[0].prompt, /long-task/)
  assert.match(h.started[0].prompt, /Harness RSI review/)
  assert.ok(h.started[0].prompt.startsWith(h.api.REFLECTION_STATIC_PREFIX))
  h.api.stopLearning()
  h.finish('after-stop', frictionRounds)
  assert.equal(h.started.length, 1)

  // Threshold 0 restores exact legacy immediate reflection on clean tasks.
  const legacy = await learningHarness({ reflectFrictionThreshold: 0 })
  legacy.finish('legacy-clean', cleanRounds)
  assert.equal(legacy.started.length, 1)
  assert.match(legacy.started[0].prompt, /legacy-clean/)
  legacy.api.stopLearning()
})

test('Hermes reviews accumulate ten tool rounds without task batching when threshold is 0 or friction is present, never scheduled or recursive', async () => {
  const h = await learningHarness({ reflectFrictionThreshold: 0 })
  for (let i = 0; i < 100; i++) h.finish(String(i))
  assert.equal(h.started.length, 10)
  assert.ok(h.started.every(s => !s.forkFrom && s.prompt.length < 40_000))
  assert.match(h.started[0].prompt, /UPDATE A CURRENTLY-LOADED SKILL/)
  assert.match(h.started[0].prompt, /harness_report_defect/)
  assert.equal(h.started[0].model, 'test-rsi')
  h.finish('scheduled', calls(12), { trigger: 'schedule' })
  h.finish('background', calls(12), { trigger: 'agent' }, 'reflection')
  h.finish('preparation', calls(100), { trigger: 'agent' }, 'intake')
  h.finish('manual-preparation', calls(100), { trigger: 'ui' }, 'intake')
  assert.equal(h.started.length, 10)
})

test('active-review deferral retains evidence; failed/cancelled or empty turns never trigger', async () => {
  const h = await learningHarness()
  h.finish('failed', frictionRound(), { status: 'failed' })
  h.finish('cancelled', frictionRound(), { status: 'cancelled' })
  h.finish('empty', frictionRound(), { result: '' })
  assert.equal(h.started.length, 0)
  h.setActive(true)
  for (let i = 0; i < 10; i++) h.finish(`deferred-${i}`, frictionRound())
  assert.equal(h.started.length, 0)
  h.setActive(false); h.finish('next', frictionRound())
  assert.equal(h.started.length, 1)
  assert.match(h.started[0].prompt, /deferred-/)
})

test('deferred review drains after maintenance, restart or resumed admissions without another user turn', async () => {
  for (const wake of ['finished', 'restart', 'admissions']) {
    const h = await learningHarness()
    h.setActive(true)
    for (let i = 0; i < 10; i++) h.finish(`deferred-${i}`, frictionRound())
    assert.equal(h.started.length, 0)
    h.setActive(false)
    if (wake === 'finished') h.finish('review-done', [], { trigger: 'agent' }, 'reflection')
    if (wake === 'restart') { h.api.stopLearning(); h.api.startLearning() }
    if (wake === 'admissions') h.bus.emit('admissions:resumed')
    assert.equal(h.started.length, 1, wake)
    assert.match(h.started[0].prompt, /deferred-9/)
    h.bus.emit('admissions:resumed')
    assert.equal(h.started.length, 1, 'cleared counters do not re-review the same evidence')
    h.api.stopLearning()
  }
})

test('a recovered tool error contributes rounds without a separate urgency/cooldown system', async () => {
  const h = await learningHarness()
  const recovered = [...calls(5), { type: 'tool_result', data: { isError: true, output: 'no such file' } }]
  for (let i = 0; i < 9; i++) h.finish(`recovered-${i}`, recovered)
  assert.equal(h.started.length, 0)
  h.finish('recovered-9', recovered)
  assert.equal(h.started.length, 1)
})

test('foreground writes reset the Hermes nudge; interval zero disables it', async () => {
  const h = await learningHarness()
  for (let i = 0; i < 9; i++) h.finish(`before-${i}`, frictionRound())
  h.finish('saved', frictionRound(), {}, 'task', true)
  for (let i = 0; i < 9; i++) h.finish(`after-${i}`, frictionRound())
  assert.equal(h.started.length, 0)
  h.finish('threshold', frictionRound())
  assert.equal(h.started.length, 1)
  h.config.learning.skillNudgeInterval = 0
  for (let i = 0; i < 20; i++) h.finish(`disabled-${i}`, frictionRound())
  assert.equal(h.started.length, 1)
})

test('conversation counters persist; rejected admissions retain evidence; idle curation skips', async () => {
  const h = await learningHarness()
  for (let i = 0; i < 10; i++) h.finish(`alex-${i}`, frictionRound())
  assert.equal(h.started.length, 1)
  for (let i = 0; i < 9; i++) h.finish(`other-${i}`, frictionRound(), { conversationKey: 'other-chat' })
  assert.equal(h.started.length, 1)
  h.setReject(true)
  const originalError = console.error; console.error = () => {}
  try { h.finish('other-9', frictionRound(), { conversationKey: 'other-chat' }) } finally { console.error = originalError }
  assert.equal(h.started.length, 1)
  h.setReject(false); h.finish('other-10', frictionRound(), { conversationKey: 'other-chat' })
  assert.equal(h.started.length, 2)
  assert.match(h.started[1].prompt, /other-/)
  h.setRecent(false)
  assert.equal(h.api.curate(false), null)
  assert.ok(h.api.curate())
})

test('reflectionSignal detects tool errors, user corrections/steering, and repeated tool retries without false positives on clean runs', () => {
  const clean = [
    { type: 'user', data: { text: 'Do not do anything destructive; run the build' } },
    { type: 'tool_call', data: { name: 'shell', input: { command: 'npm test' } } },
    { type: 'tool_result', data: { isError: false, output: 'ok' } },
    { type: 'tool_call', data: { name: 'edit', input: { file: 'src/app.ts' } } },
    { type: 'tool_result', data: { isError: false, output: 'edited' } },
    { type: 'tool_call', data: { name: 'shell', input: { command: 'npm test' } } },
    { type: 'tool_result', data: { isError: false, output: 'ok' } }
  ]
  assert.deepEqual(policy.reflectionSignal(clean), { toolErrors: 0, corrections: 0, retries: 0, score: 0 })

  const withFriction = [
    { type: 'tool_call', data: { name: 'shell', input: { command: 'npm test' } } },
    { type: 'tool_result', data: { isError: true, output: 'fail' } },
    { type: 'tool_call', data: { name: 'shell', input: { command: 'npm test' } } },
    { type: 'tool_result', data: { isError: false, output: 'pass' } },
    { type: 'user', data: { text: 'Use staging instead next time', steering: true } }
  ]
  assert.deepEqual(policy.reflectionSignal(withFriction), { toolErrors: 1, corrections: 1, retries: 1, score: 3 })
})

test('clean tasks batch into one daily reflection with static prefix first; dropped connection retries without losing queue; restart preserves queue', async () => {
  const h = await learningHarness()
  const cleanRounds = Array.from({ length: 10 }, (_, i) => [
    { type: 'tool_call', data: { name: 'shell', input: { command: `clean-${i}` } } },
    { type: 'tool_result', data: { isError: false, output: 'ok' } }
  ]).flat()

  for (let i = 0; i < 5; i++) h.finish(`clean-${i}`, cleanRounds)
  assert.equal(h.started.length, 0)
  assert.equal(h.stores.get('learning:clean-batch')?.pending.length, 5)

  // Restart with non-empty queue preserves all 5 clean tasks.
  h.api.stopLearning()
  h.api.startLearning()
  assert.equal(h.stores.get('learning:clean-batch')?.pending.length, 5)

  // Dropped connection during daily batch: reflection fails, queue is retained, retry succeeds.
  const firstId = h.api.reflectCleanBatch({ force: true })
  assert.equal(h.started.length, 1)
  assert.ok(h.started[0].prompt.startsWith(h.api.REFLECTION_STATIC_PREFIX))
  assert.match(h.started[0].prompt, /Daily clean-task batch \(5 clean tasks/)
  assert.ok(h.started[0].prompt.length < 40_000)

  // Simulate new clean task arriving while batch is in flight.
  h.finish('clean-concurrent', cleanRounds)
  assert.equal(h.stores.get('learning:clean-batch')?.pending.length, 6)

  // Batch fails due to dropped connection -> queue must keep all 6 tasks and retry on admissions resume.
  h.finish(firstId, [], { status: 'failed', error: 'ECONNRESET' }, 'reflection')
  assert.equal(h.stores.get('learning:clean-batch')?.pending.length, 6)
  assert.equal(h.stores.get('learning:clean-batch')?.retryPending, true)

  // Admissions resume retries the batch cleanly.
  h.bus.emit('admissions:resumed')
  assert.equal(h.started.length, 2)
  const secondId = h.started[1].id
  h.finish(secondId, [], { status: 'succeeded', result: 'Reviewed' }, 'reflection')
  assert.equal(h.stores.get('learning:clean-batch')?.pending.length, 0)
  h.api.stopLearning()
})

test('huge clean-task burst is bounded in queue size and prompt size', async () => {
  const h = await learningHarness()
  const cleanRounds = Array.from({ length: 10 }, (_, i) => [
    { type: 'tool_call', data: { name: 'shell', input: { command: `burst-${i}` } } },
    { type: 'tool_result', data: { isError: false, output: 'ok' } }
  ]).flat()
  for (let i = 0; i < 250; i++) h.finish(`burst-${i}`, cleanRounds)
  assert.equal(h.started.length, 0)
  assert.equal(h.stores.get('learning:clean-batch')?.pending.length, 200)
  h.api.reflectCleanBatch({ force: true })
  assert.equal(h.started.length, 1)
  assert.ok(h.started[0].prompt.startsWith(h.api.REFLECTION_STATIC_PREFIX))
  assert.ok(h.started[0].prompt.length < 40_000)
  h.api.stopLearning()
})

test('crash mid-batch and failed immediate reflection both recover and retry without losing tasks', async () => {
  const h = await learningHarness()
  const cleanRounds = Array.from({ length: 10 }, (_, i) => [
    { type: 'tool_call', data: { name: 'shell', input: { command: `c-${i}` } } },
    { type: 'tool_result', data: { isError: false, output: 'ok' } }
  ]).flat()
  for (let i = 0; i < 3; i++) h.finish(`crash-clean-${i}`, cleanRounds)
  const batchId = h.api.reflectCleanBatch({ force: true })
  assert.equal(h.started.length, 1)
  assert.equal(h.stores.get('learning:clean-batch')?.inFlightRunId, batchId)

  // Process dies before run:finished fires; DB marks orphaned run as failed on restart.
  h.tasks.set(batchId, run(batchId, { status: 'failed' }))
  h.api.stopLearning()
  h.api.startLearning()
  assert.equal(h.started.length, 2, 'restart automatically retries the interrupted clean batch')
  h.finish(h.started[1].id, [], { status: 'succeeded', result: 'Reviewed' }, 'reflection')
  assert.equal(h.stores.get('learning:clean-batch')?.pending.length, 0)

  // Failed immediate friction reflection restores pending evidence and retries on admissions resume.
  const frictionRounds = [...frictionRound(), ...cleanRounds.slice(2)]
  h.finish('friction-drop', frictionRounds)
  assert.equal(h.started.length, 3)
  h.finish(h.started[2].id, [], { status: 'failed', error: 'ECONNRESET' }, 'reflection')
  assert.equal(h.stores.get('learning:hermes-review:chat:alex')?.pending.includes('friction-drop'), true)
  h.bus.emit('admissions:resumed')
  assert.equal(h.started.length, 4)
  assert.match(h.started[3].prompt, /friction-drop/)
  h.api.stopLearning()
})

test('startup clean-batch catch-up respects reflectBatchCron including first-ever missed slot', async () => {
  const h = await learningHarness({ reflectBatchCron: '45 3 * * *' })
  const cleanRounds = Array.from({ length: 10 }, (_, i) => [
    { type: 'tool_call', data: { name: 'shell', input: { command: `sched-${i}` } } },
    { type: 'tool_result', data: { isError: false, output: 'ok' } }
  ]).flat()
  h.finish('first-clean', cleanRounds)
  assert.equal(h.started.length, 0)

  // Queued just now (after most recent 03:45 slot): restart does not fire early.
  h.api.stopLearning()
  h.api.startLearning()
  assert.equal(h.started.length, 0)

  // Simulate queued 48h ago with no prior lastBatchAt (first-ever scheduled slot missed while closed).
  const batch = h.stores.get('learning:clean-batch')
  h.stores.set('learning:clean-batch', { ...batch, queuedAt: Date.now() - 48 * 3600_000 })
  h.api.stopLearning()
  h.api.startLearning()
  assert.equal(h.started.length, 1)
  h.api.stopLearning()
})

test('opening request containing correction words with a provider sessionId stays clean and batches daily', async () => {
  const h = await learningHarness()
  const cleanWithInstead = [
    { type: 'user', data: { text: 'Use staging instead of prod for this new task' } },
    ...Array.from({ length: 10 }, (_, i) => [
      { type: 'tool_call', data: { name: 'shell', input: { command: `step-${i}` } } },
      { type: 'tool_result', data: { isError: false, output: 'ok' } }
    ]).flat()
  ]
  h.finish('opening-with-session', cleanWithInstead, { sessionId: 'sess-new-1' })
  assert.equal(h.started.length, 0, 'provider-assigned sessionId on opening turn must not classify prompt as correction')
  assert.deepEqual(h.stores.get('learning:clean-batch')?.pending, ['opening-with-session'])
  h.api.stopLearning()
})

test('skill pointers are bounded and relevant; patches preserve versions and pinned skills resist agent writes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-skill-learning-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const s = await loadModule('src/main/skills.ts', { './config': { cfg: () => ({ skillsDir: dir }) }, './paths': { expandHome: x => x } })
  const content = (name, description, extra = '') => `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n1. Verify deployment.`
  s.saveSkill('staging-deploy', content('staging-deploy', 'Deploy staging application and verify rollback'))
  s.saveSkill('staging-check', content('staging-check', 'Check staging deployment application health'))
  s.saveSkill('staging-rollback', content('staging-rollback', 'Rollback staging application deployment'))
  s.saveSkill('meetings', content('meetings', 'Read Granola meeting notes'))
  assert.equal(s.skillHints('hello how are you').text, '')
  assert.equal(s.skillHints('please help with my application').text, '', 'one generic word is insufficient')
  const hint = s.skillHints('deploy staging application')
  assert.equal(hint.names.length, 2)
  assert.ok(!hint.names.includes('meetings'))
  assert.ok(hint.text.length < 850)
  assert.doesNotMatch(hint.text, /1\. Verify/)
  s.patchSkill('staging-deploy', 'Verify deployment.', 'Verify deployment and rollback.', true)
  assert.match(s.readSkill('staging-deploy').content, /and rollback/)
  const history = join(s.readSkill('staging-deploy').skill.dir, '.history')
  assert.match(readFileSync(join(history, readdirSync(history)[0]), 'utf8'), /1\. Verify deployment\./)
  assert.throws(() => s.patchSkill('staging-deploy', 'missing', 'new'), /match exactly once/)
  s.saveSkill('meetings', content('meetings', 'Read Granola meeting notes', 'pinned: true\n'))
  assert.throws(() => s.patchSkill('meetings', 'Verify deployment.', 'Changed', true), /Pinned/)
  assert.throws(() => s.saveSkill('invalid', 'no frontmatter'), /frontmatter/)
  s.saveSkill('folder-name', content('folder-name', 'Original skill'))
  writeFileSync(s.readSkill('folder-name').skill.path, content('renamed', 'Renamed in frontmatter', 'pinned: true\n'))
  assert.throws(() => s.saveSkill('folder-name', content('folder-name', 'Agent overwrite'), true), /already holds another skill/)
  assert.match(s.readSkill('renamed').content, /pinned: true/)
})

test('skill retrieval counts deduplicate by task and distinguish suggestions from loads and task outcomes', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT); CREATE TABLE skill_activity (name TEXT, run_id TEXT, action TEXT, ts INTEGER, PRIMARY KEY(name,run_id,action)); INSERT INTO runs VALUES ('a','succeeded'),('b','failed');`)
  const s = await loadModule('src/main/skill-usage.ts', { './db': { getDb: () => db } })
  s.recordSkill('deploy', 'a', 'suggested'); s.recordSkill('deploy', 'a', 'loaded'); s.recordSkill('deploy', 'a', 'loaded'); s.recordSkill('deploy', 'b', 'loaded')
  assert.deepEqual({ ...s.skillStats()[0] }, { name: 'deploy', suggested: 1, loaded: 2, succeeded: 1, failed: 1, lastLoadedAt: s.skillStats()[0].lastLoadedAt })
  assert.deepEqual(s.runSkillActivity('a'), { loaded: true, saved: false })
  s.recordSkill('deploy', 'a', 'saved'); assert.equal(s.runSkillActivity('a').saved, true)
  db.close()
})
