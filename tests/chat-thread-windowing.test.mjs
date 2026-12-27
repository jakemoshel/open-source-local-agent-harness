import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { DatabaseSync } from 'node:sqlite'
import { bothPaths, deferred, loadModule, OPS, opsMocks, tick } from './load-module.mjs'

async function createDb() {
  const sql = new DatabaseSync(':memory:')
  let selectCount = 0
  const origPrepare = sql.prepare.bind(sql)
  sql.prepare = (text) => {
    const st = origPrepare(text)
    const origAll = st.all.bind(st)
    st.all = (...args) => { selectCount++; return origAll(...args) }
    return st
  }
  class Adapter { constructor() { return sql } }
  sql.pragma = (pragma, options) => options?.simple
    ? Object.values(origPrepare(`PRAGMA ${pragma}`).get())[0]
    : sql.exec(`PRAGMA ${pragma}`)
  sql.transaction = (fn) => () => {
    sql.exec('BEGIN')
    try { fn(); sql.exec('COMMIT') } catch (err) { sql.exec('ROLLBACK'); throw err }
  }
  const db = await loadModule('src/main/db.ts', {
    'better-sqlite3': { default: Adapter },
    './paths': { paths: { db: ':memory:' } },
    './bus': { bus: { emit() {} } }
  })
  db.openDb()
  return { db, sql, resetCount: () => { selectCount = 0 }, getCount: () => selectCount }
}

const makeRun = (id, conversationKey, createdAt, extra = {}) => ({
  id,
  title: extra.title ?? `Turn ${id}`,
  provider: 'claude',
  model: 'sonnet',
  status: extra.status ?? 'succeeded',
  trigger: 'ui',
  triggerRef: null,
  conversationKey,
  cwd: '/tmp/repo',
  prompt: extra.prompt ?? `Prompt for ${id}`,
  sessionId: null,
  parentRunId: null,
  result: 'ok',
  error: null,
  usage: null,
  createdAt,
  startedAt: createdAt,
  finishedAt: createdAt + 10
})

function hookHarness() {
  const states = []
  const refs = []
  let stateIdx = 0
  let refIdx = 0
  let effects = []
  let effectDeps = []
  const react = {
    ...React,
    useState(initial) {
      const i = stateIdx++
      if (i >= states.length) states.push({ value: typeof initial === 'function' ? initial() : initial })
      const cell = states[i]
      const set = (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }
      return [cell.value, set]
    },
    useRef(initial) {
      const i = refIdx++
      if (i >= refs.length) refs.push({ current: initial })
      return refs[i]
    },
    useEffect(fn, deps) { effects.push(fn); effectDeps.push(deps) }
  }
  const render = (Component) => {
    stateIdx = 0
    refIdx = 0
    effects = []
    effectDeps = []
    return { tree: Component(), effects, effectDeps }
  }
  return { states, refs, react, render }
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

test('listEventsMany fetches events for many runs in a single SQL query and preserves empty runs and seq order', async () => {
  const { db, sql, resetCount, getCount } = await createDb()
  try {
    const ids = []
    for (let i = 0; i < 50; i++) {
      const id = `r${i}`
      ids.push(id)
      db.insertRun(makeRun(id, 'ui:many', 1000 + i * 10))
      if (i % 5 !== 0) {
        db.appendEvent(id, 'user', { text: `u${i}` }, 1000 + i * 10 + 1)
        db.appendEvent(id, 'text', { text: `a${i}` }, 1000 + i * 10 + 2)
      }
    }

    resetCount()
    assert.deepEqual(db.listEventsMany([]), {})
    assert.equal(getCount(), 0)

    resetCount()
    const res = db.listEventsMany([...ids, 'r1', 'r2'])
    assert.equal(getCount(), 1, 'should execute exactly one SQL query for 50 runs')
    assert.equal(Object.keys(res).length, 50)
    assert.deepEqual(res.r0, [])
    assert.deepEqual(res.r1.map((e) => [e.seq, e.type, e.data.text]), [
      [1, 'user', 'u1'],
      [2, 'text', 'a1']
    ])

    // Verify runs_events_many op routes through listEventsMany
    const config = await loadModule('src/main/config.ts', { './db': { audit() {} } })
    const mocks = opsMocks()
    delete mocks['./chat-defaults']
    const api = await loadModule(OPS, bothPaths({
      ...mocks,
      electron: { shell: {} },
      './config': { ...config, cfg: () => ({ defaultProvider: 'claude' }), files: {} },
      './db': { ...mocks['./db'], ...db },
      './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
    }))
    resetCount()
    const opRes = await api.invoke('runs_events_many', { ids: ids.slice(0, 20) }, { actor: 'user', admin: true })
    assert.equal(getCount(), 1)
    assert.equal(Object.keys(opRes).length, 20)
    assert.equal(opRes.r1.length, 2)
  } finally {
    sql.close()
  }
})

test('Chat opens only the newest 20 turns and lazy-loads earlier pages while preserving scroll position', async () => {
  const allRuns = Array.from({ length: 55 }, (_, i) => makeRun(`r${i}`, 'ui:long', 10_000 + i * 1000))
  const calls = []
  const h = hookHarness()
  const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
    react: h.react,
    'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ key: 'ui:long' }), Link: () => null },
    '@/lib/api': {
      ea: {},
      useOp: () => ({ data: null }),
      useBus() {},
      call: async (op, args) => {
        calls.push({ op, args })
        if (op === 'chat_model_get') return { provider: 'claude' }
        if (op === 'runs_list') {
          const filtered = allRuns
            .filter((r) => r.conversationKey === args.conversationKey && (args.before === undefined || r.createdAt < args.before))
            .sort((a, b) => b.createdAt - a.createdAt)
          return filtered.slice(0, args.limit)
        }
        if (op === 'runs_events_many') {
          return Object.fromEntries(args.ids.map((id) => [id, [{ id: 1, runId: id, seq: 1, ts: 1, type: 'user', data: { text: id } }]]))
        }
        return {}
      }
    },
    '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
  })

  // Initial open
  let { effects } = h.render(Chat)
  const scrollerEl = { scrollHeight: 2000, scrollTop: 0, clientHeight: 600, querySelector: () => null }
  h.refs[0].current = scrollerEl
  effects[1]()
  await tick()
  await tick()

  assert.equal(h.states[0].value.length, 20, 'initial window loads 20 newest turns')
  assert.equal(h.states[0].value[0].id, 'r35')
  assert.equal(h.states[0].value[19].id, 'r54')
  assert.equal(h.states[8].value, true, 'hasOlder is true when more turns exist')
  const firstEventsCall = calls.find((c) => c.op === 'runs_events_many')
  assert.equal(firstEventsCall.args.ids.length, 20, 'runs_events_many only requested for 20 newest runs')

  // Initial scroll sticks to bottom
  let rendered = h.render(Chat)
  rendered.effects[3]()
  assert.equal(scrollerEl.scrollTop, 2000)

  // User scrolls up and clicks "Show earlier turns"
  scrollerEl.scrollTop = 80
  const showEarlier = find(rendered.tree, (n) => n.props?.children === 'Show earlier turns')
  assert.ok(showEarlier, 'Show earlier turns button is rendered')
  await showEarlier.props.onClick()
  await tick()

  assert.equal(h.states[0].value.length, 40, 'second page prepends 20 more turns')
  assert.equal(h.states[0].value[0].id, 'r15')
  assert.equal(h.states[1].value.r15.store.events[0].runId, 'r15')
  assert.equal(h.states[8].value, true, 'still more older turns remain')

  // Simulate DOM growing by +1800px after prepend; scroll effect must preserve viewport position
  scrollerEl.scrollHeight = 3800
  rendered = h.render(Chat)
  rendered.effects[3]()
  assert.equal(scrollerEl.scrollTop, 80 + 1800, 'scroll position preserved across prepend')

  // Load final 15 turns
  const showEarlier2 = find(rendered.tree, (n) => n.props?.children === 'Show earlier turns')
  await showEarlier2.props.onClick()
  await tick()
  assert.equal(h.states[0].value.length, 55)
  assert.equal(h.states[0].value[0].id, 'r0')
  assert.equal(h.states[8].value, false, 'hasOlder clears on last page')
})

test('deep link (?run=<oldId>) and search jump (?q=<term>) page back to older turns and scroll into view', async () => {
  const allRuns = Array.from({ length: 50 }, (_, i) =>
    makeRun(`r${i}`, 'ui:deep', 10_000 + i * 1000, { prompt: i === 5 ? 'quarterly budget needle' : `turn ${i}` })
  )
  const originalWindow = globalThis.window
  for (const [label, hash, expectedId] of [
    ['deep link run', '#/chat/ui%3Adeep?run=r4', 'r4'],
    ['search jump query', '#/chat/ui%3Adeep?q=budget+needle', 'r5']
  ]) {
    globalThis.window = { location: { search: '', hash }, addEventListener() {}, removeEventListener() {} }
    try {
      const h = hookHarness()
      const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
        react: h.react,
        'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ key: 'ui:deep' }), Link: () => null },
        '@/lib/api': {
          ea: {},
          useOp: () => ({ data: null }),
          useBus() {},
          call: async (op, args) => {
            if (op === 'chat_model_get') return { provider: 'claude' }
            if (op === 'runs_list') {
              return allRuns
                .filter((r) => args.before === undefined || r.createdAt < args.before)
                .sort((a, b) => b.createdAt - a.createdAt)
                .slice(0, args.limit)
            }
            if (op === 'runs_events_many') return Object.fromEntries(args.ids.map((id) => [id, []]))
            return {}
          }
        },
        '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
      })

      let { effects } = h.render(Chat)
      let scrolledTo = null
      h.refs[0].current = {
        scrollHeight: 5000,
        scrollTop: 0,
        clientHeight: 600,
        querySelector: (sel) => sel.includes(expectedId) ? { scrollIntoView: (opts) => { scrolledTo = { sel, opts } } } : null
      }
      effects[1]()
      for (let i = 0; i < 6; i++) await tick()

      assert.ok(h.states[0].value.some((r) => r.id === expectedId), `${label}: target run loaded`)
      const after = h.render(Chat)
      after.effects[3]()
      assert.ok(scrolledTo && scrolledTo.sel.includes(expectedId), `${label}: scrolled target turn into view`)
    } finally {
      globalThis.window = originalWindow
    }
  }
})

test('in-flight streaming on newest turn and dropped-IPC recovery on loadOlder work cleanly', async () => {
  const allRuns = Array.from({ length: 30 }, (_, i) =>
    makeRun(`r${i}`, 'ui:stream', 10_000 + i * 1000, { status: i === 29 ? 'running' : 'succeeded' })
  )
  let failNextOlder = true
  let busHandler = null
  const h = hookHarness()
  const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
    react: h.react,
    'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ key: 'ui:stream' }), Link: () => null },
    '@/lib/api': {
      ea: {},
      useOp: () => ({ data: null }),
      useBus(_channels, fn) { busHandler = fn },
      call: async (op, args) => {
        if (op === 'chat_model_get') return { provider: 'claude' }
        if (op === 'runs_list') {
          if (args.before !== undefined && failNextOlder) {
            failNextOlder = false
            throw new Error('IPC connection dropped')
          }
          return allRuns
            .filter((r) => args.before === undefined || r.createdAt < args.before)
            .sort((a, b) => b.createdAt - a.createdAt)
            .slice(0, args.limit)
        }
        if (op === 'runs_events_many') return Object.fromEntries(args.ids.map((id) => [id, []]))
        return {}
      }
    },
    '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
  })

  let { effects } = h.render(Chat)
  effects[1]()
  await tick()
  await tick()

  // Live streaming arrives on the newest turn (r29)
  busHandler('run:delta', { runId: 'r29', text: 'streaming chunk ' })
  busHandler('run:delta', { runId: 'r29', text: '2' })
  assert.equal(h.states[2].value.r29, 'streaming chunk 2')

  // First loadOlder fails (dropped IPC): state recovers cleanly and streaming is untouched
  let rendered = h.render(Chat)
  const btn = find(rendered.tree, (n) => n.props?.children === 'Show earlier turns')
  await btn.props.onClick()
  await tick()
  assert.equal(h.states[9].value, false, 'loadingOlder resets after error')
  assert.equal(h.states[8].value, true, 'hasOlder stays true for retry')
  assert.equal(h.states[0].value.length, 20)
  assert.equal(h.states[2].value.r29, 'streaming chunk 2')

  // Retry succeeds
  rendered = h.render(Chat)
  const retryBtn = find(rendered.tree, (n) => n.props?.children === 'Show earlier turns')
  await retryBtn.props.onClick()
  await tick()
  assert.equal(h.states[0].value.length, 30)
  assert.equal(h.states[8].value, false)
  assert.equal(h.states[2].value.r29, 'streaming chunk 2', 'streaming delta preserved after loading older turns')
})

test('switching threads mid-loadOlder discards late older page response', async () => {
  const allRuns = Array.from({ length: 30 }, (_, i) => makeRun(`r${i}`, 'ui:a', 10_000 + i * 1000))
  const pendingOlder = deferred()
  let activeKey = 'ui:a'
  const h = hookHarness()
  const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
    react: h.react,
    'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ key: activeKey }), Link: () => null },
    '@/lib/api': {
      ea: {},
      useOp: () => ({ data: null }),
      useBus() {},
      call: async (op, args) => {
        if (op === 'chat_model_get') return { provider: 'claude' }
        if (op === 'runs_list') {
          if (args.before !== undefined) return pendingOlder.promise
          return allRuns.filter((r) => r.conversationKey === args.conversationKey).sort((a, b) => b.createdAt - a.createdAt).slice(0, args.limit)
        }
        if (op === 'runs_events_many') return Object.fromEntries(args.ids.map((id) => [id, []]))
        return {}
      }
    },
    '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
  })

  let { effects } = h.render(Chat)
  effects[1]()
  await tick()
  await tick()

  let rendered = h.render(Chat)
  const btn = find(rendered.tree, (n) => n.props?.children === 'Show earlier turns')
  const loadingPromise = btn.props.onClick()

  // Switch to ui:b before ui:a's older page resolves
  activeKey = 'ui:b'
  rendered = h.render(Chat)
  rendered.effects[1]()
  await tick()
  pendingOlder.resolve(allRuns.slice(0, 10).reverse())
  await loadingPromise
  await tick()

  assert.equal(h.states[0].value.length, 0, 'late older page from ui:a must not pollute ui:b')
})

test('runs_list and Chat pagination are tie-safe when >20 runs share identical created_at across page boundaries', async () => {
  const { db, sql } = await createDb()
  try {
    const tiedTs = 1_700_000_000_000
    const total = 45
    for (let i = 0; i < total; i++) {
      const id = `r${String(i).padStart(3, '0')}`
      db.insertRun(makeRun(id, 'ui:tied', tiedTs))
      db.appendEvent(id, 'user', { text: `msg ${id}` }, tiedTs)
    }

    const config = await loadModule('src/main/config.ts', { './db': { audit() {} } })
    const mocks = opsMocks()
    delete mocks['./chat-defaults']
    const api = await loadModule(OPS, bothPaths({
      ...mocks,
      electron: { shell: {} },
      './config': { ...config, cfg: () => ({ defaultProvider: 'claude' }), files: {} },
      './db': { ...mocks['./db'], ...db },
      './model-commands': { chatModel: () => null, parseModelCommand: () => null },
      './granola-sync': {}, './terminal': {}, './phone': {}, './doctor': {}
    }))

    const h = hookHarness()
    const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
      react: h.react,
      'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ key: 'ui:tied' }), Link: () => null },
      '@/lib/api': {
        ea: {},
        useOp: () => ({ data: null }),
        useBus() {},
        call: (op, args) => api.invoke(op, args, { actor: 'user', admin: true })
      },
      '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
    })

    // Initial window: newest 20 (r025..r044)
    let { effects } = h.render(Chat)
    effects[1]()
    await tick()
    await tick()
    assert.equal(h.states[0].value.length, 20)
    assert.equal(h.states[0].value[0].id, 'r025')
    assert.equal(h.states[0].value[19].id, 'r044')
    assert.equal(h.states[8].value, true)

    // Page 2: r005..r024 (all same created_at!)
    let rendered = h.render(Chat)
    await find(rendered.tree, (n) => n.props?.children === 'Show earlier turns').props.onClick()
    await tick()
    assert.equal(h.states[0].value.length, 40)
    assert.equal(h.states[0].value[0].id, 'r005')
    assert.equal(h.states[8].value, true)

    // Page 3: r000..r004
    rendered = h.render(Chat)
    await find(rendered.tree, (n) => n.props?.children === 'Show earlier turns').props.onClick()
    await tick()
    assert.equal(h.states[0].value.length, total)
    assert.equal(h.states[8].value, false)

    const loadedIds = h.states[0].value.map((r) => r.id)
    const expectedIds = Array.from({ length: total }, (_, i) => `r${String(i).padStart(3, '0')}`)
    assert.deepEqual(loadedIds, expectedIds, 'every tied-timestamp run is loaded exactly once in order')
  } finally {
    sql.close()
  }
})

test('deep-link/search paging never exceeds runs_events_many 500-ID limit on >500-turn threads', async () => {
  const allRuns = Array.from({ length: 600 }, (_, i) => makeRun(`r${i}`, 'ui:huge', 10_000 + i * 1000))
  const originalWindow = globalThis.window
  globalThis.window = { location: { search: '', hash: '#/chat/ui%3Ahuge?q=nonexistent-needle' }, addEventListener() {}, removeEventListener() {} }
  let maxIdsSent = 0
  try {
    const h = hookHarness()
    const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
      react: h.react,
      'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ key: 'ui:huge' }), Link: () => null },
      '@/lib/api': {
        ea: {},
        useOp: () => ({ data: null }),
        useBus() {},
        call: async (op, args) => {
          if (op === 'chat_model_get') return { provider: 'claude' }
          if (op === 'runs_list') {
            return allRuns
              .filter((r) => args.before === undefined || r.createdAt < args.before || (r.createdAt === args.before && r.id < args.beforeId))
              .sort((a, b) => b.createdAt - a.createdAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0))
              .slice(0, args.limit)
          }
          if (op === 'runs_events_many') {
            maxIdsSent = Math.max(maxIdsSent, args.ids.length)
            if (args.ids.length > 500) throw new Error('Too big: expected array to have <=500 items')
            return Object.fromEntries(args.ids.map((id) => [id, [{ id: 1, runId: id, seq: 1, ts: 1, type: 'user', data: { text: id } }]]))
          }
          return {}
        }
      },
      '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
    })

    const { effects } = h.render(Chat)
    effects[1]()
    for (let i = 0; i < 35; i++) await tick()

    assert.equal(maxIdsSent, 500, 'caps deep-link search load at 500 runs so runs_events_many succeeds')
    assert.equal(Object.keys(h.states[1].value).length, 500, 'events populated instead of blank transcript')
  } finally {
    globalThis.window = originalWindow
  }
})

test('clicking a sidebar search result for the already-open chat jumps without discarding composer settings', async () => {
  const allRuns = Array.from({ length: 25 }, (_, i) =>
    makeRun(`r${i}`, 'ui:same', 10_000 + i * 1000, i === 2 ? 'Q4 budget spreadsheet' : `turn ${i}`)
  )
  let modelGetCalls = 0
  let sync
  const originalWindow = globalThis.window
  globalThis.window = { location: { search: '', hash: '#/chat/ui%3Asame' }, addEventListener() {}, removeEventListener() {} }
  try {
    const h = hookHarness()
    const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
      react: h.react,
      'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ key: 'ui:same' }), Link: () => null },
      '@/lib/api': {
        ea: {},
        useOp: () => ({ data: null }),
        useBus(channels, handler) {
          if (channels.length === 1 && channels[0] === 'window:sync') sync = handler
        },
        call: async (op, args) => {
          if (op === 'chat_model_get') {
            modelGetCalls++
            return { provider: 'claude', model: 'sonnet', effort: 'low' }
          }
          if (op === 'runs_list') {
            return allRuns
              .filter((r) => args.before === undefined || r.createdAt < args.before || (r.createdAt === args.before && r.id < args.beforeId))
              .sort((a, b) => b.createdAt - a.createdAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0))
              .slice(0, args.limit)
          }
          if (op === 'runs_events_many') {
            return Object.fromEntries(args.ids.map((id) => [id, [{ id: 1, runId: id, seq: 1, ts: 1, type: 'user', data: { text: id } }]]))
          }
          return {}
        }
      },
      '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
    })

    const first = h.render(Chat)
    first.effects[1]()
    for (let i = 0; i < 4; i++) await tick()
    assert.equal(modelGetCalls, 1)
    assert.equal(h.states[0].value.length, 20)

    // User edits unsent composer settings before clicking a search result for the same chat
    h.states[3].value = 'codex'
    h.states[4].value = 'gpt-5'
    h.states[5].value = 'high'
    h.states[6].value = '/custom/workdir'

    globalThis.window.location.hash = '#/chat/ui%3Asame?q=budget'
    const second = h.render(Chat)
    assert.notDeepEqual(first.effectDeps[1], second.effectDeps[1], 'loadThread effect deps change when ?q= changes on the same chat key')

    second.effects[1]()
    for (let i = 0; i < 6; i++) await tick()

    assert.ok(h.states[0].value.some((r) => r.id === 'r2'), 'pages back to include matching older turn')
    assert.equal(modelGetCalls, 1, 'does not re-fetch chat_model_get on same-chat search')
    assert.equal(h.states[3].value, 'codex', 'preserves unsent provider selection')
    assert.equal(h.states[4].value, 'gpt-5', 'preserves unsent model selection')
    assert.equal(h.states[5].value, 'high', 'preserves unsent effort selection')
    assert.equal(h.states[6].value, '/custom/workdir', 'preserves unsent cwd selection')

    // Clearing the sidebar search and reopening the same chat scrolls back to the latest turn
    const scrollerEl = { scrollHeight: 4200, scrollTop: 300, clientHeight: 600 }
    h.refs[0].current = scrollerEl
    globalThis.window.location.hash = '#/chat/ui%3Asame'
    const third = h.render(Chat)
    third.effects[1]()
    assert.equal(scrollerEl.scrollTop, 4200, 'scrolls back to latest turn when reopening same chat without ?q=')
    assert.equal(h.states[3].value, 'codex', 'still preserves unsent composer settings')

    h.states[2].value = { r24: 'unfinished preview' }
    allRuns.push(makeRun('r25', 'ui:same', 35_000))
    sync('window:sync', ['config:changed'])
    await tick()
    assert.equal(h.states[0].value.some((r) => r.id === 'r25'), false)

    sync('window:sync', ['run:update'])
    for (let i = 0; i < 4; i++) await tick()
    assert.ok(h.states[0].value.some((r) => r.id === 'r25'), 'reloads newly available turns')
    assert.ok(h.states[0].value.some((r) => r.id === 'r2'), 'keeps older loaded turns')
    assert.equal(h.states[1].value.r25.store.events[0].data.text, 'r25')
    assert.equal(h.states[2].value.r24, '', 'clears a completed run’s stale preview')
    assert.equal(modelGetCalls, 1)
    assert.deepEqual(h.states.slice(3, 7).map((s) => s.value), ['codex', 'gpt-5', 'high', '/custom/workdir'])
  } finally {
    globalThis.window = originalWindow
  }
})

test('pendingJump waits until transcript events finish loading before calling scrollIntoView', async () => {
  const allRuns = Array.from({ length: 25 }, (_, i) => makeRun(`r${i}`, 'ui:wait', 10_000 + i * 1000))
  const eventsDeferred = deferred()
  const originalWindow = globalThis.window
  globalThis.window = { location: { search: '', hash: '#/chat/ui%3Await?run=r2' }, addEventListener() {}, removeEventListener() {} }
  try {
    const h = hookHarness()
    const { Chat } = await loadModule('src/renderer/src/pages/Chat.tsx', {
      react: h.react,
      'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ key: 'ui:wait' }), Link: () => null },
      '@/lib/api': {
        ea: {},
        useOp: () => ({ data: null }),
        useBus() {},
        call: async (op, args) => {
          if (op === 'chat_model_get') return { provider: 'claude' }
          if (op === 'runs_list') {
            return allRuns
              .filter((r) => args.before === undefined || r.createdAt < args.before || (r.createdAt === args.before && r.id < args.beforeId))
              .sort((a, b) => b.createdAt - a.createdAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0))
              .slice(0, args.limit)
          }
          if (op === 'runs_events_many') return eventsDeferred.promise
          return {}
        }
      },
      '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
    })

    let scrollCalls = 0
    const scrollerEl = {
      scrollHeight: 5000,
      scrollTop: 0,
      clientHeight: 600,
      querySelector: (sel) => sel.includes('r2') ? { scrollIntoView: () => { scrollCalls++ } } : null
    }
    const { effects } = h.render(Chat)
    h.refs[0].current = scrollerEl
    effects[1]()
    for (let i = 0; i < 6; i++) await tick()

    // Runs are loaded, but events are still pending: scrollIntoView must NOT fire early
    assert.ok(h.states[0].value.some((r) => r.id === 'r2'))
    h.render(Chat).effects[3]()
    assert.equal(scrollCalls, 0, 'does not scroll before events render')

    // Now events arrive: scrollIntoView fires once
    eventsDeferred.resolve(Object.fromEntries(allRuns.map((r) => [r.id, [{ id: 1, runId: r.id, seq: 1, ts: 1, type: 'user', data: { text: r.id } }]])))
    await tick()
    await tick()
    h.render(Chat).effects[3]()
    assert.equal(scrollCalls, 1, 'scrolls target turn into view once events are loaded')
  } finally {
    globalThis.window = originalWindow
  }
})

