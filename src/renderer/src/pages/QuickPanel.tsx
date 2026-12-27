import { useRef, useState, type FormEvent } from 'react'
import { ArrowDownLeft, ArrowRight, ArrowUp, Circle, PanelTop, X } from 'lucide-react'
import type { Run, RunStatus, RunSummary } from '@shared/types'
import { call, ea, useOp } from '../lib/api'
import { affectsActiveList } from '../lib/live-state'
import { ago } from '../lib/format'

const statusLabels: Record<RunStatus, string> = {
  queued: 'Queued', running: 'Working', awaiting_approval: 'Waiting',
  succeeded: 'Finished', failed: 'Failed', cancelled: 'Stopped'
}

export function QuickPanel() {
  const [tab, setTab] = useState<'active' | 'recent'>('active')
  const activeRef = useRef<RunSummary[] | null>(null)
  const activeOp = useOp<RunSummary[]>('runs_active_summary', { limit: 150 }, {
    refreshOn: ['run:update'],
    throttleMs: 300,
    refreshWhen: (_c, p) => affectsActiveList(p, activeRef.current)
  })
  activeRef.current = activeOp.data
  const latest = useOp<RunSummary[]>('runs_recent_summary', { limit: 30 }, {
    refreshOn: ['run:update'],
    throttleMs: 300,
    enabled: tab === 'recent'
  })
  const [prompt, setPrompt] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState('')
  const active = activeOp.data ?? []
  const runs = tab === 'active' ? active : latest.data ?? []
  const currentOp = tab === 'active' ? activeOp : latest
  const failed = Boolean(currentOp.error)
  const loading = currentOp.loading

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending || !prompt.trim()) return
    setSending(true)
    setError('')
    setReceipt('')
    try {
      await call<Run>('runs_start', { prompt: prompt.trim(), conversationKey: `ui:${crypto.randomUUID()}` })
      setPrompt('')
      setReceipt('Task started')
      setTab('active')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSending(false)
    }
  }

  return (
    <main className="quick-panel" aria-label="Jarvis Quick Panel">
      <header className="quick-header">
        <h1><PanelTop size={17} aria-hidden /> Jarvis</h1>
        <button className="quick-desktop" onClick={() => void ea.openDesktop()}><ArrowDownLeft size={15} aria-hidden /> Open workspace</button>
        <button className="quick-icon" title="Hide panel (Esc)" aria-label="Hide panel" onClick={() => void ea.hidePanel()}><X size={17} aria-hidden /></button>
      </header>
      <form className="quick-form" onSubmit={submit}>
        <label htmlFor="quick-task">Start a task</label>
        <div className="quick-input">
          <input id="quick-task" value={prompt} onChange={event => setPrompt(event.target.value)} placeholder="What should Jarvis work on?" autoComplete="off" />
          <button type="submit" className="quick-send" title="Start task" aria-label="Start task" disabled={sending || !prompt.trim()}><ArrowUp size={18} aria-hidden /></button>
        </div>
        {error && <p role="alert" className="quick-error">{error}</p>}
        {(sending || receipt) && <p role="status">{sending ? 'Starting task…' : receipt}</p>}
      </form>
      <div className="quick-switch" aria-label="Run list">
        <button aria-pressed={tab === 'active'} onClick={() => setTab('active')}>Active <span>{active.length}</span></button>
        <button aria-pressed={tab === 'recent'} onClick={() => setTab('recent')}>Recent</button>
      </div>
      <section className="quick-runs" aria-label={tab === 'active' ? 'Active runs' : 'Recent runs'} aria-busy={loading}>
        {failed && <p className="quick-empty" role="alert">Couldn’t load runs. <button onClick={() => void currentOp.reload()}>Retry</button></p>}
        {!failed && !runs.length && <p className="quick-empty">{loading ? 'Loading runs…' : tab === 'active' ? 'No tasks in progress.' : 'Your recent tasks will appear here.'}</p>}
        {runs.map(run => (
          <button className="quick-run" key={run.id} onClick={() => void ea.openDesktop(run.id)}>
            <Circle size={10} className="quick-indicator" data-status={run.status} aria-hidden />
            <span className="quick-run-text">
              <strong title={run.title}>{run.title}</strong>
              <small>{run.provider === 'codex' ? 'Codex' : 'Claude'} · {statusLabels[run.status]} · {ago(run.startedAt ?? run.createdAt)}</small>
            </span>
            <ArrowRight size={15} aria-hidden />
          </button>
        ))}
      </section>
      <footer className="quick-footer"><kbd>⌘⇧J</kbd> Toggle panel <span><kbd>Esc</kbd> Hide</span></footer>
    </main>
  )
}
