import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

const noop = () => null

async function loadRunDetail() {
  return loadModule('src/renderer/src/pages/RunDetail.tsx', {
    react: {
      memo: (c) => c,
      useEffect() {},
      useLayoutEffect() {},
      useMemo: (fn) => fn(),
      useRef: (v) => ({ current: v }),
      useState: (v) => [typeof v === 'function' ? v() : v, () => {}]
    },
    'react-router-dom': { Link: noop, useNavigate: () => () => {}, useParams: () => ({}) },
    'react-markdown': { default: noop },
    'remark-gfm': { default: () => {} },
    'lucide-react': { ArrowLeft: noop, Brain: noop, ChevronRight: noop, CircleAlert: noop, CircleCheck: noop, CornerDownLeft: noop, FolderOpen: noop, RotateCcw: noop, ShieldAlert: noop, Snowflake: noop, Square: noop, TerminalSquare: noop, Wrench: noop },
    '@/lib/api': { call: async () => null, ea: {}, useBus() {}, useOp: () => ({ data: null }) },
    '@/components/NewRun': { ProviderLabel: noop },
    '@/components/RunsTable': { TriggerLabel: noop },
    '@/components/ui': { Badge: noop, Button: noop, Card: noop, CopyButton: noop, Segmented: noop, Spinner: noop, Status: noop, Textarea: noop },
    '@/components/toast': { useAction: () => (fn) => fn(), useToast: () => () => {} }
  })
}

const ev = (seq, type, data) => ({ runId: 'r1', seq, ts: 1700000000000 + seq * 10, type, data })

test('createRunEventStore matches toBlocks, deduplicates seq, and preserves immutable references for React.memo', async () => {
  const { createRunEventStore, toBlocks } = await loadRunDetail()
  const store = createRunEventStore()
  const stream = [
    ev(1, 'user', { text: 'hello' }),
    ev(2, 'thinking', { text: 'hmm' }),
    ev(3, 'tool_call', { id: 'tc1', name: 'Bash', input: { command: 'ls' } }),
    ev(4, 'approval', { approvalId: 'ap1', tool: 'Bash', input: { command: 'ls' }, status: 'pending', rule: 'ask' }),
    ev(5, 'text', { text: 'working on it' })
  ]
  for (const e of stream) assert.equal(store.append(e), true)
  const vAfterInitial = store.version
  // Duplicate seq is ignored with no version bump.
  assert.equal(store.append(ev(3, 'tool_call', { id: 'tc1', name: 'Bash', input: { command: 'ls' } })), false)
  assert.equal(store.version, vAfterInitial)

  const userBefore = store.blocks[0]
  const toolBefore = store.blocks[2]
  const approvalBefore = store.blocks[3]

  // tool_result replaces only the matching tool block with a new object reference.
  const toolRes = ev(6, 'tool_result', { id: 'tc1', output: 'file.txt', isError: false })
  assert.equal(store.append(toolRes), true)
  assert.equal(store.blocks[0], userBefore, 'unrelated blocks keep reference identity for React.memo')
  assert.notEqual(store.blocks[2], toolBefore, 'updated tool block gets a new reference so ToolRow re-renders')
  assert.equal(store.blocks[2].result, toolRes)

  // approval update replaces only the matching approval block with a new object reference and keeps original seq.
  const approvalDone = ev(7, 'approval', { approvalId: 'ap1', tool: 'Bash', status: 'approved' })
  assert.equal(store.append(approvalDone), true)
  assert.notEqual(store.blocks[3], approvalBefore, 'updated approval block gets a new reference so ApprovalBlock re-renders')
  assert.equal(store.blocks[3].ev.seq, 4)
  assert.equal(store.blocks[3].ev.data.status, 'approved')
  assert.deepEqual(store.blocks[3].ev.data.input, { command: 'ls' })

  // Orphan tool_result without matching tool_call creates a synthetic tool block.
  const orphan = ev(8, 'tool_result', { id: 'missing', output: 'orphan', isError: true })
  assert.equal(store.append(orphan), true)
  assert.deepEqual(store.blocks, toBlocks([...stream, toolRes, approvalDone, orphan]))
})

test('createRunEventStore handles out-of-order appends and overlapping history merge on reconnect', async () => {
  const { createRunEventStore, toBlocks } = await loadRunDetail()
  const store = createRunEventStore()

  // Live events arrive before history hydration completes (and slightly out of order).
  assert.equal(store.append(ev(5, 'text', { text: 'done' })), true)
  assert.equal(store.append(ev(4, 'tool_result', { id: 'tc1', output: 'ok', isError: false })), true)

  // History arrives overlapping with live seq 4 and 5, plus missing seqs 1..3.
  const history = [
    ev(1, 'user', { text: 'hi' }),
    ev(2, 'tool_call', { id: 'tc1', name: 'Bash', input: { command: 'pwd' } }),
    ev(3, 'thinking', { text: 'checking' }),
    ev(4, 'tool_result', { id: 'tc1', output: 'ok', isError: false })
  ]
  assert.equal(store.merge(history), true)
  // Re-merging exact same history is a no-op.
  const v = store.version
  assert.equal(store.merge(history), false)
  assert.equal(store.version, v)

  assert.deepEqual(store.events.map((e) => e.seq), [1, 2, 3, 4, 5])
  assert.deepEqual(store.blocks, toBlocks(store.events))
  assert.equal(store.blocks[1].kind, 'tool')
  assert.equal(store.blocks[1].result?.seq, 4)
})

test('createRunEventStore.merge lets persisted history replace raw live payloads on seq collision', async () => {
  const { createRunEventStore } = await loadRunDetail()
  const store = createRunEventStore()

  // Live meeting tool result arrives before persisted history loads.
  store.append(ev(1, 'tool_call', { id: 'm1', name: 'mcp__jarvis__meetings', input: { op: 'meetings_read', args: { id: 'mtg-1' } } }))
  store.append(ev(2, 'tool_result', { id: 'm1', output: 'raw confidential transcript text', isError: false }))

  // Persisted history returns the archive reference for seq 2.
  const redacted = ev(2, 'tool_result', { id: 'm1', output: JSON.stringify({ op: 'meetings_read', meetingId: 'mtg-1', note: 'Meeting content is stored in the Markdown archive, not in harness.db.' }), isError: false })
  assert.equal(store.merge([store.events[0], redacted]), true)
  assert.equal(store.blocks[0].kind, 'tool')
  assert.equal(store.blocks[0].result, redacted)
  assert.ok(!String(store.blocks[0].result.data.output).includes('raw confidential'))
})
