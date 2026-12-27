import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowUp, Calendar, ChevronRight, FolderOpen, Hash, MessageSquare, MonitorSmartphone, Plus, RotateCcw, Search, Square } from 'lucide-react'
import type { ConversationSummary, HarnessConfig, LiveDelta, ProviderId, Run, RunEvent, RunTrigger } from '@shared/types'
import { call, useBus, useOp } from '@/lib/api'
import { createDeltaBuffer, needsConversationReload, patchConversationSummaries, type DeltaBuffer } from '@/lib/live-state'
import { syncMatchesChannels } from '@/lib/op-refresh'
import { EffortSelect, ModelSelect } from '@/components/ModelPicker'
import { ago, duration, shortPath, tokens } from '@/lib/format'
import { cx } from '@/lib/cx'
import { ClaudeMark, CodexMark } from '@/components/NewRun'
import { Button, Mark, StatusDot } from '@/components/ui'
import { useAction, useToast } from '@/components/toast'
import { ACTIVE, type Block, type RunEventStore, Transcript, createRunEventStore } from './RunDetail'

const sourceIcon: Partial<Record<RunTrigger, React.ReactNode>> = {
  ui: <MonitorSmartphone className="size-3.5" />,
  slack: <Hash className="size-3.5" />,
  imessage: <MessageSquare className="size-3.5" />,
  schedule: <Calendar className="size-3.5" />
}

const sourceLabel: Record<RunTrigger, string> = { ui: 'App', imessage: 'iMessage', slack: 'Slack', schedule: 'Schedules', imported: 'Imported', agent: 'Agent', bench: 'Benchmark', webhook: 'Webhook', mcp: 'Agent via MCP' }

const SUGGESTIONS = [
  'What’s on my plate today?',
  'Brief me every weekday at 8am',
  'Run diagnostics',
  'Which skills look stale?'
]

type Grouping = 'date' | 'source'
interface Group { id: string; label: string; chats: ConversationSummary[] }

/** Per-window conveniences; storage can be unavailable, and the sidebar works the same without it. */
function stored<T>(key: string, fallback: T): T {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) as T : fallback } catch { return fallback }
}
function store(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* not persisted */ }
}

/** Long groups show their newest chats; the rest are one click away. */
const PREVIEW = 8
/** Threads open on their newest turns; older pages load on demand to keep DOM and IPC bounded. */
const THREAD_PAGE_SIZE = 20
/** Initial page (20) + 24 extra pages = 500 runs, matching runs_events_many's 500-ID limit. */
const MAX_DEEP_LINK_PAGES = 24
/** Background and imported threads start folded so live chats stay in view. */
const FOLDED_BY_DEFAULT = ['source:imported', 'source:bench', 'source:agent']

function compareRuns(a: Run, b: Run): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function mergeRuns(prev: Run[], incoming: Run[]): Run[] {
  const seen = new Set(incoming.map((r) => r.id))
  return [...incoming, ...prev.filter((x) => !seen.has(x.id))].sort(compareRuns)
}

function deepLinkTarget(): { runId: string | null; query: string | null } {
  if (typeof window === 'undefined' || !window.location) return { runId: null, query: null }
  const search = new URLSearchParams(window.location.search ?? '')
  const hash = window.location.hash ?? ''
  const qIdx = hash.indexOf('?')
  const hashParams = qIdx >= 0 ? new URLSearchParams(hash.slice(qIdx + 1)) : null
  const hashRun = hash.match(/#run-([^&#?]+)/)
  return {
    runId: search.get('run') || hashParams?.get('run') || (hashRun ? decodeURIComponent(hashRun[1]) : null),
    query: search.get('q') || hashParams?.get('q') || null
  }
}

function groupChats(chats: ConversationSummary[], by: Grouping): Group[] {
  // Running chats sit on top whatever the grouping, like an inbox's unread section.
  const running = chats.filter((c) => ACTIVE.has(c.lastStatus))
  const rest = chats.filter((c) => !ACTIVE.has(c.lastStatus))
  const groups: Group[] = running.length ? [{ id: 'running', label: 'Running', chats: running }] : []
  if (by === 'source') {
    for (const [source, label] of Object.entries(sourceLabel)) groups.push({ id: `source:${source}`, label, chats: rest.filter((c) => c.source === source) })
  } else {
    const day = new Date()
    day.setHours(0, 0, 0, 0)
    const today = day.getTime()
    const DAY = 86_400_000
    const spans: [string, string, number][] = [['today', 'Today', today], ['yesterday', 'Yesterday', today - DAY], ['week', 'Previous 7 days', today - 7 * DAY], ['month', 'Previous 30 days', today - 30 * DAY], ['older', 'Older', -Infinity]]
    const byDate: Group[] = spans.map(([id, label]) => ({ id: `date:${id}`, label, chats: [] }))
    for (const c of rest) byDate[spans.findIndex(([, , from]) => c.updatedAt >= from)].chats.push(c)
    groups.push(...byDate)
  }
  return groups.filter((g) => g.chats.length)
}

const DEFAULT_SOURCE_ICON = <MonitorSmartphone className="size-3.5" />

const SidebarRow = memo(function SidebarRow({
  chat,
  isActive,
  query
}: {
  chat: ConversationSummary
  isActive: boolean
  query: string
}) {
  return (
    <Link
      to={query ? `/chat/${encodeURIComponent(chat.key)}?q=${encodeURIComponent(query)}` : `/chat/${encodeURIComponent(chat.key)}`}
      title={`${chat.title}\n${sourceLabel[chat.source] ?? chat.source} · ${chat.turns} turn${chat.turns === 1 ? '' : 's'}`}
      className={cx('flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px]', isActive ? 'bg-bg-3 text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
    >
      <span className="shrink-0 text-fg-3">{sourceIcon[chat.source] ?? DEFAULT_SOURCE_ICON}</span>
      <span className="min-w-0 flex-1 truncate">{chat.title}</span>
      {ACTIVE.has(chat.lastStatus) ? <StatusDot status={chat.lastStatus} className="size-2" /> : <span className="shrink-0 text-[11px] text-fg-3">{ago(chat.updatedAt).replace(' ago', '')}</span>}
    </Link>
  )
})

const Sidebar = memo(function Sidebar({ active }: { active: string | null }) {
  const [q, setQ] = useState('')
  const [by, setBy] = useState<Grouping>(() => stored('chat.sidebar.groupBy', 'date'))
  const [folded, setFolded] = useState<string[]>(() => stored('chat.sidebar.folded', FOLDED_BY_DEFAULT))
  const [expanded, setExpanded] = useState<string[]>([])
  const { data, setData, reload } = useOp<ConversationSummary[]>(
    'conversations_list',
    { limit: 300, q: q || undefined },
    { refreshOn: q ? ['run:update'] : [], throttleMs: 500 }
  )
  const dataRef = useRef<ConversationSummary[] | null>(null)
  dataRef.current = data
  useBus(q ? [] : ['run:update', 'window:sync'], (channel, payload) => {
    if (channel === 'window:sync') {
      if (syncMatchesChannels(payload, ['run:update'])) void reload()
      return
    }
    if (!payload) {
      void reload()
      return
    }
    const run = payload as Run
    if (needsConversationReload(dataRef.current, run, 300)) {
      void reload()
      return
    }
    setData((prev) => patchConversationSummaries(prev, run, 300))
  })
  const navigate = useNavigate()
  const groups = useMemo(() => groupChats(data ?? [], by), [data, by])
  const toggle = (id: string) => setFolded((f) => {
    const next = f.includes(id) ? f.filter((x) => x !== id) : [...f, id]
    store('chat.sidebar.folded', next)
    return next
  })
  const pickGrouping = (next: Grouping) => {
    setBy(next)
    store('chat.sidebar.groupBy', next)
  }
  return (
    <aside className="flex w-[268px] shrink-0 flex-col border-r border-line bg-surface">
      <div className="space-y-2 p-3">
        <Button variant="primary" className="w-full" icon={<Plus className="size-3.5" />} onClick={() => navigate('/chat')}>
          New chat
        </Button>
        <div className="relative">
          <Search className="absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-fg-3" />
          <input value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search chats" placeholder="Search chats" className="h-8 w-full rounded-md bg-bg-2 pr-2 pl-8 text-[13px] outline-none placeholder:text-fg-3" />
        </div>
        <div className="flex items-center gap-1 text-[11px] text-fg-3" role="radiogroup" aria-label="Group chats by">
          <span className="mr-1">Group by</span>
          {(['date', 'source'] as const).map((g) => (
            <button key={g} role="radio" aria-checked={by === g} onClick={() => pickGrouping(g)} className={cx('rounded px-1.5 py-0.5 capitalize', by === g ? 'bg-bg-3 text-fg' : 'hover:text-fg')}>
              {g}
            </button>
          ))}
        </div>
      </div>
      <div className="flex-1 overflow-y-auto px-2 pb-3">
        {groups.map((g) => {
          // A search shows every match, and the open chat is never hidden inside a folded group.
          const open = !!q || !folded.includes(g.id) || g.chats.some((c) => c.key === active)
          const all = !!q || expanded.includes(g.id)
          const shown = all ? g.chats : g.chats.slice(0, PREVIEW)
          return (
            <section key={g.id} aria-label={g.label} className="mt-2 first:mt-0">
              <button onClick={() => toggle(g.id)} aria-expanded={open} className="flex w-full items-center gap-1 rounded px-1.5 py-1 text-[11px] font-medium text-fg-3 hover:text-fg">
                <ChevronRight className={cx('size-3 transition-transform', open && 'rotate-90')} />
                <span className="flex-1 text-left">{g.label}</span>
                <span className="tabular-nums">{g.chats.length}</span>
              </button>
              {open && (
                <div className="space-y-px">
                  {shown.map((c) => (
                    <SidebarRow key={c.key} chat={c} isActive={c.key === active} query={q} />
                  ))}
                  {g.chats.length > shown.length && (
                    <button onClick={() => setExpanded((x) => [...x, g.id])} className="w-full rounded-md px-2 py-1 text-left text-[12px] text-fg-3 hover:bg-hover hover:text-fg">
                      Show all {g.chats.length}
                    </button>
                  )}
                </div>
              )}
            </section>
          )
        })}
        {data && !data.length && <div className="px-2 py-6 text-center text-xs text-fg-3">{q ? 'No matches' : 'No chats yet'}</div>}
      </div>
    </aside>
  )
})

const Composer = memo(function Composer({
  disabled,
  running,
  onSend,
  onStop,
  provider,
  setProvider,
  model,
  setModel,
  effort,
  setEffort,
  cwd,
  setCwd,
  config,
  autoFocusKey
}: {
  disabled?: boolean
  running: boolean
  onSend: (text: string) => Promise<boolean>
  onStop: () => void
  provider: ProviderId
  setProvider: (p: ProviderId) => void
  model: string
  setModel: (m: string) => void
  effort: string
  setEffort: (e: string) => void
  cwd: string
  setCwd: (c: string) => void
  config: HarnessConfig | null
  autoFocusKey: string
}) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => ref.current?.focus(), [autoFocusKey])
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 280)}px`
    el.style.overflowY = el.scrollHeight > 280 ? 'auto' : 'hidden'
  }, [text])
  const send = async () => {
    if (!text.trim() || disabled || sending) return
    const submitted = text
    setSending(true)
    try {
      if (await onSend(submitted)) setText((current) => current === submitted ? '' : current)
    } finally {
      setSending(false)
    }
  }
  return (
    <div className="rounded-2xl border border-line bg-surface shadow-[var(--shadow)] focus-within:border-fg-3">
      <textarea
        ref={ref}
        rows={1}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            send()
          }
        }}
        placeholder={running ? 'Steer the current task…' : 'Message Jarvis…'}
        className="block max-h-[280px] w-full resize-none bg-transparent focus-visible:outline-none px-4 pt-3.5 pb-1 text-[15px] leading-relaxed outline-none placeholder:text-fg-3"
      />
      <div className="flex items-center gap-2 px-2.5 pb-2.5">
        <div className="flex rounded-md bg-bg-2 p-0.5">
          {(['claude', 'codex'] as const).map((p) => (
            <button
              key={p}
              onClick={() => { if (p !== provider) { setModel(''); setEffort('') } setProvider(p) }}
              title={p === 'claude' ? 'Claude Code' : 'Codex'}
              className={cx('flex h-6 items-center gap-1.5 rounded px-2 text-xs font-medium', provider === p ? 'bg-bg text-fg shadow-[0_0_0_1px_var(--border-2)]' : 'text-fg-3 hover:text-fg')}
            >
              {p === 'claude' ? <ClaudeMark className="size-3" /> : <CodexMark className="size-3" />}
              {p === 'claude' ? 'Claude' : 'Codex'}
            </button>
          ))}
        </div>
        <ModelSelect compact provider={provider} value={model} onChange={setModel} defaultLabel={`Default${config?.providers[provider].model ? ` (${config.providers[provider].model})` : ' model'}`} />
        <EffortSelect compact provider={provider} model={model || config?.providers[provider].model || ''} value={effort} onChange={setEffort} defaultLabel="Default effort" />
        <div className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md bg-bg-2 px-2">
          <FolderOpen className="size-3.5 shrink-0 text-fg-3" />
          <input value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder={config?.defaultCwd || '~'} className="min-w-0 flex-1 bg-transparent font-mono text-xs outline-none placeholder:text-fg-3" />
        </div>
        {running && (
          <Button size="sm" onClick={onStop} icon={<Square className="size-3" />}>
            Stop
          </Button>
        )}
        <button
          onClick={send}
          disabled={!text.trim() || disabled || sending}
          className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-accent text-on-accent transition-opacity disabled:opacity-25"
          title={running ? 'Steer task (Enter)' : 'Send (Enter)'}
        >
          <ArrowUp className="size-4" />
        </button>
      </div>
    </div>
  )
})

const EMPTY_BLOCKS: Block[] = []

interface RunEventEntry {
  store: RunEventStore
  version: number
}

const RunTurn = memo(function RunTurn({ run, entry, live }: { run: Run; entry?: RunEventEntry; live: string }) {
  const active = ACTIVE.has(run.status)
  return (
    <div data-run-id={run.id}>
      <Transcript blocks={entry ? entry.store.blocks : EMPTY_BLOCKS} version={entry?.version} live={live} active={active} hideToolSearch />
      {run.error && <div className="selectable mt-2 rounded-md border border-red/30 bg-red/8 px-3 py-2 text-[13px] text-red">{run.error}</div>}
      {!active && (
        <div className="mt-1 flex items-center gap-3 text-[11px] text-fg-3">
          <Link to={`/runs/${run.id}`} className="hover:text-fg">
            View run
          </Link>
          <span title={run.triggerRef ?? undefined}>{sourceLabel[run.trigger]}</span>
          <span>{run.provider === 'claude' ? 'Claude Code' : 'Codex'}</span>
          <span>{duration(run.startedAt, run.finishedAt)}</span>
          {run.usage && <span>{tokens(run.usage.inputTokens + run.usage.outputTokens)} tokens</span>}
        </div>
      )}
    </div>
  )
})

export function Chat() {
  const params = useParams<{ key?: string }>()
  const key = params.key ? decodeURIComponent(params.key) : null
  const linkTarget = deepLinkTarget()
  const targetKey = `${linkTarget.runId ?? ''}\0${linkTarget.query ?? ''}`
  const navigate = useNavigate()
  const act = useAction()
  const toast = useToast()
  const { data: config } = useOp<HarnessConfig>('config_get', {}, { refreshOn: ['config:changed'] })
  const [runs, setRuns] = useState<Run[]>([])
  const [events, setEvents] = useState<Record<string, RunEventEntry>>({})
  const [live, setLive] = useState<Record<string, string>>({})
  const [provider, setProvider] = useState<ProviderId>('claude')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [cwd, setCwd] = useState('')
  const [sidebar, setSidebar] = useState(() => stored('chat.sidebar.open', true))
  const [hasOlder, setHasOlder] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const loadingOlderRef = useRef(false)
  const oldestRef = useRef<{ before: number; beforeId: string } | null>(null)
  const prependAnchor = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  const pendingJump = useRef<string | null>(null)
  /** The open thread's run ids, updated synchronously: bus events can arrive before React re-renders. */
  const ids = useRef(new Set<string>())
  const storesRef = useRef(new Map<string, RunEventStore>())
  const deltaBufferRef = useRef<DeltaBuffer | null>(null)
  if (!deltaBufferRef.current) {
    deltaBufferRef.current = createDeltaBuffer({
      onFlush: (batch) => {
        setLive((l) => {
          const next = { ...l }
          for (const [id, text] of Object.entries(batch)) {
            next[id] = (next[id] ?? '') + text
          }
          return next
        })
      }
    })
  }
  const deltaBuffer = deltaBufferRef.current
  const current = useRef(key)
  current.current = key
  /** Preserve pickers and the first run's stream when opening a thread from this composer. */
  const started = useRef<{ key: string; runId?: string } | null>(null)

  const defaultProvider = config?.defaultProvider
  useEffect(() => {
    if (!key && defaultProvider) setProvider(defaultProvider)
  }, [key, defaultProvider])

  const mergeEvents = (events: Record<string, RunEvent[]>) => {
    const updates: Record<string, RunEventEntry> = {}
    for (const [id, fetched] of Object.entries(events)) {
      let store = storesRef.current.get(id)
      const isNew = !store
      if (!store) {
        store = createRunEventStore()
        storesRef.current.set(id, store)
      }
      if (store.merge(fetched) || isNew) updates[id] = { store, version: store.version }
    }
    if (Object.keys(updates).length) setEvents((m) => ({ ...m, ...updates }))
  }

  const loadThread = async (k: string, { preserveComposer = false, syncOnly = false } = {}) => {
    const target = deepLinkTarget()
    const [history, choice] = await Promise.all([
      call<Run[]>('runs_list', { conversationKey: k, limit: THREAD_PAGE_SIZE + 1 }),
      preserveComposer || syncOnly ? Promise.resolve(null) : call<{ provider: ProviderId; model?: string; effort?: string }>('chat_model_get', { key: k })
    ])
    let more = history.length > THREAD_PAGE_SIZE
    let loaded = more ? history.slice(0, THREAD_PAGE_SIZE) : history
    const needle = target.query?.trim().toLowerCase() || null
    const findMatch = (xs: Run[]) =>
      target.runId
        ? xs.find((r) => r.id === target.runId)?.id ?? null
        : needle
          ? xs.find((r) => r.prompt.toLowerCase().includes(needle) || r.title.toLowerCase().includes(needle))?.id ?? null
          : null

    let matchedId = findMatch(loaded)
    // Deep links to an older run or search hit page back until the target turn is loaded.
    for (let pages = 0; (target.runId || needle) && !matchedId && more && pages < MAX_DEEP_LINK_PAGES; pages++) {
      if (current.current !== k) return
      const oldest = loaded.reduce((min, r) => (compareRuns(r, min) < 0 ? r : min))
      const older = await call<Run[]>('runs_list', { conversationKey: k, limit: THREAD_PAGE_SIZE + 1, before: oldest.createdAt, beforeId: oldest.id })
      more = older.length > THREAD_PAGE_SIZE
      const page = more ? older.slice(0, THREAD_PAGE_SIZE) : older
      if (!page.length) { more = false; break }
      loaded = [...loaded, ...page]
      matchedId = findMatch(page)
    }

    const list = [...loaded].sort(compareRuns)
    // A slow answer for the chat we just left must not replace the one now open.
    if (current.current !== k) return
    for (const r of list) ids.current.add(r.id)
    const prevOldest = oldestRef.current
    if ((!preserveComposer && !syncOnly) || !prevOldest || (list[0] && compareRuns(list[0], { createdAt: prevOldest.before, id: prevOldest.beforeId } as Run) < 0)) {
      oldestRef.current = list[0] ? { before: list[0].createdAt, beforeId: list[0].id } : null
      setHasOlder(more)
    }
    if (matchedId && !syncOnly) {
      pendingJump.current = matchedId
      stick.current = false
    }
    setRuns((xs) => mergeRuns(xs, list))
    if (syncOnly) {
      for (const r of list) {
        if (!ACTIVE.has(r.status)) deltaBuffer.clear(r.id)
      }
      setLive((l) => {
        let changed = false
        const next = { ...l }
        for (const r of list) {
          if (!ACTIVE.has(r.status) && next[r.id]) {
            next[r.id] = ''
            changed = true
          }
        }
        return changed ? next : l
      })
    }
    if (choice) {
      const last = list[list.length - 1]
      setProvider(choice.provider)
      setModel(choice.model ?? '')
      setEffort(choice.effort ?? '')
      if (last) setCwd(last.cwd)
    }
    if (!list.length) return
    const evs = await call<Record<string, RunEvent[]>>('runs_events_many', { ids: list.map((r) => r.id), compact: true })
    if (current.current !== k) return
    // Events that streamed in while loading are kept; the fetched history fills in the rest.
    mergeEvents(evs)
  }

  const loadOlder = async () => {
    const k = current.current
    const cursor = oldestRef.current
    if (!k || !hasOlder || loadingOlderRef.current || !cursor) return
    loadingOlderRef.current = true
    setLoadingOlder(true)
    try {
      const older = await call<Run[]>('runs_list', { conversationKey: k, limit: THREAD_PAGE_SIZE + 1, before: cursor.before, beforeId: cursor.beforeId })
      if (current.current !== k) return
      const more = older.length > THREAD_PAGE_SIZE
      const page = (more ? older.slice(0, THREAD_PAGE_SIZE) : older).sort(compareRuns)
      if (!page.length) {
        setHasOlder(false)
        return
      }
      const evs = await call<Record<string, RunEvent[]>>('runs_events_many', { ids: page.map((r) => r.id), compact: true })
      if (current.current !== k) return
      for (const r of page) ids.current.add(r.id)
      oldestRef.current = { before: page[0].createdAt, beforeId: page[0].id }
      const el = scroller.current
      if (el) prependAnchor.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
      stick.current = false
      setHasOlder(more)
      setRuns((xs) => mergeRuns(xs, page))
      mergeEvents(evs)
    } finally {
      loadingOlderRef.current = false
      if (current.current === k) setLoadingOlder(false)
    }
  }

  const prevKey = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    const sameChat = prevKey.current === key && key !== null
    prevKey.current = key
    if (sameChat) {
      if (targetKey !== '\0') void loadThread(key, { preserveComposer: true }).catch(() => undefined)
      else {
        pendingJump.current = null
        stick.current = true
        if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
      }
      return
    }
    setRuns([])
    storesRef.current = new Map()
    deltaBuffer.reset()
    setEvents({})
    setLive({})
    setHasOlder(false)
    setLoadingOlder(false)
    loadingOlderRef.current = false
    oldestRef.current = null
    prependAnchor.current = null
    pendingJump.current = null
    const own = started.current?.key === key ? started.current : null
    started.current = null
    ids.current = new Set(own?.runId ? [own.runId] : [])
    stick.current = true
    // Models and efforts are per chat (and per provider); never carry one chat's picks into another.
    if (!own) {
      setModel('')
      setEffort('')
    }
    if (key) void loadThread(key).catch(() => undefined)
    else setCwd('')
  }, [key, targetKey])

  // ⌘B shows or hides the chat list, as in Hermes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'b') return
      e.preventDefault()
      setSidebar((open) => {
        store('chat.sidebar.open', !open)
        return !open
      })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useBus(['window:sync'], (_channel, payload) => {
    if (key && syncMatchesChannels(payload, ['run:event', 'run:update'])) {
      void loadThread(key, { syncOnly: true }).catch(() => undefined)
    }
  })

  useBus(['run:event', 'run:delta', 'run:update'], (channel, payload) => {
    if (channel === 'run:update') {
      const r = payload as Run | null
      if (!r || !key || r.conversationKey !== key) return
      ids.current.add(r.id)
      setRuns((xs) => (xs.some((x) => x.id === r.id) ? xs.map((x) => (x.id === r.id ? r : x)) : [...xs, r].sort((a, b) => a.createdAt - b.createdAt)))
      if (!ACTIVE.has(r.status)) {
        deltaBuffer.clear(r.id)
        setLive((l) => (l[r.id] ? { ...l, [r.id]: '' } : l))
      }
    } else if (channel === 'run:event') {
      const ev = payload as RunEvent
      // Only this thread's runs: other chats' events would pile up in memory unseen.
      if (!ids.current.has(ev.runId)) return
      let store = storesRef.current.get(ev.runId)
      if (!store) {
        store = createRunEventStore()
        storesRef.current.set(ev.runId, store)
      }
      if (store.append(ev)) {
        const entry = { store, version: store.version }
        setEvents((m) => ({ ...m, [ev.runId]: entry }))
      }
      if (ev.type === 'text' || ev.type === 'tool_call') {
        deltaBuffer.clear(ev.runId)
        setLive((l) => (l[ev.runId] ? { ...l, [ev.runId]: '' } : l))
      } else if (ev.type === 'error') {
        deltaBuffer.flush(ev.runId)
      }
    } else {
      const d = payload as LiveDelta
      if (!ids.current.has(d.runId)) return
      deltaBuffer.append(d.runId, d.text)
    }
  })

  useEffect(() => {
    const el = scroller.current
    if (!el) return
    if (prependAnchor.current) {
      const { scrollHeight, scrollTop } = prependAnchor.current
      prependAnchor.current = null
      el.scrollTop = scrollTop + (el.scrollHeight - scrollHeight)
      return
    }
    if (pendingJump.current) {
      const id = pendingJump.current
      if (!Object.prototype.hasOwnProperty.call(events, id)) return
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&')
      const target = el.querySelector(`[data-run-id="${escaped}"]`) as HTMLElement | null
      if (target) {
        pendingJump.current = null
        target.scrollIntoView({ block: 'center' })
        return
      }
    }
    if (stick.current) el.scrollTop = el.scrollHeight
  }, [events, live, runs.length])

  useEffect(() => {
    const onVis = () => deltaBuffer.onVisibilityChange()
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis)
    return () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis)
      deltaBuffer.reset()
    }
  }, [deltaBuffer])

  const activeRun = runs.find((r) => ACTIVE.has(r.status))

  const send = async (text: string) => {
    const k = key ?? `ui:${crypto.randomUUID()}`
    stick.current = true
    const sent = await act(() => call<{ run: Run | null; steered: boolean; notice?: string; conversationKey?: string; chatModel?: { provider: ProviderId; model?: string; effort?: string } }>('chat_send', { prompt: text, provider, model: model || undefined, effort: effort || undefined, cwd: cwd || undefined, conversationKey: k }))
    if (!sent) return false
    if (current.current !== key) return true
    const { run, chatModel, notice, conversationKey: opened } = sent
    // NEW and STOP answer without a run; NEW <text> and a switch in front of a message announce themselves too.
    if (notice) toast(notice)
    // NEW can return no run. Apply the reset before that early return as well.
    if (chatModel) {
      setProvider(chatModel.provider)
      setModel(chatModel.model ?? '')
      setEffort(chatModel.effort ?? '')
    }
    // NEW opens a new chat: bare, an empty one; with text, the chat its first run started in.
    if (!run) {
      if (opened) {
        started.current = { key: opened }
        navigate(`/chat/${encodeURIComponent(opened)}`)
      }
      return true
    }
    const target = opened ?? k
    ids.current.add(run.id)
    if (target !== key) started.current = { key: target, runId: run.id }
    if (target !== key) navigate(`/chat/${encodeURIComponent(target)}`)
    else setRuns((xs) => (xs.some((x) => x.id === run.id) ? xs : [...xs, run]))
    return true
  }

  const sendRef = useRef(send)
  sendRef.current = send
  const onSend = useRef((text: string) => sendRef.current(text)).current

  const stop = () => {
    void act(() => Promise.all(runs.filter((r) => ACTIVE.has(r.status)).map((r) => call('runs_cancel', { id: r.id }))))
  }
  const stopRef = useRef(stop)
  stopRef.current = stop
  const onStop = useRef(() => stopRef.current()).current

  const external = runs[0] && runs[0].trigger !== 'ui' && runs[0].trigger !== 'agent'

  return (
    <div className="flex h-full min-h-0">
      {sidebar && <Sidebar active={key} />}
      <section className="workspace-canvas flex min-w-0 flex-1 flex-col">
        {key && runs.length > 0 && (
          <div className="flex h-11 shrink-0 items-center gap-3 border-b border-line bg-bg px-5 text-[13px]">
            <span className="min-w-0 flex-1 truncate font-medium">{runs[0].title}</span>
            <span className="font-mono text-xs text-fg-3">{shortPath(runs[runs.length - 1].cwd)}</span>
            <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" />} title="Keep this thread but start a fresh agent session" onClick={async () => {
              const reset = await act(() => call('conversation_reset', { key }), 'Next message starts a fresh session')
              if (reset && current.current === key) {
                setProvider(config?.defaultProvider ?? 'claude')
                setModel('')
                setEffort('')
              }
            }}>
              Fresh session
            </Button>
          </div>
        )}
        <div
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120
            if (el.scrollTop < 120 && hasOlder && !loadingOlderRef.current && runs.length > 0 && !stick.current) {
              void loadOlder().catch(() => undefined)
            }
          }}
          className="min-h-0 flex-1 overflow-y-auto"
        >
          {!key ? (
            <div className="mx-auto flex h-full max-w-2xl flex-col justify-center px-6 pb-10">
              <Mark className="size-8" />
              <h1 className="mt-5 font-serif text-[40px] font-semibold tracking-[-0.03em]">At your service.</h1>
              <div className="mt-6 grid grid-cols-2 gap-2">
                {SUGGESTIONS.map((s) => (
                  <button key={s} onClick={() => void send(s)} className="rounded-2xl border border-line bg-surface px-4 py-4 shadow-sm text-left text-[13px] text-fg-2 hover:border-line-2 hover:text-fg">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-3 px-6 py-6">
              {hasOlder && (
                <div className="flex justify-center pb-1">
                  <Button size="sm" variant="ghost" disabled={loadingOlder} onClick={() => void loadOlder().catch(() => undefined)}>
                    {loadingOlder ? 'Loading earlier turns…' : 'Show earlier turns'}
                  </Button>
                </div>
              )}
              {runs.map((r) => (
                <RunTurn key={r.id} run={r} entry={events[r.id]} live={live[r.id] ?? ''} />
              ))}
            </div>
          )}
        </div>
        <div className="shrink-0 px-6 pb-5">
          <div className="mx-auto max-w-3xl">
            {external && <div className="mb-2 text-center text-xs text-fg-3">This thread started in {runs[0].trigger}. Steering an active task also affects its reply there.</div>}
            <Composer
              running={!!activeRun}
              onSend={onSend}
              // Like STOP: queued follow-ups go too, or they start as soon as the current turn ends.
              onStop={onStop}
              provider={provider}
              setProvider={setProvider}
              model={model}
              setModel={setModel}
              effort={effort}
              setEffort={setEffort}
              cwd={cwd}
              setCwd={setCwd}
              config={config}
              autoFocusKey={key ?? 'new'}
            />
          </div>
        </div>
      </section>
    </div>
  )
}
