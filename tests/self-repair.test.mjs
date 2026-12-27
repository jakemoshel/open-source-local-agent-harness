process.env.JARVIS_OWNER_PHONE ??= '+15551234567'
process.env.JARVIS_OWNER_SLACK ??= 'U0123ABCD'
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadModule } from './load-module.mjs'

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim()

/** A bare "origin" and a checkout of it holding a tiny harness: add() is buggy, and its test suite passes. */
function repos() {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-repair-'))
  const origin = join(root, 'origin.git'), src = join(root, 'src')
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin])
  mkdirSync(join(src, 'tests'), { recursive: true }); mkdirSync(join(src, 'node_modules'))
  git(root, 'init', '--quiet', '--initial-branch=main', src)
  writeFileSync(join(src, '.gitignore'), 'node_modules\n')
  writeFileSync(join(src, 'package.json'), JSON.stringify({ type: 'module', scripts: { typecheck: 'node -e 0', test: 'node --test' } }))
  writeFileSync(join(src, 'package-lock.json'), '{}')
  writeFileSync(join(src, 'math.mjs'), 'export const add = (a, b) => a - b\n')
  writeFileSync(join(src, 'tests/smoke.test.mjs'), "import test from 'node:test'\ntest('loads', async () => { await import('../math.mjs') })\n")
  git(src, 'add', '-A'); git(src, 'commit', '--quiet', '-m', 'init'); git(src, 'remote', 'add', 'origin', origin); git(src, 'push', '--quiet', 'origin', 'main')
  return { root, origin, src, done: () => rmSync(root, { recursive: true, force: true }) }
}

const fix = {
  'math.mjs': 'export const add = (a, b) => a + b\n',
  'tests/math.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../math.mjs'\ntest('add sums', () => assert.equal(add(2, 3), 5))\n"
}

const assessment = { size: 'small', reason: 'Localized addition defect', files: ['math.mjs'], components: ['math'], estimatedMinutes: 10, validation: 'regression', priority: 60 }
const structured = (text, patch = {}) => JSON.stringify({ outcome: text.startsWith('NOT_A_BUG:') ? 'not_a_bug' : 'complete', summary: text.split('\n').at(-1), diagnosis: text, progress: 'Implemented change', nextAction: '', assessment, validation: { command: [], evidence: text, before: null, after: null, lowerIsBetter: true }, ...patch })
const proposal = (patch = {}) => JSON.stringify({ none: false, title: 'wrong addition', evidence: 'math.mjs subtracts', expected: 'add(2,3) equals 5', assessment, ...patch })

async function harness(r, agent, settings = {}) {
  process.env.JARVIS_SELF_REPAIR = '1'
  const bus = new EventEmitter(), kv = new Map(), audits = [], lessons = [], sent = [], starts = []
  const faults = new Map()
  const config = { update: { branch: 'main' }, defaultProvider: 'claude', selfRepair: { enabled: true, maxPerDay: 3, workspace: 'worktree', proactive: false, ...settings }, notifications: { imessageTarget: '+15551234567' } }
  const api = await loadModule('src/main/self-repair.ts', {
    electron: { app: { isPackaged: false } },
    './db': { audit: (...a) => audits.push(a), kvGet: (k) => structuredClone(kv.get(k) ?? null), kvSet: (k, v) => kv.set(k, structuredClone(v)) },
    './bus': { bus },
    './rsi-metrics': { recordRsiMetric() {}, rsiStatistics: () => [] },
    './config': { cfg: () => config },
    './env': { readEnvFile: () => ({ SLACK_BOT_TOKEN: 'xoxb-super-secret-token' }) },
    './gateways': { deliver: async (...a) => { sent.push(a) } },
    './faults': {
      recordFault: (input) => fault({ fingerprint: 'discovered', source: input.source, name: input.error.name, message: input.error.message, sample: input.context, assessment: input.assessment }),
      getFault: fp => faults.get(fp),
      reopenInterruptedFaults: () => { for (const f of faults.values()) if (f.status === 'repairing') f.status = 'open' },
      nextDueFault: max => [...faults.values()].find(f => f.status === 'open' && f.nextAttemptAt <= Date.now() && (!max || f.attempts < max)),
      listFaults: ({ status }) => [...faults.values()].filter((f) => !status || f.status === status),
      updateFault: (fp, patch) => { const f = { ...faults.get(fp), ...patch }; faults.set(fp, f); return f }
    },
    './improvement': { noteLesson: (_a, title, text) => lessons.push(`${title}: ${text}`), readImprovement: () => lessons.join('\n') },
    './paths': { paths: { home: r.root } },
    './runs': {
      providerAvailableAt: provider => config.unavailable?.[provider] ?? 0,
      startRun: (input) => { starts.push(input); return { id: `run-${starts.length}` } },
      waitForRun: async (id) => {
        const input = starts.at(-1)
        if (input.title.includes('Scope')) return { id, status: 'succeeded', result: JSON.stringify(assessment), ...config.scopeReply }
        const result = await agent(input, id)
        if (result.status === 'succeeded' && !input.title.includes('Discover') && typeof result.result === 'string' && !result.result.startsWith('{')) result.result = structured(result.result)
        return result
      }
    },
    './updater': { buildEnv: () => process.env, checkForUpdates: async () => ({}), sourceDir: () => r.src }
  })
  const fault = (patch = {}) => { const f = { fingerprint: 'fp1', source: 'crash', cls: 'code', name: 'TypeError', message: 'add() returns wrong sum', sample: 'at add', count: 1, status: 'open', attempts: 0, nextAttemptAt: 0, commit: null, note: null, firstSeen: 0, assessment, ...patch }; faults.set(f.fingerprint, f); return f }
  const settle = async () => { for (let i = 0; i < 600 && (api.repairing() || starts.length === 0 && [...faults.values()].some(f => f.status === 'open' && f.nextAttemptAt <= Date.now())); i++) await new Promise((res) => setTimeout(res, 50)) }
  return { api, bus, kv, audits, lessons, sent, starts, faults, fault, settle, config }
}

const write = (cwd, files) => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), text) } }

test('a due fault is repaired in a worktree, verified, committed and pushed to origin/main', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => { write(input.cwd, fix); return { id, status: 'succeeded', result: 'Done.\nFix add() to sum its arguments' } })
    h.fault()
    h.api.sweepFaults()
    await h.settle()
    const f = h.faults.get('fp1')
    assert.equal(f.status, 'shipped', f.note)
    assert.equal(h.starts[0].kind, 'repair')
    assert.equal(h.starts[0].provider, 'claude')
    assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/main').split('\t')[0], f.commit)
    assert.match(git(r.src, 'log', '-1', '--format=%s', f.commit, '--'), /^Self-repair: Fix add\(\) to sum its arguments$/)
    assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/jarvis/repair-*'), '', 'merged remote branches are cleaned')
    assert.equal(git(r.src, 'worktree', 'list').split('\n').length, 1, 'worktrees are removed')
    assert.match(h.lessons.join('\n'), /Shipped: Fix add/)
    assert.match(h.sent[0][2], /fixed itself/)
  } finally { r.done() }
})

test('changes that do not prove the fix are never pushed', async () => {
  const cases = {
    'nested regression never passes': { ...fix, 'tests/nested/failure.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('fails forever', () => assert.fail('broken'))\n" },
    'no regression test': { 'math.mjs': fix['math.mjs'] },
    'test passes without the fix': { 'math.mjs': fix['math.mjs'], 'tests/math.test.mjs': "import test from 'node:test'\ntest('trivial', () => {})\n" },
    'secret in diff': { ...fix, 'math.mjs': 'export const add = (a, b) => a + b // xoxb-super-secret-token\n' },
    'skipped test': { ...fix, 'tests/smoke.test.mjs': "import test from 'node:test'\ntest.skip('loads', () => {})\ntest('x', () => {})\n" }
  }
  for (const [name, files] of Object.entries(cases)) {
    const r = repos()
    try {
      const before = git(r.src, 'ls-remote', r.origin, 'refs/heads/main')
      const h = await harness(r, (input, id) => { write(input.cwd, files); return { id, status: 'succeeded', result: 'Fix it' } })
      h.fault()
      h.api.sweepFaults()
      await h.settle()
      const f = h.faults.get('fp1')
      assert.equal(f.status, 'open', `${name}: ${f.note}`)
      assert.equal(f.attempts, 1, name)
      assert.ok(f.nextAttemptAt > Date.now(), name)
      assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/main'), before, `${name} must not push`)
      assert.match(h.lessons.join('\n'), /Not shipped/, name)
    } finally { r.done() }
  }
})

test('NOT_A_BUG is ignored, outages do not use up attempts, and the third failure is final', async () => {
  const r = repos()
  try {
    let reply = { status: 'succeeded', result: 'NOT_A_BUG: provider outage' }
    const h = await harness(r, (_input, id) => ({ id, ...reply }), { maxAttempts: 3 })
    h.fault()
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'ignored')

    reply = { status: 'failed', error: 'Claude AI usage limit reached|1759500000' }
    h.fault({ fingerprint: 'fp2' })
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp2').status, 'open')
    assert.equal(h.faults.get('fp2').attempts, 0)

    reply = { status: 'failed', error: 'Implementation failed' }
    h.fault({ fingerprint: 'fp3', attempts: 2 })
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp3').status, 'failed')
    assert.match(h.sent.at(-1)[2], /couldn't fix itself after 3 tries/)
  } finally { r.done() }
})

test('a shipped fix the updater rolled back is reverted on origin and its fault reopened; foreign commits are left alone', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => { write(input.cwd, fix); return { id, status: 'succeeded', result: 'Fix add' } })
    h.fault()
    h.api.sweepFaults(); await h.settle()
    const shipped = h.faults.get('fp1').commit
    h.kv.set('update:failedCommit', shipped)
    h.api.sweepFaults(); await h.settle()
    const f = h.faults.get('fp1')
    assert.equal(f.status, 'open')
    assert.equal(f.commit, null)
    assert.match(f.note, /rolled back by the updater and reverted/)
    const tip = git(r.src, 'ls-remote', r.origin, 'refs/heads/main').split('\t')[0]
    git(r.src, 'fetch', '--quiet', 'origin')
    assert.match(git(r.src, 'log', '-1', '--format=%s', tip, '--'), /^Revert "Self-repair: Fix add"/)
    assert.equal(git(r.src, 'show', `${tip}:math.mjs`), 'export const add = (a, b) => a - b')

    // A rolled-back commit Jarvis didn't ship is marked handled once, without looping or reverting.
    h.kv.set('update:failedCommit', 'f'.repeat(40))
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.kv.get('self-repair:reverted'), 'f'.repeat(40))
    assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/main').split('\t')[0], tip)
  } finally { r.done() }
})

test('verification helpers parse renames and identify skipped tests and leaked secrets', async () => {
  const r = repos()
  try {
    const { api } = await harness(r, () => ({}))
    const changes = api.parseChanges('M\tsrc/main/ops.ts\nR100\tsrc/main/updater.ts\tsrc/main/other.ts\nR090\ttests/a.test.mjs\tsrc/a.mjs')
    assert.deepEqual(changes[1], { status: 'R100', path: 'src/main/other.ts', from: 'src/main/updater.ts' })
    assert.ok(api.weakenedTests(["+test.skip('x', () => {})"]))
    assert.ok(api.weakenedTests(["+test('x', { skip: true }, () => {})"]))
    assert.equal(api.weakenedTests(["+test('skips nothing', () => {})"]), null)
    assert.equal(api.leakedSecret('+x = "abcdefghijklmnop"', ['abcdefghijklmnop']), true)
    assert.equal(api.leakedSecret('+short', ['short']), false)
  } finally { r.done() }
})

test('proactive discovery queues a candidate which independently proves and ships a repair branch', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => {
      if (input.title.includes('Discover')) return { id, status: 'succeeded', result: proposal({ title: 'add returns wrong sum' }) }
      write(input.cwd, fix)
      return { id, status: 'succeeded', result: 'Fix addition' }
    }, { proactive: true, intervalHours: 6 })
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.starts.length, 2)
    assert.ok(h.starts.every(s => s.kind === 'repair' && s.cwd !== r.src))
    assert.equal(h.faults.get('discovered').status, 'shipped')
    assert.equal(h.kv.get('self-repair:started').length, 1, 'discovery does not consume an implementation slice')
    assert.match(h.sent[0][2], /queued an improvement/)
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.starts.length, 2, 'discovery cooldown persists')
  } finally { r.done() }
})

test('discovery edits cannot ship or consume the implementation budget, and disabling prevents shipping', async () => {
  const r = repos()
  try {
    const before = git(r.src, 'ls-remote', r.origin, 'refs/heads/main')
    const h = await harness(r, (input, id) => {
      write(input.cwd, fix)
      return { id, status: 'succeeded', result: input.title.includes('Discover') ? proposal({ none: true }) : structured('NOT_A_BUG: no useful change') }
    }, { proactive: true, maxPerDay: 1 })
    h.api.sweepFaults(); await h.settle()
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.starts.length, 2)
    assert.equal(h.kv.get('self-repair:started').length, 1)
    assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/main'), before)
    const disabled = await harness(r, (input, id) => {
      write(input.cwd, fix)
      disabled.config.selfRepair.enabled = false
      return { id, status: 'succeeded', result: 'Fix addition' }
    })
    disabled.fault(); disabled.api.sweepFaults(); await disabled.settle()
    assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/main'), before)
    assert.equal(disabled.faults.get('fp1').attempts, 0)
    assert.match(disabled.faults.get('fp1').note, /disabled before shipping/)
  } finally { r.done() }
})

test('desktop mode edits the real checkout on a repair branch, pushes it and fast-forwards desktop main', async () => {
  const r = repos()
  try {
    let proposal
    const h = await harness(r, (input, id) => {
      assert.equal(input.cwd, r.src)
      proposal = git(input.cwd, 'branch', '--show-current')
      assert.match(proposal, /^jarvis\/repair-fp1-/)
      write(input.cwd, fix)
      return { id, status: 'succeeded', result: 'Fix desktop addition' }
    }, { workspace: 'checkout' })
    h.fault(); h.api.sweepFaults(); await h.settle()
    const f = h.faults.get('fp1')
    assert.equal(f.status, 'shipped', f.note)
    assert.equal(git(r.src, 'branch', '--show-current'), 'main')
    assert.equal(git(r.src, 'rev-parse', 'HEAD'), f.commit)
    assert.equal(git(r.src, 'ls-remote', r.origin, `refs/heads/${proposal}`), '', 'shipped remote branch is deleted')
    assert.equal(git(r.src, 'branch', '--list', proposal), '', 'merged local branch is deleted')
    assert.deepEqual(h.kv.get('self-repair:cleanup'), [])
    assert.equal(git(r.src, 'status', '--porcelain'), '')
    assert.equal(readFileSync(join(r.src, 'math.mjs'), 'utf8'), fix['math.mjs'])
    assert.ok(h.sent.some(s => s[2].includes('editing its desktop source')))
    assert.ok(h.sent.some(s => s[2].includes('fixed itself')))
  } finally { r.done() }
})

for (const state of ['dirty', 'feature branch', 'unpublished commit']) test(`desktop mode falls back to a worktree when the checkout has ${state}`, async () => {
  const r = repos()
  try {
    if (state === 'dirty') writeFileSync(join(r.src, 'my-work.txt'), 'keep this')
    if (state === 'feature branch') git(r.src, 'switch', '-c', 'my-feature')
    if (state === 'unpublished commit') { writeFileSync(join(r.src, 'my-work.txt'), 'keep this'); git(r.src, 'add', '-A'); git(r.src, 'commit', '-m', 'my work') }
    const before = git(r.src, 'status', '--porcelain'), head = git(r.src, 'rev-parse', 'HEAD'), branch = git(r.src, 'branch', '--show-current')
    const h = await harness(r, (input, id) => {
      assert.notEqual(input.cwd, r.src)
      write(input.cwd, fix)
      return { id, status: 'succeeded', result: 'Fix in fallback worktree' }
    }, { workspace: 'checkout' })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.starts.length, 1)
    assert.equal(h.faults.get('fp1').attempts, 1)
    assert.equal(h.faults.get('fp1').status, 'shipped', h.faults.get('fp1').note)
    assert.equal(h.kv.get('self-repair:started').length, 1)
    assert.equal(git(r.src, 'status', '--porcelain'), before)
    assert.equal(git(r.src, 'rev-parse', 'HEAD'), head)
    assert.equal(git(r.src, 'branch', '--show-current'), branch)
    assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/main').split('\t')[0], h.faults.get('fp1').commit)
  } finally { r.done() }
})

test('a rejected desktop repair preserves staged edits and its branch without changing origin', async () => {
  const r = repos()
  try {
    const before = git(r.src, 'ls-remote', r.origin, 'refs/heads/main')
    const h = await harness(r, (input, id) => {
      write(input.cwd, { 'math.mjs': fix['math.mjs'] })
      return { id, status: 'succeeded', result: 'Fix without a test' }
    }, { workspace: 'checkout' })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'open')
    assert.match(h.faults.get('fp1').note, /No regression test/)
    assert.match(git(r.src, 'branch', '--show-current'), /^jarvis\/repair-/)
    assert.match(git(r.src, 'status', '--porcelain'), /math.mjs/)
    assert.equal(readFileSync(join(r.src, 'math.mjs'), 'utf8'), fix['math.mjs'])
    assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/main'), before)
    assert.ok(h.kv.get('rsi:job:fp1'), 'workspace checkpoint is preserved')
  } finally { r.done() }
})

test('desktop shipping rebases and verifies when origin moves, then includes both changes in desktop main', async () => {
  const r = repos()
  try {
    const other = join(r.root, 'other')
    git(r.root, 'clone', '--quiet', r.origin, other)
    const h = await harness(r, (input, id) => {
      write(input.cwd, fix)
      writeFileSync(join(other, 'remote.txt'), 'concurrent change')
      git(other, 'add', '-A'); git(other, 'commit', '-m', 'remote change'); git(other, 'push', 'origin', 'main')
      return { id, status: 'succeeded', result: 'Fix addition after concurrent change' }
    }, { workspace: 'checkout' })
    h.fault(); h.api.sweepFaults(); await h.settle()
    const f = h.faults.get('fp1')
    assert.equal(f.status, 'shipped', f.note)
    assert.equal(git(r.src, 'branch', '--show-current'), 'main')
    assert.equal(readFileSync(join(r.src, 'remote.txt'), 'utf8'), 'concurrent change')
    assert.equal(git(r.src, 'rev-parse', 'HEAD'), f.commit)
    assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/jarvis/*'), '', 'original and rebased proposal refs are both cleaned')
  } finally { r.done() }
})

test('cleanup failures retain a durable retry without changing a shipped fault back to failed', async () => {
  const r = repos()
  try {
    const hook = join(r.origin, 'hooks', 'pre-receive')
    writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do\n case "$new" in 0000000000000000000000000000000000000000) exit 1;; esac\ndone\n', { mode: 0o755 })
    const h = await harness(r, (input, id) => { write(input.cwd, fix); return { id, status: 'succeeded', result: 'Fix addition' } }, { workspace: 'checkout' })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'shipped')
    assert.equal(h.kv.get('self-repair:cleanup').length, 1)
    assert.equal(git(r.src, 'branch', '--show-current'), 'main')
    rmSync(hook)
    const now = Date.now
    try { Date.now = () => now() + 61_000; h.api.sweepFaults(); await h.settle() } finally { Date.now = now }
    assert.deepEqual(h.kv.get('self-repair:cleanup'), [])
    assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/jarvis/*'), '')
    assert.equal(h.faults.get('fp1').status, 'shipped')
  } finally { r.done() }
})

test('a repair branch another writer advances is preserved during cleanup', async () => {
  const r = repos()
  try {
    const base = git(r.src, 'rev-parse', 'HEAD')
    writeFileSync(join(r.origin, 'hooks', 'post-receive'), `#!/bin/sh\nwhile read old new ref; do\n if [ "$ref" = refs/heads/main ]; then\n  for proposal in $(git for-each-ref --format='%(refname)' refs/heads/jarvis/); do git update-ref "$proposal" ${base}; done\n fi\ndone\n`, { mode: 0o755 })
    const h = await harness(r, (input, id) => { write(input.cwd, fix); return { id, status: 'succeeded', result: 'Fix addition' } }, { workspace: 'checkout' })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'shipped')
    assert.match(git(r.src, 'ls-remote', r.origin, 'refs/heads/jarvis/*'), new RegExp(base))
    assert.ok(h.audits.some(a => a[2].includes('another writer')))
  } finally { r.done() }
})

test('root-cause evidence is retained in commits and lessons with commit credentials redacted', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => {
      write(input.cwd, fix)
      return { id, status: 'succeeded', result: 'ROOT_CAUSE: math.mjs add subtracts; xoxb-super-secret-token\nREGRESSION: math.test.mjs fails before and passes after\nVALIDATION: typecheck and tests pass\nFix addition' }
    })
    h.fault(); h.api.sweepFaults(); await h.settle()
    const log = git(r.src, 'log', '-1', '--format=%B', h.faults.get('fp1').commit)
    assert.match(log, /ROOT_CAUSE: math.mjs add subtracts/)
    assert.match(log, /REGRESSION:/)
    assert.ok(!log.includes('xoxb-super-secret-token'))
    assert.match(h.lessons.join('\n'), /ROOT_CAUSE:/)
  } finally { r.done() }
})


test('RSI can improve formerly protected harness files and package metadata', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => {
      write(input.cwd, { ...fix,
        'src/main/self-repair.ts': 'export const improved = true\n',
        'package.json': JSON.stringify({ type: 'module', scripts: { typecheck: 'node -e 0', test: 'node --test' } })
      })
      assert.doesNotMatch(input.prompt, /protected|1500/)
      return { id, status: 'succeeded', result: 'Improve harness and package metadata' }
    })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'shipped', h.faults.get('fp1').note)
  } finally { r.done() }
})

test('a transient revert push failure retries without marking the rollback handled', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => { write(input.cwd, fix); return { id, status: 'succeeded', result: 'Fix addition' } })
    h.fault(); h.api.sweepFaults(); await h.settle()
    const shipped = h.faults.get('fp1').commit
    const hook = join(r.origin, 'hooks', 'pre-receive')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    h.kv.set('update:failedCommit', shipped)
    h.api.sweepFaults(); await h.settle()
    assert.notEqual(h.kv.get('self-repair:reverted'), shipped)
    assert.equal(h.faults.get('fp1').status, 'shipped')
    rmSync(hook)
    const now = Date.now
    try { Date.now = () => now() + 61_000; h.api.sweepFaults(); await h.settle() } finally { Date.now = now }
    assert.equal(h.kv.get('self-repair:reverted'), shipped)
    assert.equal(h.faults.get('fp1').status, 'open')
  } finally { r.done() }
})

test('discovery uses the small RSI model independently of the default provider', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => {
      assert.equal(input.provider, 'claude')
      assert.equal(input.model, 'sonnet')
      if (input.title.includes('Discover')) return { id, status: 'succeeded', result: proposal() }
      write(input.cwd, fix)
      return { id, status: 'succeeded', result: 'Fix addition' }
    }, { proactive: true })
    h.config.defaultProvider = 'codex'
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('discovered').status, 'shipped')
  } finally { r.done() }
})


test('the triggering scope review selects the large model before implementation', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => {
      assert.equal(input.provider, 'codex'); assert.equal(input.model, 'sol')
      write(input.cwd, fix)
      return { id, status: 'succeeded', result: structured('Fix broad task', { assessment: { ...assessment, size: 'large' } }) }
    })
    h.fault({ assessment: { ...assessment, size: 'large', reason: 'Cross-component change', components: ['math', 'runtime'] } })
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'shipped')
  } finally { r.done() }
})

test('raw one-off faults get a cheap scope review before implementation', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => { write(input.cwd, fix); return { id, status: 'succeeded', result: structured('Fix reviewed fault') } })
    h.fault({ assessment: null }); h.api.sweepFaults(); await h.settle()
    assert.equal(h.starts.length, 2)
    assert.match(h.starts[0].title, /Scope/)
    assert.equal(h.starts[0].model, 'sonnet')
    assert.equal(h.faults.get('fp1').assessment.reason, assessment.reason)
    assert.equal(h.faults.get('fp1').status, 'shipped')
  } finally { r.done() }
})

test('continuation preserves workspace, progress and session while escalation selects GPT', async () => {
  const r = repos()
  try {
    let cwd
    const h = await harness(r, (input, id) => {
      if (!cwd) {
        cwd = input.cwd; write(cwd, { 'math.mjs': fix['math.mjs'] })
        return { id, status: 'succeeded', sessionId: 'review-session', result: structured('Needs broader work', { outcome: 'escalate', progress: 'Addition fixed; regression remains', nextAction: 'Add regression' }) }
      }
      assert.equal(input.cwd, cwd)
      assert.equal(readFileSync(join(cwd, 'math.mjs'), 'utf8'), fix['math.mjs'])
      assert.match(input.prompt, /Addition fixed; regression remains/)
      assert.equal(input.model, 'sol'); assert.equal(input.resumeSession, undefined)
      write(cwd, fix); return { id, status: 'succeeded', result: structured('Fix continued addition') }
    }, { maxPerDay: 0 })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').attempts, 0)
    assert.equal(h.kv.get('rsi:job:fp1').phase, 'working')
    h.faults.get('fp1').nextAttemptAt = 0
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'shipped', h.faults.get('fp1').note)
    assert.equal(h.kv.get('rsi:job:fp1'), null)
    assert.equal(git(r.src, 'worktree', 'list').split('\n').length, 1)
  } finally { r.done() }
})

test('same-model continuation resumes its session and timeouts preserve work without consuming attempts', async () => {
  const r = repos()
  try {
    let slice = 0, cwd
    const h = await harness(r, (input, id) => {
      slice++
      if (slice === 1) {
        cwd = input.cwd; write(cwd, { 'math.mjs': fix['math.mjs'] })
        return { id, status: 'failed', error: 'Timed out after 30 minutes', sessionId: 'slice-session' }
      }
      assert.equal(input.cwd, cwd); assert.equal(input.resumeSession, 'slice-session')
      assert.equal(input.model, 'sonnet')
      write(cwd, fix); return { id, status: 'succeeded', result: structured('Fix resumed addition') }
    })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').attempts, 0)
    h.faults.get('fp1').nextAttemptAt = 0
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'shipped')
  } finally { r.done() }
})

test('an exhausted selected provider routes work to the other RSI model instead of waiting', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => {
      assert.equal(input.model, 'sonnet')
      write(input.cwd, fix); return { id, status: 'succeeded', result: structured('Fix available task', { assessment: { ...assessment, size: 'large' } }) }
    })
    h.config.unavailable = { codex: Date.now() + 3600000 }
    h.fault({ fingerprint: 'large', assessment: { ...assessment, size: 'large' } })
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('large').status, 'shipped', h.faults.get('large').note)
  } finally { r.done() }
})

test('a job waits only when both RSI providers are exhausted', async () => {
  const r = repos()
  try {
    const h = await harness(r, () => assert.fail('no model should start'))
    h.config.unavailable = { codex: Date.now() + 3600000, claude: Date.now() + 1800000 }
    h.fault({ assessment: { ...assessment, size: 'large' } })
    h.api.sweepFaults(); await new Promise(r => setImmediate(r))
    assert.equal(h.faults.get('fp1').attempts, 0)
    assert.ok(h.faults.get('fp1').nextAttemptAt > Date.now())
    assert.equal(h.starts.length, 0)
  } finally { r.done() }
})

test('cleanup can ship with checks and no artificial regression test', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => {
      write(input.cwd, { 'math.mjs': 'export const add = (a, b) => a - b // documented behavior\n' })
      return { id, status: 'succeeded', result: structured('Clarify behavior', { assessment: { ...assessment, validation: 'checks' } }) }
    })
    h.fault({ name: 'Improvement', assessment: { ...assessment, validation: 'checks' } }); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'shipped', h.faults.get('fp1').note)
  } finally { r.done() }
})

test('a missing module on the baseline is not an observed failing assertion', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => {
      write(input.cwd, { 'new.mjs': 'export const value = 1\n', 'tests/new.test.mjs': "import test from 'node:test'\nimport { value } from '../new.mjs'\ntest('new', () => { if (value !== 1) throw Error('bad') })\n" })
      return { id, status: 'succeeded', result: structured('Add module') }
    })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'open')
    assert.match(h.faults.get('fp1').note, /baseline failed to load/)
  } finally { r.done() }
})

test('an interrupted verified push resumes the rebased commit without repeating implementation', async () => {
  const r = repos()
  try {
    const other = join(r.root, 'concurrent'); git(r.root, 'clone', '--quiet', r.origin, other)
    const hook = join(r.origin, 'hooks', 'pre-receive')
    const h = await harness(r, (input, id) => {
      write(input.cwd, fix)
      writeFileSync(join(other, 'concurrent.txt'), 'Keep concurrent change')
      git(other, 'add', '-A'); git(other, 'commit', '-m', 'Concurrent change'); git(other, 'push', '--quiet', 'origin', 'main')
      writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do\n if [ "$ref" = refs/heads/main ]; then exit 1; fi\ndone\n', { mode: 0o755 })
      return { id, status: 'succeeded', result: structured('Fix durable push') }
    })
    h.fault(); h.api.sweepFaults(); await h.settle()
    const job = h.kv.get('rsi:job:fp1')
    assert.equal(job.phase, 'committed'); assert.equal(job.commit, git(job.dir, 'rev-parse', 'HEAD'))
    rmSync(hook); h.faults.get('fp1').nextAttemptAt = 0
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.starts.length, 1, 'shipping resumes without another model process')
    assert.equal(h.faults.get('fp1').status, 'shipped', h.faults.get('fp1').note)
    assert.equal(h.kv.get('rsi:job:fp1'), null)
  } finally { r.done() }
})

const later = async (h, ms) => { const now = Date.now; try { Date.now = () => now() + ms; h.api.sweepFaults(); await h.settle() } finally { Date.now = now } }

test('an attempt that only ever continues is bounded and releases its empty workspace', async () => {
  const r = repos()
  try {
    const h = await harness(r, (_input, id) => ({ id, status: 'succeeded', result: structured('Still investigating', { outcome: 'continue', progress: 'Looked around', nextAction: 'Look more' }) }), { maxPerDay: 0, maxAttempts: 1 })
    h.fault()
    for (let i = 0; i < 20 && h.faults.get('fp1').status === 'open'; i++) { h.faults.get('fp1').nextAttemptAt = 0; h.api.sweepFaults(); await h.settle() }
    assert.equal(h.starts.length, 12)
    assert.equal(h.faults.get('fp1').status, 'failed')
    assert.match(h.faults.get('fp1').note, /12 slices/)
    assert.equal(h.kv.get('rsi:job:fp1'), null)
    assert.equal(git(r.src, 'worktree', 'list').split('\n').length, 1)
    assert.equal(git(r.src, 'branch', '--list', 'jarvis/*'), '', 'an empty repair branch is deleted')
  } finally { r.done() }
})

test('a scope review that fails for a non-provider reason spends an attempt instead of retrying forever', async () => {
  const r = repos()
  try {
    const h = await harness(r, () => assert.fail('implementation must not start'))
    h.config.scopeReply = { status: 'failed', error: 'Timed out after 30 minutes' }
    h.fault({ assessment: null }); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'open')
    assert.equal(h.faults.get('fp1').attempts, 1)
    assert.match(h.faults.get('fp1').note, /Scope review failed/)
    h.config.scopeReply = { status: 'failed', error: 'Claude AI usage limit reached|1759500000' }
    h.fault({ fingerprint: 'fp2', assessment: null }); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp2').attempts, 0, 'outages still wait without spending an attempt')
  } finally { r.done() }
})

test('a settled desktop job returns the checkout to main and keeps stray edits as a local commit', async () => {
  const r = repos()
  try {
    let proposal
    const h = await harness(r, (input, id) => {
      proposal = git(input.cwd, 'branch', '--show-current')
      write(input.cwd, { 'notes.txt': 'scratch investigation' })
      return { id, status: 'succeeded', result: 'NOT_A_BUG: environment problem' }
    }, { workspace: 'checkout' })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'ignored')
    assert.equal(git(r.src, 'branch', '--show-current'), 'main')
    assert.equal(git(r.src, 'status', '--porcelain'), '')
    assert.equal(git(r.src, 'show', `${proposal}:notes.txt`), 'scratch investigation')
    assert.equal(h.kv.get('rsi:job:fp1'), null)
    assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/jarvis/*'), '', 'nothing unshipped is pushed')
  } finally { r.done() }
})

test('a workspace whose base the agent moved is replaced instead of failing every later attempt', async () => {
  const r = repos()
  try {
    const dirs = []
    const h = await harness(r, (input, id) => {
      dirs.push(input.cwd)
      write(input.cwd, fix)
      if (dirs.length === 1) { git(input.cwd, 'add', '-A'); git(input.cwd, 'commit', '--quiet', '-m', 'agent commit') }
      return { id, status: 'succeeded', result: 'Fix addition' }
    }, { maxPerDay: 0 })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.match(h.faults.get('fp1').note, /changed the base commit/)
    h.faults.get('fp1').nextAttemptAt = 0
    h.api.sweepFaults(); await h.settle()
    assert.notEqual(dirs[1], dirs[0])
    assert.equal(h.faults.get('fp1').status, 'shipped', h.faults.get('fp1').note)
  } finally { r.done() }
})

test('a verified commit that no longer applies after origin moves starts over on the new base', async () => {
  const r = repos()
  try {
    const other = join(r.root, 'other'); git(r.root, 'clone', '--quiet', r.origin, other)
    let slice = 0
    const h = await harness(r, (input, id) => {
      slice++
      write(input.cwd, fix)
      if (slice === 1) {
        writeFileSync(join(other, 'math.mjs'), 'export const add = (a, b) => b - a\n')
        git(other, 'add', '-A'); git(other, 'commit', '--quiet', '-m', 'conflicting change'); git(other, 'push', '--quiet', 'origin', 'main')
      }
      return { id, status: 'succeeded', result: 'Fix addition' }
    }, { maxPerDay: 0 })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'open')
    assert.match(h.faults.get('fp1').note, /no longer applies/)
    assert.equal(h.kv.get('rsi:job:fp1'), null, 'the stale job is discarded')
    assert.equal(git(r.src, 'ls-remote', r.origin, 'refs/heads/jarvis/*'), '', 'its published proposal ref is cleaned')
    assert.match(git(r.src, 'branch', '--list', 'jarvis/*'), /jarvis\/repair-fp1/, 'the unshipped commit stays on a local branch')
    h.faults.get('fp1').nextAttemptAt = 0
    h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'shipped', h.faults.get('fp1').note)
    assert.equal(h.starts.length, 2)
  } finally { r.done() }
})

test('a regression test may bring its own fixture to the baseline', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => {
      write(input.cwd, { 'math.mjs': fix['math.mjs'], 'tests/fixtures/sum.json': '{"a":2,"b":3,"sum":5}', 'tests/math.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { readFileSync } from 'node:fs'\nimport { add } from '../math.mjs'\nconst c = JSON.parse(readFileSync(new URL('./fixtures/sum.json', import.meta.url)))\ntest('add sums', () => assert.equal(add(c.a, c.b), c.sum))\n" })
      return { id, status: 'succeeded', result: 'Fix addition with fixture' }
    })
    h.fault(); h.api.sweepFaults(); await h.settle()
    assert.equal(h.faults.get('fp1').status, 'shipped', h.faults.get('fp1').note)
  } finally { r.done() }
})

test('a failing revert backs off and notifies the owner once', async () => {
  const r = repos()
  try {
    const h = await harness(r, (input, id) => { write(input.cwd, fix); return { id, status: 'succeeded', result: 'Fix addition' } })
    h.fault(); h.api.sweepFaults(); await h.settle()
    writeFileSync(join(r.origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    h.kv.set('update:failedCommit', h.faults.get('fp1').commit)
    h.api.sweepFaults(); await h.settle()
    await later(h, 61_000)
    const attempts = () => h.audits.filter(a => a[2].startsWith('Could not revert')).length
    assert.equal(attempts(), 2)
    await later(h, 100_000)
    assert.equal(attempts(), 2, 'the second retry waits two minutes')
    assert.equal(h.sent.filter(s => s[2].includes('could not be reverted')).length, 1)
  } finally { r.done() }
})

test('empty discoveries back off until a proposal is found', async () => {
  const r = repos()
  try {
    const h = await harness(r, (_input, id) => ({ id, status: 'succeeded', result: proposal({ none: true }) }), { proactive: true, intervalHours: 1 })
    const discoveries = () => h.starts.filter(s => s.title.includes('Discover')).length
    h.api.sweepFaults(); await h.settle()
    assert.equal(discoveries(), 1)
    h.kv.set('self-repair:last-discovery', Date.now() - 1.5 * 3_600_000)
    h.api.sweepFaults(); await h.settle()
    assert.equal(discoveries(), 1, 'one empty result doubles the interval')
    h.kv.set('self-repair:last-discovery', Date.now() - 2.1 * 3_600_000)
    h.api.sweepFaults(); await h.settle()
    assert.equal(discoveries(), 2)
    assert.equal(h.kv.get('self-repair:discovery-idle'), 2)
  } finally { r.done() }
})

test('agent-driven discovery worktrees isolate node_modules so mutations cannot touch source node_modules', async () => {
  const r = repos()
  try {
    mkdirSync(join(r.src, 'node_modules', 'sentinel'), { recursive: true })
    writeFileSync(join(r.src, 'node_modules', 'sentinel', 'index.js'), 'export const ok = true\n')
    let sawSymlink = true
    let sawSentinel = false
    const h = await harness(r, (input, id) => {
      const nm = join(input.cwd, 'node_modules')
      sawSymlink = lstatSync(nm).isSymbolicLink()
      sawSentinel = readFileSync(join(nm, 'sentinel', 'index.js'), 'utf8').includes('ok = true')
      // Simulate a rogue discovery agent running npm install or mutating node_modules.
      writeFileSync(join(nm, 'sentinel', 'index.js'), 'export const ok = false // mutated\n')
      mkdirSync(join(nm, 'rogue-pkg'), { recursive: true })
      writeFileSync(join(nm, 'rogue-pkg', 'index.js'), 'rogue')
      return { id, status: 'succeeded', result: proposal({ none: true }) }
    }, { proactive: true, intervalHours: 1 })
    h.api.sweepFaults()
    await h.settle()
    assert.equal(sawSymlink, false, 'agent-driven discovery worktree must use an isolated copy, not a symlink')
    assert.equal(sawSentinel, true, 'copied node_modules should expose source packages')
    assert.equal(readFileSync(join(r.src, 'node_modules', 'sentinel', 'index.js'), 'utf8'), 'export const ok = true\n', 'discovery agent mutations must never touch source node_modules')
    assert.equal(existsSync(join(r.src, 'node_modules', 'rogue-pkg')), false, 'packages written in discovery worktree must not leak into source node_modules')
  } finally { r.done() }
})

test('readonly linkModules symlinks node_modules and worktree removal leaves source intact', async () => {
  const r = repos()
  try {
    mkdirSync(join(r.src, 'node_modules', 'sentinel'), { recursive: true })
    writeFileSync(join(r.src, 'node_modules', 'sentinel', 'index.js'), 'export const ok = true\n')
    const h = await harness(r, (_input, id) => ({ id, status: 'succeeded', result: '{}' }))
    const dir = join(r.root, 'ro-wt')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package-lock.json'), '{}')
    await h.api.linkModules(r.src, dir, 'readonly')
    assert.equal(lstatSync(join(dir, 'node_modules')).isSymbolicLink(), true)
    assert.equal(readFileSync(join(dir, 'node_modules', 'sentinel', 'index.js'), 'utf8'), 'export const ok = true\n')
    rmSync(dir, { recursive: true, force: true })
    assert.equal(readFileSync(join(r.src, 'node_modules', 'sentinel', 'index.js'), 'utf8'), 'export const ok = true\n')
  } finally { r.done() }
})

test('repair worktrees isolate node_modules from mutations while verify runs build and tests', async () => {
  const r = repos()
  try {
    mkdirSync(join(r.src, 'node_modules', 'sentinel'), { recursive: true })
    writeFileSync(join(r.src, 'node_modules', 'sentinel', 'index.js'), 'original')
    // Add a build script so fullChecks() exercises typecheck + tests + build.
    writeFileSync(join(r.src, 'package.json'), JSON.stringify({
      type: 'module',
      scripts: {
        typecheck: 'node -e 0',
        test: 'node --test',
        build: 'node -e "const fs = require(\'node:fs\'); if (!fs.existsSync(\'node_modules/sentinel/index.js\')) process.exit(1)"'
      }
    }))
    git(r.src, 'add', 'package.json')
    git(r.src, 'commit', '--quiet', '-m', 'add build script')
    git(r.src, 'push', '--quiet', 'origin', 'main')

    let repairWasSymlink = true
    const h = await harness(r, (input, id) => {
      const nm = join(input.cwd, 'node_modules')
      repairWasSymlink = lstatSync(nm).isSymbolicLink()
      // Simulate npm install / package mutation inside the repair worktree.
      writeFileSync(join(nm, 'sentinel', 'index.js'), 'mutated-by-repair')
      mkdirSync(join(nm, 'extra-installed-pkg'), { recursive: true })
      writeFileSync(join(nm, 'extra-installed-pkg', 'index.js'), 'extra')
      write(input.cwd, fix)
      return { id, status: 'succeeded', result: 'Done.\nFix add() with isolated node_modules' }
    })
    h.fault()
    h.api.sweepFaults()
    await h.settle()
    const f = h.faults.get('fp1')
    assert.equal(f.status, 'shipped', f.note)
    assert.equal(repairWasSymlink, false, 'repair worktree must use an isolated copy, not a symlink')
    assert.equal(readFileSync(join(r.src, 'node_modules', 'sentinel', 'index.js'), 'utf8'), 'original', 'repair mutations must never touch source node_modules')
    assert.equal(existsSync(join(r.src, 'node_modules', 'extra-installed-pkg')), false, 'packages installed in repair worktree must not leak into source node_modules')
  } finally { r.done() }
})

test('linkModules falls back to npm ci when package-lock.json differs', async () => {
  const r = repos()
  try {
    mkdirSync(join(r.src, 'node_modules', 'sentinel'), { recursive: true })
    writeFileSync(join(r.src, 'node_modules', 'sentinel', 'index.js'), 'from-src')
    const fakeBin = join(r.root, 'fake-bin')
    mkdirSync(fakeBin, { recursive: true })
    const logFile = join(r.root, 'npm-calls.log')
    writeFileSync(join(fakeBin, 'npm'), `#!/bin/sh\necho "$*" >> "${logFile}"\nmkdir -p node_modules\necho "from-ci" > node_modules/.ci-marker\n`, { mode: 0o755 })
    const prevPath = process.env.PATH
    process.env.PATH = `${fakeBin}:${prevPath}`
    try {
      const h = await harness(r, (_input, id) => ({ id, status: 'succeeded', result: '{}' }))
      for (const mode of ['readonly', 'writable']) {
        const dir = join(r.root, `mismatch-${mode}`)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"changed":true}}')
        await h.api.linkModules(r.src, dir, mode)
        assert.equal(lstatSync(join(dir, 'node_modules')).isSymbolicLink(), false, `${mode}: lockfile mismatch must not symlink`)
        assert.equal(existsSync(join(dir, 'node_modules', 'sentinel')), false, `${mode}: lockfile mismatch must not copy stale src node_modules`)
        assert.equal(readFileSync(join(dir, 'node_modules', '.ci-marker'), 'utf8').trim(), 'from-ci', `${mode}: should run npm ci`)
      }
      const calls = readFileSync(logFile, 'utf8').trim().split('\n')
      assert.equal(calls.length, 2)
      assert.ok(calls.every(c => c === 'ci --no-audit --no-fund'))
    } finally {
      process.env.PATH = prevPath
    }
  } finally { r.done() }
})

test('linkModules replaces dangling symlinks, preserves internal .bin symlinks, and handles concurrent calls', async () => {
  const r = repos()
  try {
    mkdirSync(join(r.src, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(r.src, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(r.src, 'node_modules', 'pkg', 'cli.js'), 'console.log("ok")\n')
    symlinkSync('../pkg/cli.js', join(r.src, 'node_modules', '.bin', 'pkg-cli'))

    const h = await harness(r, (_input, id) => ({ id, status: 'succeeded', result: '{}' }))
    const parent = join(r.root, 'concurrent-parent')
    const dir = join(parent, 'wt')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package-lock.json'), '{}')
    // Seed a dangling symlink as if a previous source moved.
    symlinkSync(join(r.root, 'does-not-exist'), join(dir, 'node_modules'))

    await Promise.all([
      h.api.linkModules(r.src, dir, 'writable'),
      h.api.linkModules(r.src, dir, 'writable')
    ])

    assert.equal(lstatSync(join(dir, 'node_modules')).isSymbolicLink(), false)
    assert.equal(lstatSync(join(dir, 'node_modules', '.bin', 'pkg-cli')).isSymbolicLink(), true, 'internal .bin symlinks must be preserved')
    assert.equal(readFileSync(join(dir, 'node_modules', '.bin', 'pkg-cli'), 'utf8'), 'console.log("ok")\n')
    const strayTemps = readdirSync(parent).filter(f => f.startsWith('.node_modules.tmp-'))
    assert.deepEqual(strayTemps, [], 'no staging directories should remain after concurrent linkModules')
  } finally { r.done() }
})
