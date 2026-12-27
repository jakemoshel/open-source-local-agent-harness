// Skills & harness_ops TF-IDF retrieval benchmark.
// Usage:
//   node tests/skills-retrieval.bench.mjs [samples=25]
//   --counts=20,100,300,600   skill counts to benchmark (3 references per skill)
//   --fs-latency=MS           add synthetic latency (ms) to fs calls under skillsDir
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { EventEmitter } from 'node:events'
import { bothPaths, loadModule, OPS, opsMocks } from './load-module.mjs'

const flags = Object.fromEntries(process.argv.slice(2).filter(a => a.startsWith('--')).map(a => a.slice(2).split('=')))
const args = process.argv.slice(2).filter(a => !a.startsWith('--'))
const samples = Number(args[0] ?? 25)
const counts = (flags.counts ?? '20,100,300,600').split(',').map(Number).filter(n => n > 0)
const fsLatency = Number(flags['fs-latency'] ?? 0)

const median = values => {
  const s = [...values].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}
const round = n => +n.toFixed(3)

const CATEGORIES = ['general', 'operations', 'engineering', 'meetings', 'calendar', 'comms']
const TOPICS = [
  ['kubernetes', 'deployment', 'rollback', 'canary', 'cluster', 'ingress'],
  ['calendar', 'invite', 'availability', 'attendee', 'schedule', 'timezone'],
  ['granola', 'transcript', 'action', 'summary', 'followups', 'recording'],
  ['postgres', 'migration', 'backup', 'replica', 'vacuum', 'indexing'],
  ['slack', 'imessage', 'channel', 'thread', 'notification', 'routing'],
  ['github', 'workflow', 'release', 'changelog', 'artifact', 'review']
]
const QUERIES = [
  'deploy kubernetes cluster rollback canary',
  'calendar invite attendee availability timezone',
  'granola transcript action summary followups',
  'postgres migration replica backup indexing',
  'slack imessage thread notification routing',
  'github release workflow changelog review'
]

function buildSkillsTree(root, count, refsPerSkill = 3) {
  for (let i = 0; i < count; i++) {
    const category = CATEGORIES[i % CATEGORIES.length]
    const topic = TOPICS[i % TOPICS.length]
    const name = `${topic[0]}-procedure-${i}`
    const dir = join(root, category, name)
    const refsDir = join(dir, 'references')
    fs.mkdirSync(refsDir, { recursive: true })
    const body = [
      '---',
      `name: ${name}`,
      `description: Run ${topic[0]} ${topic[1]} workflow for service-${i} with ${topic[2]} checks`,
      `aliases: [${topic[3]}-${i}, ${topic[4]}-ops-${i}]`,
      '---',
      '',
      `1. Inspect ${topic[0]} ${topic[1]} state for service-${i}.`,
      `2. Verify ${topic[2]} and ${topic[5]} thresholds before proceeding.`,
      `3. Record audit outcome and follow up on ${topic[3]} alerts.`
    ].join('\n')
    fs.writeFileSync(join(dir, 'SKILL.md'), body)
    for (let r = 0; r < refsPerSkill; r++) {
      const refText = `# Reference ${r} for ${name}\n\nDetailed ${topic[(r + 1) % topic.length]} and ${topic[(r + 2) % topic.length]} mitigation steps for service-${i} variant-${r}.\n` +
        `Check ${topic[r % topic.length]} metrics, verify ${topic[(r + 3) % topic.length]} health, and apply recipe-${i}-${r}.\n`.repeat(6)
      fs.writeFileSync(join(refsDir, `ref-${r}.md`), refText)
    }
  }
}

function wrapFs(root, latencyMs) {
  if (!latencyMs) return {}
  const pause = new Int32Array(new SharedArrayBuffer(4))
  const delayIfRoot = path => {
    if (String(path).startsWith(root)) Atomics.wait(pause, 0, 0, latencyMs)
  }
  const wrap = name => (path, ...rest) => { delayIfRoot(path); return fs[name](path, ...rest) }
  return {
    'node:fs': {
      ...fs,
      existsSync: wrap('existsSync'),
      statSync: wrap('statSync'),
      readdirSync: wrap('readdirSync'),
      readFileSync: wrap('readFileSync'),
      realpathSync: wrap('realpathSync')
    }
  }
}

async function benchSkills(count) {
  const root = fs.mkdtempSync(join(tmpdir(), `jarvis-skills-bench-${count}-`))
  try {
    buildSkillsTree(root, count, 3)
    const skills = await loadModule('src/main/skills.ts', {
      ...wrapFs(root, fsLatency),
      './config': { cfg: () => ({ skillsDir: root }) },
      './paths': { expandHome: x => x }
    })

    // Warm up JIT + any caches
    for (const q of QUERIES) {
      const hint = skills.skillHints(q)
      assert.ok(hint.names.length > 0, `expected matches for "${q}"`)
    }

    const hintTimes = []
    for (let i = 0; i < samples; i++) {
      const q = QUERIES[i % QUERIES.length]
      const t0 = performance.now()
      const res = skills.skillHints(q)
      hintTimes.push(performance.now() - t0)
      assert.ok(res.names.length > 0)
    }

    const searchTimes = []
    for (let i = 0; i < samples; i++) {
      const q = QUERIES[i % QUERIES.length]
      const t0 = performance.now()
      const res = skills.searchSkills(q, 5)
      searchTimes.push(performance.now() - t0)
      assert.ok(res.length > 0)
    }

    return {
      skills: count,
      refs: count * 3,
      skillHintsMs: round(median(hintTimes)),
      searchSkillsMs: round(median(searchTimes))
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

async function benchHarnessOps() {
  const home = fs.mkdtempSync(join(tmpdir(), 'jarvis-ops-bench-'))
  try {
    const config = await loadModule('src/main/config.ts', { './db': { audit() {} } })
    const mocks = opsMocks()
    const { ops } = await loadModule(OPS, bothPaths({
      ...mocks,
      electron: { shell: {} },
      './config': config,
      './runs': { ...mocks['./runs'], runKind: () => 'task' },
      './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
    }))
    const bus = new EventEmitter()
    const catalog = await loadModule('src/main/harness-tools.ts', {
      './paths': { paths: { home } },
      './runs': { runKind: () => 'task' },
      './bus': { bus },
      './memory': { writeAtomic: fs.writeFileSync },
      './ops': { invoke: async () => ({}), ops }
    })

    const opQueries = [
      'create a schedule reminder tomorrow',
      'search meeting notes transcript',
      'send imessage or slack reply',
      'capture desktop screenshot accessibility',
      'open interactive terminal shell command',
      'remember recall personal memory record'
    ]
    const opCount = Object.values(ops).filter(o => o.agent).length

    for (const q of opQueries) {
      const parsed = JSON.parse(catalog.describeOps(undefined, undefined, q, 3, 'bench-run'))
      assert.ok(parsed.matches.length > 0)
    }

    const times = []
    for (let i = 0; i < samples; i++) {
      const q = opQueries[i % opQueries.length]
      const t0 = performance.now()
      const raw = catalog.describeOps(undefined, undefined, q, 3, 'bench-run')
      times.push(performance.now() - t0)
      assert.ok(raw.length > 0)
    }

    return {
      ops: opCount,
      describeOpsQueryMs: round(median(times))
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

const skillResults = []
for (const count of counts) {
  skillResults.push(await benchSkills(count))
}
const opsResult = fsLatency ? null : await benchHarnessOps()

console.log(JSON.stringify({
  samples,
  fsLatencyMs: fsLatency,
  skills: skillResults,
  harnessOps: opsResult
}, null, 2))
