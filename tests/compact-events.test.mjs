import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import Database from 'better-sqlite3'
import { bothPaths, deferred, loadModule, OPS, opsMocks, tick } from './load-module.mjs'

async function createDb() {
  const sql = new Database(':memory:')
  class Adapter { constructor() { return sql } }
  const db = await loadModule('src/main/db.ts', {
    'better-sqlite3': { default: Adapter },
    './paths': { paths: { db: ':memory:' } },
    './bus': { bus: { emit() {} } }
  })
  db.openDb()
  return { db, sql }
}

function seedRun(db, id, conversationKey = 'ui:test') {
  const now = 1_700_000_000_000
  db.insertRun({
    id,
    title: `Run ${id}`,
    provider: 'claude',
    model: 'sonnet',
    status: 'succeeded',
    trigger: 'ui',
    triggerRef: null,
    conversationKey,
    cwd: '/tmp/repo',
    prompt: 'check logs',
    sessionId: null,
    parentRunId: null,
    result: 'done',
    error: null,
    usage: null,
    createdAt: now,
    startedAt: now,
    finishedAt: now + 100
  })
}

function hookHarness() {
  const states = []
  let stateIdx = 0
  let effects = []
  let cleanups = []
  const react = {
    ...React,
    memo: (fn) => fn,
    useState(initial) {
      const i = stateIdx++
      if (i >= states.length) states.push({ value: typeof initial === 'function' ? initial() : initial })
      const cell = states[i]
      const set = (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }
      return [cell.value, set]
    },
    useEffect(fn, deps) { effects.push({ fn, deps }) }
  }
  let prevDeps = []
  const render = (Component, props) => {
    stateIdx = 0
    effects = []
    const tree = Component(props)
    const nextDeps = []
    const nextCleanups = []
    effects.forEach((eff, idx) => {
      const prev = prevDeps[idx]
      const changed = !prev || !eff.deps || prev.length !== eff.deps.length || eff.deps.some((d, j) => !Object.is(d, prev[j]))
      nextDeps[idx] = eff.deps
      if (changed) {
        if (typeof cleanups[idx] === 'function') cleanups[idx]()
        const c = eff.fn()
        nextCleanups[idx] = typeof c === 'function' ? c : undefined
      } else {
        nextCleanups[idx] = cleanups[idx]
      }
    })
    prevDeps = nextDeps
    cleanups = nextCleanups
    return tree
  }
  return { react, render }
}

function find(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of [node.props?.children].flat(Infinity)) {
    const hit = find(child, predicate)
    if (hit) return hit
  }
  return null
}

function collectText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (typeof node === 'object' && node.props) return collectText(node.props.children)
  return ''
}

test('listEventsMany compact mode filters discarded events, stubs tool_result.output, and preserves full default mode', async () => {
  const { db, sql } = await createDb()
  try {
    seedRun(db, 'r1')
    seedRun(db, 'r2')
    const bigOut = 'line-of-output\n'.repeat(1500)
    db.appendEvent('r1', 'status', { status: 'running' })
    db.appendEvent('r1', 'system', { subtype: 'init', tools: ['Read', 'Bash'] })
    db.appendEvent('r1', 'system', { codexServerRequest: 'approval/request', message: 'Needs permission' })
    db.appendEvent('r1', 'user', { text: 'inspect repo' })
    db.appendEvent('r1', 'thinking', { text: 'checking files' })
    db.appendEvent('r1', 'tool_call', { id: 'tc1', name: 'Bash', input: { command: 'ls' } })
    const resEv1 = db.appendEvent('r1', 'tool_result', { id: 'tc1', output: bigOut, isError: true })
    db.appendEvent('r1', 'tool_call', { id: 'tc2', name: 'Read', input: { file_path: 'a.ts' } })
    db.appendEvent('r1', 'tool_result', { id: 'tc2', output: '', isError: false })
    db.appendEvent('r1', 'usage', { inputTokens: 1000, outputTokens: 200 })
    db.appendEvent('r1', 'approval', { approvalId: 'ap1', tool: 'Bash', status: 'approved' })
    db.appendEvent('r1', 'text', { text: 'All good.' })
    db.appendEvent('r1', 'error', { message: 'minor warning' })
    db.appendEvent('r1', 'status', { status: 'succeeded' })

    // Default (full) mode is unchanged
    const full = db.listEventsMany(['r1', 'r2'])
    assert.equal(full.r1.length, 14)
    assert.deepEqual(full.r2, [])
    assert.equal(full.r1.find((e) => e.seq === resEv1.seq).data.output, bigOut)

    // Compact mode drops status, usage, and non-codexServerRequest system events
    const compact = db.listEventsMany(['r1', 'r2'], { compact: true })
    assert.deepEqual(compact.r2, [])
    assert.deepEqual(
      compact.r1.map((e) => e.type),
      ['system', 'user', 'thinking', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'approval', 'text', 'error']
    )
    // Kept system event is the codexServerRequest one
    assert.equal(compact.r1[0].data.codexServerRequest, 'approval/request')

    // Non-empty large tool_result is stubbed with outputOmitted + isError preserved
    const stub1 = compact.r1.find((e) => e.seq === resEv1.seq)
    assert.deepEqual(stub1.data, { id: 'tc1', isError: true, outputOmitted: true })

    // Empty/short tool_result is returned inline without outputOmitted
    const stub2 = compact.r1.find((e) => e.type === 'tool_result' && e.data.id === 'tc2')
    assert.deepEqual(stub2.data, { id: 'tc2', isError: false, output: '' })

    // getEvent returns the full persisted event by (runId, seq) and null when missing
    const fetched = db.getEvent('r1', resEv1.seq)
    assert.equal(fetched.data.output, bigOut)
    assert.equal(fetched.data.isError, true)
    assert.equal(db.getEvent('r1', 9999), null)
    assert.equal(db.getEvent('missing-run', 1), null)
  } finally {
    sql.close()
  }
})

test('run-ops exposes compact flag on runs_events_many and runs_event_get for lazy output fetch', async () => {
  const { db, sql } = await createDb()
  try {
    seedRun(db, 'r1')
    db.appendEvent('r1', 'status', { status: 'running' })
    const bigPayload = 'full-output-payload-'.repeat(30)
    const resEv = db.appendEvent('r1', 'tool_result', { id: 'tc1', output: bigPayload, isError: false })
    db.appendEvent('r1', 'usage', { inputTokens: 10, outputTokens: 5 })

    const config = await loadModule('src/main/config.ts', { './db': { audit() {} } })
    const mocks = opsMocks()
    delete mocks['./chat-defaults']
    const api = await loadModule(OPS, bothPaths({
      ...mocks,
      electron: { shell: {} },
      './config': { ...config, cfg: () => ({ defaultProvider: 'claude', defaultCwd: '/tmp/repo', providers: { claude: {}, codex: {} } }), files: {} },
      './db': { ...mocks['./db'], ...db },
      './model-commands': { chatModel: () => null, parseModelCommand: () => null },
      './runs': { ...mocks['./runs'], activeRunIds: () => [] },
      './models': { ...mocks['./models'], listModels: async () => ({ models: [], live: false }) },
      './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
    }))

    const full = await api.invoke('runs_events_many', { ids: ['r1'] }, { actor: 'user', admin: true })
    assert.equal(full.r1.length, 3)
    assert.equal(full.r1[1].data.output, bigPayload)

    const compact = await api.invoke('runs_events_many', { ids: ['r1'], compact: true }, { actor: 'user', admin: true })
    assert.equal(compact.r1.length, 1)
    assert.equal(compact.r1[0].data.outputOmitted, true)

    const single = await api.invoke('runs_event_get', { id: 'r1', seq: resEv.seq }, { actor: 'user', admin: true })
    assert.equal(single.data.output, bigPayload)

    // RunDetail's runs_events still returns full events (including status, usage, and full tool_result) for Logs view
    const detailEvents = await api.invoke('runs_events', { id: 'r1' }, { actor: 'user', admin: true })
    assert.equal(detailEvents.length, 3)
    assert.equal(detailEvents[1].data.output, bigPayload)
  } finally {
    sql.close()
  }
})

const LUCIDE_ICONS = Object.fromEntries(
  ['ArrowLeft', 'Brain', 'ChevronRight', 'CircleAlert', 'CircleCheck', 'CornerDownLeft', 'FolderOpen', 'RotateCcw', 'ShieldAlert', 'Snowflake', 'Square', 'TerminalSquare', 'Wrench']
    .map((name) => [name, (props) => React.createElement('span', { 'data-icon': name, ...props })])
)

test('ToolRow lazily fetches full output on expand, caches across toggles, populates CopyButton, and recovers from dropped IPC', async () => {
  const calls = []
  let nextResponse = null
  const h = hookHarness()
  const CopyStub = ({ text }) => React.createElement('button', { 'data-copy': text }, 'Copy')

  const { ToolRow } = await loadModule('src/renderer/src/pages/RunDetail.tsx', {
    react: { default: h.react, ...h.react },
    'react-router-dom': { Link: 'a', useNavigate: () => () => {}, useParams: () => ({}) },
    'react-markdown': { default: ({ children }) => React.createElement('div', null, children) },
    'remark-gfm': { default: () => {} },
    'lucide-react': LUCIDE_ICONS,
    '@/lib/api': {
      call: (op, args) => {
        calls.push({ op, args })
        return nextResponse()
      },
      ea: { open: () => {} },
      useBus: () => {},
      useOp: () => ({ data: null })
    },
    '@/lib/op-refresh': { syncMatchesChannels: () => false },
    '@/lib/format': { duration: () => '', shortPath: (s) => s, tokens: () => '' },
    '@/lib/cx': { cx: (...xs) => xs.filter(Boolean).join(' ') },
    '@/components/NewRun': { ProviderLabel: () => null },
    '@/components/RunLogs': { Logs: () => null },
    '@/components/RunsTable': { TriggerLabel: () => null },
    '@/components/ui': {
      Badge: 'span', Button: 'button', Card: 'div', CopyButton: CopyStub,
      Segmented: 'div', Spinner: () => React.createElement('span', { 'data-spinner': true }),
      Status: 'span', Textarea: 'textarea'
    },
    '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
  })

  const block = {
    kind: 'tool',
    call: { id: 1, runId: 'r1', seq: 5, ts: 100, type: 'tool_call', data: { id: 'tc1', name: 'Bash', input: { command: 'cat big.log' } } },
    result: { id: 2, runId: 'r1', seq: 6, ts: 110, type: 'tool_result', data: { id: 'tc1', isError: false, outputOmitted: true, outputChars: 16500 } }
  }

  // 1. Collapsed: no IPC fetch
  let tree = h.render(ToolRow, { b: block, active: false })
  assert.equal(calls.length, 0)

  // 2. Expand with dropped connection (IPC rejects)
  const dFail = deferred()
  nextResponse = () => dFail.promise
  const toggleBtn = find(tree, (n) => n.type === 'button')
  toggleBtn.props.onClick()
  tree = h.render(ToolRow, { b: block, active: false })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { op: 'runs_event_get', args: { id: 'r1', seq: 6 } })
  assert.match(collectText(tree), /Loading output/)

  dFail.reject(new Error('IPC connection dropped'))
  await tick()
  tree = h.render(ToolRow, { b: block, active: false })
  assert.match(collectText(tree), /IPC connection dropped/)
  const retryBtn = find(tree, (n) => n.type === 'button' && collectText(n) === 'Retry')
  assert.ok(retryBtn, 'Retry button should render on IPC failure')

  // 3. Click Retry -> succeeds with full output and populates CopyButton
  const fullText = 'FULL-TOOL-OUTPUT-12345\n'.repeat(200)
  const dOk = deferred()
  nextResponse = () => dOk.promise
  retryBtn.props.onClick()
  tree = h.render(ToolRow, { b: block, active: false })
  assert.equal(calls.length, 2)
  dOk.resolve({ id: 2, runId: 'r1', seq: 6, ts: 110, type: 'tool_result', data: { id: 'tc1', output: fullText, isError: false } })
  await tick()
  tree = h.render(ToolRow, { b: block, active: false })
  assert.match(collectText(tree), /FULL-TOOL-OUTPUT-12345/)
  const copyNode = find(tree, (n) => n.type === CopyStub)
  assert.equal(copyNode?.props.text, fullText)

  // 4. Collapse and re-expand -> uses cached output, no 3rd IPC call
  find(tree, (n) => n.type === 'button').props.onClick()
  tree = h.render(ToolRow, { b: block, active: false })
  find(tree, (n) => n.type === 'button').props.onClick()
  tree = h.render(ToolRow, { b: block, active: false })
  assert.equal(calls.length, 2)
  assert.match(collectText(tree), /FULL-TOOL-OUTPUT-12345/)
})

test('ToolRow renders full non-omitted output without IPC and handles pruned/null events gracefully', async () => {
  const calls = []
  const h1 = hookHarness()
  const CopyStub = ({ text }) => React.createElement('button', { 'data-copy': text }, 'Copy')
  const makeMocks = (h, responseFn) => ({
    react: { default: h.react, ...h.react },
    'react-router-dom': { Link: 'a', useNavigate: () => () => {}, useParams: () => ({}) },
    'react-markdown': { default: ({ children }) => React.createElement('div', null, children) },
    'remark-gfm': { default: () => {} },
    'lucide-react': LUCIDE_ICONS,
    '@/lib/api': { call: (op, args) => { calls.push({ op, args }); return responseFn() }, ea: { open: () => {} }, useBus: () => {}, useOp: () => ({ data: null }) },
    '@/lib/op-refresh': { syncMatchesChannels: () => false },
    '@/lib/format': { duration: () => '', shortPath: (s) => s, tokens: () => '' },
    '@/lib/cx': { cx: (...xs) => xs.filter(Boolean).join(' ') },
    '@/components/NewRun': { ProviderLabel: () => null },
    '@/components/RunLogs': { Logs: () => null },
    '@/components/RunsTable': { TriggerLabel: () => null },
    '@/components/ui': { Badge: 'span', Button: 'button', Card: 'div', CopyButton: CopyStub, Segmented: 'div', Spinner: 'span', Status: 'span', Textarea: 'textarea' },
    '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
  })

  // Non-omitted (RunDetail / live event): 0 IPC calls
  const mod1 = await loadModule('src/renderer/src/pages/RunDetail.tsx', makeMocks(h1, () => Promise.resolve(null)))
  const fullBlock = {
    kind: 'tool',
    call: { id: 1, runId: 'r1', seq: 1, ts: 1, type: 'tool_call', data: { id: 'tc1', name: 'Read', input: { file_path: 'x.ts' } } },
    result: { id: 2, runId: 'r1', seq: 2, ts: 2, type: 'tool_result', data: { id: 'tc1', output: 'inline-output', isError: false } }
  }
  let t1 = h1.render(mod1.ToolRow, { b: fullBlock, active: false })
  find(t1, (n) => n.type === 'button').props.onClick()
  t1 = h1.render(mod1.ToolRow, { b: fullBlock, active: false })
  assert.equal(calls.length, 0)
  assert.match(collectText(t1), /inline-output/)
  assert.equal(find(t1, (n) => n.type === CopyStub)?.props.text, 'inline-output')

  // Pruned / missing event: returns null -> shows '(output unavailable)'
  const h2 = hookHarness()
  const mod2 = await loadModule('src/renderer/src/pages/RunDetail.tsx', makeMocks(h2, () => Promise.resolve(null)))
  const missingBlock = {
    kind: 'tool',
    call: { id: 3, runId: 'r2', seq: 1, ts: 1, type: 'tool_call', data: { id: 'tc2', name: 'Read', input: { file_path: 'y.ts' } } },
    result: { id: 4, runId: 'r2', seq: 2, ts: 2, type: 'tool_result', data: { id: 'tc2', isError: false, outputOmitted: true, outputChars: 500 } }
  }
  let t2 = h2.render(mod2.ToolRow, { b: missingBlock, active: false })
  find(t2, (n) => n.type === 'button').props.onClick()
  t2 = h2.render(mod2.ToolRow, { b: missingBlock, active: false })
  await tick()
  t2 = h2.render(mod2.ToolRow, { b: missingBlock, active: false })
  assert.equal(calls.length, 1)
  assert.match(collectText(t2), /\(output unavailable\)/)
})
