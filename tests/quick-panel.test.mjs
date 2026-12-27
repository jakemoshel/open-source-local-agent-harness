import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadModule } from './load-module.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const SUMMARY_KEYS = ['createdAt', 'id', 'provider', 'startedAt', 'status', 'title']

function makeRunRow(id, status, createdAt, extra = {}) {
  return {
    id,
    title: extra.title ?? `Title ${id}`,
    provider: extra.provider ?? 'claude',
    model: 'claude-sonnet-4-6',
    status,
    trigger: 'ui',
    triggerRef: null,
    conversationKey: `ui:${id}`,
    cwd: '/tmp',
    prompt: 'P'.repeat(4000),
    sessionId: null,
    parentRunId: null,
    result: status === 'succeeded' ? 'R'.repeat(6000) : null,
    error: status === 'failed' ? 'boom' : null,
    usage: JSON.stringify({ inputTokens: 100, outputTokens: 50, cachedInputTokens: 0 }),
    createdAt,
    startedAt: status === 'queued' ? null : createdAt + 10,
    finishedAt: status === 'succeeded' || status === 'failed' || status === 'cancelled' ? createdAt + 500 : null
  }
}

async function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-qp-test-'))
  try {
    const dbMod = await loadModule('src/main/db.ts', {
      './paths': { paths: { home: dir, db: join(dir, 'jarvis.db'), logs: join(dir, 'logs') } }
    })
    const db = dbMod.openDb()
    const insert = db.prepare(`
      INSERT INTO runs (
        id, title, provider, model, status, trigger, trigger_ref, conversation_key,
        cwd, prompt, session_id, parent_run_id, result, error, usage,
        created_at, started_at, finished_at
      ) VALUES (
        @id, @title, @provider, @model, @status, @trigger, @triggerRef, @conversationKey,
        @cwd, @prompt, @sessionId, @parentRunId, @result, @error, @usage,
        @createdAt, @startedAt, @finishedAt
      )
    `)
    await fn({ db, dbMod, insert })
    dbMod.closeDb?.()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('listActiveRunSummaries projects only RunSummary fields and preserves awaiting_approval -> running -> queued order', async () => {
  await withTempDb(({ dbMod, insert }) => {
    insert.run(makeRunRow('q-old', 'queued', 100))
    insert.run(makeRunRow('q-new', 'queued', 300))
    insert.run(makeRunRow('r-old', 'running', 150))
    insert.run(makeRunRow('r-new', 'running', 400, { provider: 'codex' }))
    insert.run(makeRunRow('w-old', 'awaiting_approval', 50))
    insert.run(makeRunRow('w-new', 'awaiting_approval', 250))
    insert.run(makeRunRow('done-1', 'succeeded', 500))
    insert.run(makeRunRow('fail-1', 'failed', 600))
    insert.run(makeRunRow('stop-1', 'cancelled', 700))

    const active = dbMod.listActiveRunSummaries(150)
    assert.deepEqual(
      active.map((r) => r.id),
      ['w-new', 'w-old', 'r-new', 'r-old', 'q-new', 'q-old']
    )
    for (const row of active) {
      assert.deepEqual(Object.keys(row).sort(), SUMMARY_KEYS)
      assert.equal('prompt' in row, false)
      assert.equal('result' in row, false)
      assert.equal('usage' in row, false)
    }
    assert.equal(active[2].provider, 'codex')
    assert.equal(active[4].startedAt, null)

    const limited = dbMod.listActiveRunSummaries(3)
    assert.deepEqual(limited.map((r) => r.id), ['w-new', 'w-old', 'r-new'])
  })
})

test('listRecentRunSummaries returns newest runs first with compact projection and respects limit', async () => {
  await withTempDb(({ dbMod, insert }) => {
    insert.run(makeRunRow('r1', 'succeeded', 100))
    insert.run(makeRunRow('r2', 'running', 300))
    insert.run(makeRunRow('r3', 'failed', 200))
    insert.run(makeRunRow('r4', 'cancelled', 300))

    const recent = dbMod.listRecentRunSummaries(3)
    assert.deepEqual(recent.map((r) => r.id), ['r4', 'r2', 'r3'])
    for (const row of recent) {
      assert.deepEqual(Object.keys(row).sort(), SUMMARY_KEYS)
    }
  })
})

test('QuickPanel summary queries use runs_status and runs_created indexes', async () => {
  await withTempDb(({ db }) => {
    const activePlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT id, title, provider, status, created_at AS createdAt, started_at AS startedAt
      FROM runs
      WHERE status IN ('awaiting_approval', 'running', 'queued')
      ORDER BY CASE status WHEN 'awaiting_approval' THEN 0 WHEN 'running' THEN 1 ELSE 2 END, created_at DESC, id DESC
      LIMIT ?
    `).all(150).map((r) => r.detail).join(' | ')
    assert.match(activePlan, /USING INDEX runs_status/i)

    const recentPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT id, title, provider, status, created_at AS createdAt, started_at AS startedAt
      FROM runs
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(30).map((r) => r.detail).join(' | ')
    assert.match(recentPlan, /USING INDEX runs_created/i)
  })
})

test('runs_active_summary and runs_recent_summary ops are UI-only and validate limits', async () => {
  await withTempDb(async ({ dbMod, insert }) => {
    insert.run(makeRunRow('a1', 'running', 200))
    insert.run(makeRunRow('d1', 'succeeded', 100))

    const { runOps } = await loadModule('src/main/ops/run-ops.ts', {
      '../db': dbMod,
      '../config': { cfg: () => ({}), configSchema: { parse: (x) => x }, files: {} },
      '../chat-defaults': { chatDefault: () => ({ provider: 'claude' }) },
      '../provider-login': { normalizeLoginCode: () => null },
      '../gateways/commands': { interpretChat: async () => ({}), selectGatewayThread: () => {} },
      '../paths': { paths: { home: '/tmp' } },
      '../runs': {
        activeRunIds: () => [],
        cancelRun: () => false,
        instantReply: () => ({}),
        sendMessage: async () => ({}),
        stageUserReply: () => {},
        startRun: () => ({}),
        steerRun: () => ({}),
        waitForRun: async () => ({})
      },
      '../model-commands': { chatModel: () => null, parseModelCommand: () => null },
      '../concurrency-tracker': { concurrencyTracker: { getActiveFiles: () => [], getConflicts: () => [] } },
      '../models': { listModels: async () => ({ models: [], live: false }), planModelChange: () => ({}) },
      '../context': { markExplicitReset: () => {} },
      '../errors': { UsageError: class UsageError extends Error {} }
    })

    assert.equal(runOps.runs_active_summary.agent, false)
    assert.equal(runOps.runs_recent_summary.agent, false)

    const active = runOps.runs_active_summary.handler(runOps.runs_active_summary.input.parse({}), { actor: 'user' })
    assert.deepEqual(active.map((r) => r.id), ['a1'])

    const recent = runOps.runs_recent_summary.handler(runOps.runs_recent_summary.input.parse({ limit: 1 }), { actor: 'user' })
    assert.deepEqual(recent.map((r) => r.id), ['a1'])

    assert.throws(() => runOps.runs_active_summary.input.parse({ limit: 0 }))
    assert.throws(() => runOps.runs_active_summary.input.parse({ limit: 201 }))
    assert.throws(() => runOps.runs_recent_summary.input.parse({ limit: -1 }))
  })
})

test('affectsActiveList only triggers refreshes for active runs or tracked transitions', async () => {
  const { affectsActiveList } = await loadModule('src/renderer/src/lib/live-state.ts')
  const current = [{ id: 'r1' }, { id: 'r2' }]

  assert.equal(affectsActiveList(null, current), true)
  assert.equal(affectsActiveList({ id: 'r3', status: 'running' }, current), true)
  assert.equal(affectsActiveList({ id: 'r3', status: 'queued' }, current), true)
  assert.equal(affectsActiveList({ id: 'r3', status: 'awaiting_approval' }, current), true)
  assert.equal(affectsActiveList({ id: 'r1', status: 'succeeded' }, current), true)
  assert.equal(affectsActiveList({ id: 'r99', status: 'succeeded' }, current), false)
  assert.equal(affectsActiveList({ id: 'r99', status: 'failed' }, current), false)
  assert.equal(affectsActiveList({ id: 'r99', status: 'cancelled' }, null), false)
})

test('dedicated quick.html build output stays isolated from the main App entry', () => {
  const quickHtmlPath = join(ROOT, 'out/renderer/quick.html')
  if (!existsSync(quickHtmlPath)) return
  const quickHtml = readFileSync(quickHtmlPath, 'utf8')
  const indexHtml = readFileSync(join(ROOT, 'out/renderer/index.html'), 'utf8')

  const mainScript = indexHtml.match(/src="\.\/(assets\/index-[^"]+\.js)"/)?.[1]
  const quickScript = quickHtml.match(/src="\.\/(assets\/quick-[^"]+\.js)"/)?.[1]
  assert.ok(mainScript, 'index.html should reference main index entry')
  assert.ok(quickScript, 'quick.html should reference dedicated quick entry')
  assert.equal(quickHtml.includes(mainScript), false, 'quick.html must not load main index bundle')
})
