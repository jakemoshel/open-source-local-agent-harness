import { randomUUID } from 'node:crypto'
import type { Schedule } from '@shared/types'
import { bus } from './bus'
import { kvGet, kvSet } from './db'
import { UsageError } from './errors'

type Task = { id: string; number: number; title: string; due?: string; createdAt: number; completedAt?: number }
type TaskCommand = { action: 'add'; title: string; due?: string } | { action: 'list' | 'checkin' | 'skip' | 'carry' } | { action: 'done'; number: number } | { action: 'commit'; number?: number; text: string }
export interface AccountabilityLoop {
  id: string; startsAt: number; endsAt: number; cadenceMinutes: number; nextAt: number
  taskIds: string[]; stage: number; unanswered: number; completedAtLastPing: number
  lastPingAt?: number; lastResponseAt?: number; closed?: string
  commitments: { taskId?: string; text: string }[]
}
const KEY = 'accountability:tasks'
const LOOP = 'accountability:loop'
export function accountabilityLoop(): AccountabilityLoop | null {
  const value = kvGet<AccountabilityLoop>(LOOP)
  return value && typeof value.id === 'string' && Array.isArray(value.taskIds) ? value : null
}

export function parseAccountabilityCommand(text: string): TaskCommand | null {
  const raw = text.trim()
  const input = raw.replace(/^\//, '').replace(/^((?:TODO|CHECK|CARRY|TASK))-(?=(?:LIST|IN|OVER|DONE)\b)/i, '$1 ')
  const dated = /^\/promise\s+(\d{4}-\d{2}-\d{2})\s+(.+)$/i.exec(raw)
  if (dated && Number.isFinite(Date.parse(dated[1])) && new Date(dated[1]).toISOString().startsWith(dated[1])) {
    return { action: 'add', due: dated[1], title: dated[2].trim() }
  }
  const add = /^(?:TASK|TODO)\s*:?\s+(.+)$/i.exec(input)
  if (add) return { action: 'add', title: add[1].trim() }
  if (/^(?:TASKS|TODO LIST)$/i.test(input)) return { action: 'list' }
  const done = /^(?:DONE|TASK DONE)\s+#?(\d+)$/i.exec(input)
  if (done) return { action: 'done', number: Number(done[1]) }
  if (/^(?:CHECK IN|CHECK-IN|ACCOUNTABILITY)$/i.test(input)) return { action: 'checkin' }
  if (/^SKIP[.!]*$/i.test(input)) return { action: 'skip' }
  if (/^CARRY[ -]OVER[.!]*$/i.test(input)) return { action: 'carry' }
  const commit = /^COMMIT\s+#?(\d+)\s+(.+)$/i.exec(input)
  if (commit) return { action: 'commit', number: Number(commit[1]), text: commit[2] }
  const promise = /^(?:i['’]ll|i will)\s+(.+\bby\s+.+)$/i.exec(raw)
  if (promise) return { action: 'commit', text: promise[1] }
  return null
}

function readTasks(): Task[] {
  const tasks = kvGet<Task[]>(KEY)
  return Array.isArray(tasks) ? tasks.filter(t => t && typeof t.title === 'string' && typeof t.id === 'string').map((t, i) => ({ ...t, number: t.number ?? i + 1 })) : []
}
const openTasks = (tasks: Task[]) => tasks.filter(t => !t.completedAt)

export function openCommitments() { return openTasks(readTasks()) }

export function configureAccountabilityLoop(s: Schedule, now = Date.now(), reset = false): AccountabilityLoop {
  if (!s.loop) throw new UsageError('Set loop startsAt, endsAt and cadenceMinutes')
  const old = accountabilityLoop()
  if (!reset && old?.id === s.id && old.startsAt === Date.parse(s.loop.startsAt) && old.endsAt === Date.parse(s.loop.endsAt) && old.cadenceMinutes === s.loop.cadenceMinutes) return old
  if (old && old.id !== s.id && !old.closed && old.endsAt > now) throw new UsageError('An accountability loop is already open; stop it with SKIP first')
  const state: AccountabilityLoop = {
    id: s.id, startsAt: Date.parse(s.loop.startsAt), endsAt: Date.parse(s.loop.endsAt), cadenceMinutes: s.loop.cadenceMinutes,
    nextAt: Date.parse(s.loop.startsAt), taskIds: openTasks(readTasks()).filter(t => !reset || !old || old.taskIds.includes(t.id)).map(t => t.id), stage: 0, unanswered: 0, completedAtLastPing: 0, commitments: []
  }
  kvSet(LOOP, state)
  return state
}

export function closeAccountabilityLoop(reason: string, id?: string): void {
  const state = accountabilityLoop()
  if (!state || state.closed || (id && state.id !== id)) return
  kvSet(LOOP, { ...state, closed: reason })
  bus.emit('accountability:closed', state.id)
}

function compose(tasks: Task[], state?: AccountabilityLoop | null, stage = 0): string {
  const open = openTasks(tasks)
  if (!open.length) return ''
  const promises = state?.commitments.filter(c => !c.taskId || open.some(t => t.id === c.taskId)).map(c => `you said: ${c.text}. did that happen?`) ?? []
  const question = stage === 0 ? 'which one are you starting with?' : stage === 1
    ? 'pick one and do 20 minutes on it. which is it going to be?'
    : 'want me to carry these to tomorrow morning’s list?'
  return `${stage >= 2 ? 'last check-in tonight. ' : stage === 1 ? 'no movement since the last check-in. ' : 'accountability check-in. '}still open:\n${open.map(t => `${t.number}. ${t.title}${t.due ? ' · ' + t.due : ''}`).join('\n')}\n${promises.length ? promises.join('\n') + '\n' : ''}${question}\nreply DONE <number> as you finish. say SKIP to stop tonight’s pings.${stage >= 2 ? ' CARRY OVER moves the open items to morning.' : ''}`
}

/** Manual and scheduled check-ins use the same task numbers, promises and question. */
export function accountabilityCheckin(s: Schedule, now = Date.now()): string {
  const state = configureAccountabilityLoop(s, now)
  if (state.closed || now >= state.endsAt) { closeAccountabilityLoop('window ended'); return 'NO_DIGEST' }
  if (now < state.nextAt) return 'NO_DIGEST'
  const tasks = readTasks().filter(t => state.taskIds.includes(t.id))
  if (!openTasks(tasks).length) { closeAccountabilityLoop('all done'); return 'NO_DIGEST' }
  const completed = tasks.filter(t => t.completedAt).length
  const movement = completed > state.completedAtLastPing || (state.lastResponseAt ?? 0) > (state.lastPingAt ?? 0)
  const minimumGap = Math.max(state.cadenceMinutes * 60_000, !movement && state.lastPingAt ? now - state.lastPingAt : 0)
  const stage = now + minimumGap > state.endsAt - 60_000 ? 2 : movement ? 0 : Math.min(state.unanswered, 2)
  const text = compose(tasks, state, stage)
  const unanswered = movement ? 1 : state.unanswered + 1
  kvSet(LOOP, { ...state, stage, unanswered, completedAtLastPing: completed, lastPingAt: now,
    nextAt: Math.min(now + Math.max(minimumGap, state.cadenceMinutes * 60_000 * (stage >= 1 ? 2 : 1)), state.endsAt - 60_000) })
  if (stage >= 2 || unanswered >= 3) closeAccountabilityLoop('last call sent')
  return text
}

function listReply(tasks: Task[], checkin = false): string {
  const open = openTasks(tasks)
  if (!open.length) return checkin ? 'nothing open right now. send TASK <item> when you want me to track something.' : 'no open items. send TASK <item> to add one.'
  if (checkin) return compose(tasks, accountabilityLoop())
  return `open items:\n${open.map(t => `${t.number}. ${t.title}${t.due ? ' · ' + t.due : ''}`).join('\n')}\n\nreply DONE <number> when one is finished, or TASK <item> to add another.`
}

export function handleAccountabilityCommand(text: string, now = Date.now()): string | null {
  const command = parseAccountabilityCommand(text)
  if (!command && /^\/promise(?:\s|$)/i.test(text.trim())) return 'Use /promise YYYY-MM-DD followed by the commitment.'
  let state = accountabilityLoop()
  if (state && !state.closed && now >= state.endsAt) { closeAccountabilityLoop('window ended'); state = accountabilityLoop() }
  if (!command) {
    if (state && !state.closed && now < state.endsAt) kvSet(LOOP, { ...state, lastResponseAt: now })
    return null
  }
  const tasks = readTasks()
  if (command.action === 'skip') {
    closeAccountabilityLoop('skipped')
    return 'stopped tonight’s pings. your open tasks are still on the list.'
  }
  if (command.action === 'carry') {
    if (!state || !openTasks(tasks).some(t => state.taskIds.includes(t.id))) return 'no loop items to carry over.'
    closeAccountabilityLoop('carry over')
    bus.emit('accountability:carry', state.id, now)
    return 'carrying the open items to tomorrow morning. no more pings tonight.'
  }
  if (command.action === 'add') {
    if (command.due) {
      const existing = openTasks(tasks).find(t => t.title === command.title && t.due === command.due)
      if (existing) return 'Already tracking #' + existing.number + ' for ' + existing.due
    }
    if (openTasks(tasks).length >= 100) return '100 items are already open. close one with DONE <number> first.'
    const task: Task = { id: randomUUID(), number: Math.max(0, ...tasks.map(t => t.number)) + 1, title: command.title, due: command.due, createdAt: now }
    const updated = [...tasks, task].filter(t => !t.completedAt || now - t.completedAt < 30 * 86400_000)
    kvSet(KEY, updated)
    return `added: ${task.title}\n${listReply(updated)}`
  }
  if (command.action === 'list') return listReply(tasks)
  if (command.action === 'checkin') return listReply(tasks, true)
  if (command.action === 'commit') {
    if ((!state || state.closed) && command.number === undefined) return null
    if (!state || state.closed) return 'start an accountability loop first, then send COMMIT <number> <promise>.'
    const task = openTasks(tasks).find(t => t.number === command.number)
    if (command.number !== undefined && (!task || !state.taskIds.includes(task.id))) return 'that item is not open in this loop. send TASKS to see the numbers.'
    kvSet(LOOP, { ...state, lastResponseAt: now, commitments: [...state.commitments.filter(c => !task || c.taskId !== task.id), { taskId: task?.id, text: command.text }].slice(-20) })
    return `got it: ${command.text}. I’ll ask about it at the next check-in.`
  }
  if (command.action !== 'done') return null
  const task = openTasks(tasks).find(t => t.number === command.number)
  if (!task) return `no open item ${command.number}. send TASKS to see the current list.`
  const updated = tasks.map(item => item.id === task.id ? { ...item, completedAt: now } : item)
  kvSet(KEY, updated)
  if (state && !state.closed) {
    kvSet(LOOP, { ...state, lastResponseAt: now })
    if (!openTasks(updated).some(t => state.taskIds.includes(t.id))) closeAccountabilityLoop('all done')
  }
  const remaining = openTasks(updated).length
  return `marked done: ${task.title}${remaining ? `\n${remaining} item${remaining === 1 ? '' : 's'} left. send TASKS to see them.` : '\nall tracked items are done.'}`
}
