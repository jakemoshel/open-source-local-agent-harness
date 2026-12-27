import { cfg } from './config'
import { openCommitments } from './accountability'
import { contextTrace, effectiveStatus, injectedSnapshot, records } from './context'

function today() {
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: cfg().timezone }).format(new Date())
  const tasks = openCommitments().sort((a, b) => (a.due ?? 'z').localeCompare(b.due ?? 'z'))
  const lines = tasks.slice(0, 10).map(t => {
    const when = !t.due ? 'Undated' : t.due === date ? 'Today' : t.due < date ? 'Overdue ' + t.due : t.due
    return when + ' · #' + t.number + ' ' + t.title.slice(0, 120)
  })
  if (tasks.length > 10) lines.push('More open items in TASKS.')
  const notes = injectedSnapshot().filter(x => ['NOW.md', 'TASKS.md'].includes(x.file)).map(x => x.text.slice(0, 500))
  return [date, ...lines, ...notes, !tasks.length && !notes.length ? 'No open items or current notes.' : ''].filter(Boolean).join('\n')
}

function connections(name: string) {
  const key = name.toLowerCase()
  const matches = records().filter(r => effectiveStatus(r) === 'current' && r.type === 'person' &&
    [r.id, ...r.aliases].some(n => n.toLowerCase() === key))
  if (!matches.length) return 'No current person matches that name. Try a record ID or saved alias.'
  if (matches.length > 1) return 'Multiple matches. Use a unique record ID. ' + matches.slice(0, 6).map(r => r.id).join(', ')
  const person = matches[0]
  const trace = contextTrace(person.path, 2, 6)
  return [person.id + ' · ' + (person.updated ?? 'undated'), person.body.trim().slice(0, 350),
    ...trace.connections.slice(0, 6).map(e => e.from + ' → ' + e.to + ' · ' + e.evidence.trim().slice(0, 140)),
    person.sources.length ? 'Sources · ' + person.sources.slice(0, 3).join(', ').slice(0, 200) : 'No source recorded.'].join('\n')
}

function review() {
  const names = new Map<string, Set<string>>()
  const issues: string[] = []
  for (const r of records()) {
    if (r.status === 'forgotten' || !['person', 'organization', 'workstream', 'preference', 'decision', 'fact'].includes(r.type ?? '')) continue
    if (r.status === 'disputed') issues.push('Disputed · ' + r.id)
    if (effectiveStatus(r) !== 'current') continue
    if (!r.sources.length) issues.push('Missing source · ' + r.id)
    for (const alias of [r.id, ...r.aliases]) {
      const name = alias.trim().toLowerCase()
      if (!name) continue
      const ids = names.get(name) ?? new Set()
      ids.add(r.id)
      names.set(name, ids)
    }
  }
  const collisions = [...names].filter(([, ids]) => ids.size > 1)
    .map(([name, ids]) => 'Shared name · ' + name + ' → ' + [...ids].join(', '))
  const all = [...collisions, ...issues]
  return all.length ? ['Review candidates (' + all.length + ')', ...all.slice(0, 12).map(line => line.slice(0, 160))].join('\n')
    : 'No disputed records, missing sources or shared names found in the checked records.'
}

export function personalBrief(text: string): string {
  if (/^\/today$/i.test(text)) return today()
  if (/^\/memory-review$/i.test(text)) return review()
  return connections(text.replace(/^\/person\s+/i, '').trim())
}
