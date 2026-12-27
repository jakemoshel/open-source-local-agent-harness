import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { bothPaths, loadModule, OPS, opsMocks } from './load-module.mjs'

async function waitFor(fn, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  let lastErr
  while (Date.now() < deadline) {
    try {
      const result = fn()
      if (result) return result
    } catch (err) {
      lastErr = err
    }
    await delay(15)
  }
  if (lastErr) throw lastErr
  throw new Error('Timed out waiting for condition')
}

test('createRetrievalIndex matches rankDocuments bit-for-bit across randomized documents and queries', async () => {
  const { createRetrievalIndex, rankDocuments, words } = await loadModule('src/main/retrieval.ts')
  let seed = 0x5eed1234
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000
  }
  const vocab = [
    'kubernetes', 'deployment', 'rollback', 'canary', 'cluster', 'ingress', 'calendar',
    'invite', 'attendee', 'schedule', 'timezone', 'granola', 'transcript', 'summary',
    'postgres', 'migration', 'replica', 'vacuum', 'slack', 'imessage', 'notification',
    'github', 'workflow', 'release', 'changelog', 'artifact', 'terminal', 'memory',
    'billing', 'invoice', 'onboarding', 'security', 'rotation', 'firewall', 'backup'
  ]
  const pick = n => Array.from({ length: n }, () => vocab[Math.floor(next() * vocab.length)])
  const docs = Array.from({ length: 60 }, (_, i) => {
    const id = `${vocab[i % vocab.length]}-${vocab[(i * 7) % vocab.length]}-${i}`
    const aliases = pick(3).join(' ')
    const desc = pick(6).join(' ')
    const body = pick(15).join(' ')
    return {
      id,
      value: { idx: i, tag: `doc-${i}` },
      fields: [
        { terms: words(`${id} ${aliases}`), weight: 3 },
        { terms: words(desc), weight: 2 },
        { terms: words(`${id} ${aliases} ${desc} ${body}`), weight: 0.5 }
      ]
    }
  })

  const index = createRetrievalIndex(docs)
  const queries = [
    '',
    'the and for please task skill',
    ...Array.from({ length: 98 }, (_, i) => (i % 5 === 0 ? docs[i % docs.length].id : pick(1 + (i % 5)).join(' ')))
  ]
  for (const query of queries) {
    assert.deepEqual(index.rank(query), rankDocuments(query, docs), `mismatch for query "${query}"`)
  }
})

test('cached skillHints and searchSkills match fresh cold loads across categories and references', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'jarvis-skills-parity-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const categories = ['general', 'operations', 'meetings', 'calendar']
  const topics = [
    ['kubernetes', 'canary', 'rollback', 'ingress'],
    ['calendar', 'invite', 'timezone', 'attendee'],
    ['granola', 'transcript', 'action', 'followup'],
    ['postgres', 'replica', 'vacuum', 'migration']
  ]
  for (let i = 0; i < 32; i++) {
    const cat = categories[i % categories.length]
    const topic = topics[i % topics.length]
    const name = `${topic[0]}-skill-${i}`
    const dir = join(root, cat, name)
    fs.mkdirSync(join(dir, 'references'), { recursive: true })
    fs.writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Handle ${topic[0]} ${topic[1]} for svc-${i}\naliases: [alias-${topic[2]}-${i}]\n---\n\nRun ${topic[3]} checks for svc-${i}.`)
    fs.writeFileSync(join(dir, 'references', 'alpha.md'), `Alpha ${topic[1]} guide unique-alpha-${i}.`)
    fs.writeFileSync(join(dir, 'references', 'beta.md'), `Beta ${topic[2]} guide unique-beta-${i}.`)
  }

  const cached = await loadModule('src/main/skills.ts', {
    './config': { cfg: () => ({ skillsDir: root }) },
    './paths': { expandHome: x => x }
  })
  // Warm the cache first
  cached.skillHints('kubernetes canary')

  const testCases = [
    { q: 'kubernetes canary rollback', category: undefined },
    { q: 'calendar invite attendee', category: 'calendar' },
    { q: 'unique-beta-7', category: undefined },
    { q: 'alias-rollback-0', category: 'general' },
    { q: 'granola-skill-2', category: undefined },
    { q: 'nonexistent-token-xyz', category: undefined },
    { q: 'please help with task', category: undefined }
  ]

  for (const { q, category } of testCases) {
    const fresh = await loadModule('src/main/skills.ts', {
      './config': { cfg: () => ({ skillsDir: root }) },
      './paths': { expandHome: x => x }
    })
    assert.deepEqual(cached.skillHints(q), fresh.skillHints(q), `skillHints parity failed for "${q}"`)
    assert.deepEqual(cached.searchSkills(q, 5, category), fresh.searchSkills(q, 5, category), `searchSkills parity failed for "${q}" (${category})`)
  }
})

test('external edits, additions, deletions, and root recreation invalidate the cached skill index', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'jarvis-skills-ext-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const s = await loadModule('src/main/skills.ts', {
    './config': { cfg: () => ({ skillsDir: root }) },
    './paths': { expandHome: x => x }
  })

  s.saveSkill('deploy-app', '---\nname: deploy-app\ndescription: Deploy web service\n---\n\nRun deploy steps.')
  assert.deepEqual(s.skillHints('deploy web service').names, ['deploy-app'])
  assert.deepEqual(s.skillHints('quantum telemetry').names, [])

  // 1. External edit to existing SKILL.md
  const skillPath = join(root, 'general', 'deploy-app', 'SKILL.md')
  fs.writeFileSync(skillPath, '---\nname: deploy-app\ndescription: Quantum telemetry deployment\n---\n\nVerify quantum telemetry.')
  await waitFor(() => s.skillHints('quantum telemetry').names.includes('deploy-app'))

  // 2. External addition of a reference file
  const refsDir = join(root, 'general', 'deploy-app', 'references')
  fs.mkdirSync(refsDir, { recursive: true })
  fs.writeFileSync(join(refsDir, 'photon.md'), 'Photon calibration recipe and diagnostics.')
  await waitFor(() => s.searchSkills('photon calibration')[0]?.matchedFile === 'references/photon.md')

  // 3. External addition of a brand new skill directory
  const extDir = join(root, 'operations', 'external-skill')
  fs.mkdirSync(extDir, { recursive: true })
  fs.writeFileSync(join(extDir, 'SKILL.md'), '---\nname: external-skill\ndescription: Nebular orchestration playbook\n---\n\nRun nebular checks.')
  await waitFor(() => s.skillHints('nebular orchestration').names.includes('external-skill'))

  // 4. External deletion of a skill directory
  fs.rmSync(extDir, { recursive: true, force: true })
  await waitFor(() => s.skillHints('nebular orchestration').names.length === 0)

  // 5. Deleting and recreating the entire skillsDir root recovers cleanly
  fs.rmSync(root, { recursive: true, force: true })
  await waitFor(() => s.skillHints('quantum telemetry').names.length === 0)
  const recreated = join(root, 'general', 'phoenix')
  fs.mkdirSync(recreated, { recursive: true })
  fs.writeFileSync(join(recreated, 'SKILL.md'), '---\nname: phoenix\ndescription: Phoenix recovery procedure\n---\n\nRecover cleanly.')
  await waitFor(() => s.skillHints('phoenix recovery').names.includes('phoenix'))
})

test('skills index fails safe when fs.watch throws or emits an error', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'jarvis-skills-nowatch-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const s1 = await loadModule('src/main/skills.ts', {
    'node:fs': { ...fs, watch: () => { throw new Error('EMFILE: too many open files') } },
    './config': { cfg: () => ({ skillsDir: root }) },
    './paths': { expandHome: x => x }
  })
  s1.saveSkill('alpha', '---\nname: alpha\ndescription: Alpha workflow\n---\n\nAlpha body.')
  assert.deepEqual(s1.skillHints('alpha workflow').names, ['alpha'])
  // Without a watcher, external edits are still picked up immediately on the next call.
  fs.writeFileSync(join(root, 'general', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Omega diagnostics\n---\n\nOmega body.')
  assert.deepEqual(s1.skillHints('omega diagnostics').names, ['alpha'])

  // Watcher that emits an error degrades gracefully and picks up subsequent edits.
  let fakeWatcher
  const s2 = await loadModule('src/main/skills.ts', {
    'node:fs': {
      ...fs,
      watch: () => {
        fakeWatcher = Object.assign(new EventEmitter(), { close() {}, unref() {} })
        return fakeWatcher
      }
    },
    './config': { cfg: () => ({ skillsDir: root }) },
    './paths': { expandHome: x => x }
  })
  assert.deepEqual(s2.skillHints('omega diagnostics').names, ['alpha'])
  fakeWatcher.emit('error', new Error('watcher dropped'))
  fs.writeFileSync(join(root, 'general', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Sigma recovery\n---\n\nSigma body.')
  assert.deepEqual(s2.skillHints('sigma recovery').names, ['alpha'])
})

test('switching skillsDir config switches the cached index cleanly', async t => {
  const rootA = fs.mkdtempSync(join(tmpdir(), 'jarvis-skills-a-'))
  const rootB = fs.mkdtempSync(join(tmpdir(), 'jarvis-skills-b-'))
  t.after(() => {
    fs.rmSync(rootA, { recursive: true, force: true })
    fs.rmSync(rootB, { recursive: true, force: true })
  })
  let currentDir = rootA
  const s = await loadModule('src/main/skills.ts', {
    './config': { cfg: () => ({ skillsDir: currentDir }) },
    './paths': { expandHome: x => x }
  })
  s.saveSkill('only-in-a', '---\nname: only-in-a\ndescription: Exclusive alpha procedure\n---\n\nBody A.')
  assert.deepEqual(s.skillHints('exclusive alpha').names, ['only-in-a'])

  currentDir = rootB
  s.saveSkill('only-in-b', '---\nname: only-in-b\ndescription: Exclusive beta procedure\n---\n\nBody B.')
  assert.deepEqual(s.skillHints('exclusive alpha').names, [])
  assert.deepEqual(s.skillHints('exclusive beta').names, ['only-in-b'])
})

test('a non-directory references file in another category does not block skill searches', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'jarvis-skills-badref-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const brokenDir = join(root, 'operations', 'broken-ref-skill')
  fs.mkdirSync(brokenDir, { recursive: true })
  fs.writeFileSync(join(brokenDir, 'SKILL.md'), '---\nname: broken-ref-skill\ndescription: Operations skill with stray references file\n---\n\nBody.')
  fs.writeFileSync(join(brokenDir, 'references'), 'not a directory')
  const goodDir = join(root, 'calendar', 'good-calendar-skill')
  fs.mkdirSync(goodDir, { recursive: true })
  fs.writeFileSync(join(goodDir, 'SKILL.md'), '---\nname: good-calendar-skill\ndescription: Schedule calendar invite\n---\n\nBody.')

  const s = await loadModule('src/main/skills.ts', {
    './config': { cfg: () => ({ skillsDir: root }) },
    './paths': { expandHome: x => x }
  })
  assert.deepEqual(s.searchSkills('calendar invite', 5, 'calendar').map(x => x.name), ['good-calendar-skill'])
  assert.deepEqual(s.skillHints('calendar invite').names, ['good-calendar-skill'])
})

test('cached harness_ops retrieval matches fresh results across run kinds and categories', async t => {
  const home = fs.mkdtempSync(join(tmpdir(), 'jarvis-ops-parity-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const config = await loadModule('src/main/config.ts', { './db': { audit() {} } })
  const mocks = opsMocks()
  const { ops } = await loadModule(OPS, bothPaths({
    ...mocks,
    electron: { shell: {} },
    './config': config,
    './runs': { ...mocks['./runs'], runKind: () => 'task' },
    './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
  }))

  let kind = 'task'
  const makeCatalog = () => loadModule('src/main/harness-tools.ts', {
    './paths': { paths: { home } },
    './runs': { runKind: () => kind },
    './bus': { bus: new EventEmitter() },
    './memory': { writeAtomic: fs.writeFileSync },
    './ops': { invoke: async () => ({}), ops }
  })
  const cached = await makeCatalog()
  const cases = [
    { kind: 'task', category: undefined, query: 'create a schedule reminder tomorrow', limit: 3 },
    { kind: 'task', category: 'meetings', query: 'transcript summary', limit: 5 },
    { kind: 'memory', category: undefined, query: 'remember recall record', limit: 3 },
    { kind: 'reflection', category: undefined, query: 'skills procedure', limit: 3 },
    { kind: 'curation', category: undefined, query: 'memory edit context', limit: 3 }
  ]
  for (const c of cases) {
    kind = c.kind
    // Call twice on cached to exercise both build and cache hit
    const first = cached.describeOps(undefined, c.category, c.query, c.limit, 'run-1')
    const second = cached.describeOps(undefined, c.category, c.query, c.limit, 'run-1')
    const fresh = (await makeCatalog()).describeOps(undefined, c.category, c.query, c.limit, 'run-1')
    assert.equal(first, second, `cached repeat mismatch for ${c.kind}/${c.query}`)
    assert.equal(second, fresh, `parity mismatch for ${c.kind}/${c.query}`)
  }
})
