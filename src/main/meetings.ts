import type Database from 'better-sqlite3'
import { legacyMeetingsRoot } from './meeting-locations'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join, sep } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { cfg } from './config'
import { getDb } from './db'
import { memoriesDir, writeAtomic } from './memory'
import { UsageError } from './errors'

export interface MeetingInput {
  id: string
  title: string
  date: string
  attendees?: string[]
  summary: string
  transcript?: string | null
  source?: 'granola' | 'wispr-flow' | 'inperson'
}

export interface MeetingRecord {
  id: string
  title: string
  date: string
  day: string
  attendees: string[]
  source: 'granola' | 'wispr-flow' | 'inperson'
  archivedAt: string
  transcriptStatus: 'available' | 'unavailable'
  path: string
}

const meetingsRoot = (source: 'granola' | 'wispr-flow' | 'inperson' = 'granola') => join(memoriesDir(), 'meetings', source)
export const allMeetingsRoot = () => join(memoriesDir(), 'meetings')

function dayFor(date: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    if (new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) throw new UsageError('Invalid meeting date')
    return date
  }
  const parsed = new Date(date)
  if (!Number.isFinite(parsed.getTime())) throw new UsageError('Meeting date must be an ISO date or timestamp')
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: cfg().timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(parsed)
  const part = (name: string) => parts.find((p) => p.type === name)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

function folder(id: string, day: string, source: 'granola' | 'wispr-flow' | 'inperson' = 'granola'): string {
  return join(meetingsRoot(source), day, createHash('sha256').update(id).digest('hex').slice(0, 20))
}

/** Unique temp name + fsync: a Slack archive and a Granola sync writing the same meeting must not share `x.tmp`. */
const writePrivate = writeAtomic

/** A folder caught mid-write (or hand-edited) may lack a file; one such meeting must not break every search or digest. */
function readOptional(path: string): string {
  try { return readFileSync(path, 'utf8') } catch { return '' }
}

function activeRoots(): string[] {
  return [...new Set([allMeetingsRoot(), legacyMeetingsRoot()].filter((p): p is string => !!p))]
}

function isUnderRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
}

/** `day` limits the walk to one dated folder (the daily digest), instead of the whole archive. */
const files = (day?: string): string[] => [...folders(day)]

function* folders(day?: string): Generator<string> {
  for (const base of activeRoots()) for (const source of ['granola', 'wispr-flow', 'inperson']) {
    const root = join(base, source)
    if (!existsSync(root)) continue
    for (const dated of day ? [day] : readdirSync(root, { withFileTypes: true }).flatMap(d => d.isDirectory() ? [d.name] : [])) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dated)) continue
      let entries
      try { entries = readdirSync(join(root, dated), { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        if (entry.isDirectory() && /^[a-f0-9]{20}$/.test(entry.name)) yield join(root, dated, entry.name)
      }
    }
  }
}

/**
 * Persisted SQLite FTS5 trigram index + per-folder stamp/metadata table.
 * Markdown files on disk remain the source of truth; if the database is unavailable or damaged,
 * search and lookups fall back to scanning the archive directly.
 */
const SYNC_TTL = 10_000
const UNAVAILABLE_TRANSCRIPT = 'Transcript unavailable through the connected Granola account.\n'

interface MeetingsStmts {
  allStamps: Database.Statement
  rowidFor: Database.Statement
  deleteFts: Database.Statement
  deleteStamp: Database.Statement
  insertFts: Database.Statement
  upsertStamp: Database.Statement
  findById: Database.Statement
  matchAll: Database.Statement
  matchSource: Database.Statement
  instrAll: Database.Statement
  instrSource: Database.Statement
  listAll: Database.Statement
  listSource: Database.Statement
  countAll: Database.Statement
  countSource: Database.Statement
}

const dbStmts = new WeakMap<Database.Database, MeetingsStmts>()
let indexState: { db: Database.Database | null; roots: string; syncedAt: number } = { db: null, roots: '', syncedAt: 0 }

export function invalidateMeetingsIndex(): void {
  indexState.syncedAt = 0
}

function tryGetDb(): Database.Database | null {
  try { return getDb() } catch { return null }
}

function getStmts(db: Database.Database): MeetingsStmts {
  let cached = dbStmts.get(db)
  if (cached) return cached
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS meetings_fts USING fts5(
      header, summary, transcript,
      tokenize='trigram case_sensitive 1'
    );
    CREATE TABLE IF NOT EXISTS meetings_stamps (
      path TEXT PRIMARY KEY,
      id TEXT NOT NULL,
      source TEXT NOT NULL,
      date TEXT NOT NULL,
      stamp TEXT NOT NULL,
      fts_rowid INTEGER NOT NULL,
      meta TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS meetings_stamps_id ON meetings_stamps(id);
    CREATE INDEX IF NOT EXISTS meetings_stamps_fts ON meetings_stamps(fts_rowid);
    CREATE INDEX IF NOT EXISTS meetings_stamps_date_id ON meetings_stamps(date COLLATE NOCASE DESC, date ASC, id COLLATE NOCASE ASC, id DESC);
    CREATE INDEX IF NOT EXISTS meetings_stamps_source_date_id ON meetings_stamps(source, date COLLATE NOCASE DESC, date ASC, id COLLATE NOCASE ASC, id DESC);
  `)
  cached = {
    allStamps: db.prepare('SELECT path, stamp FROM meetings_stamps'),
    rowidFor: db.prepare('SELECT fts_rowid FROM meetings_stamps WHERE path = ?'),
    deleteFts: db.prepare('DELETE FROM meetings_fts WHERE rowid = ?'),
    deleteStamp: db.prepare('DELETE FROM meetings_stamps WHERE path = ?'),
    insertFts: db.prepare('INSERT INTO meetings_fts(header, summary, transcript) VALUES (?, ?, ?)'),
    upsertStamp: db.prepare('INSERT OR REPLACE INTO meetings_stamps(path, id, source, date, stamp, fts_rowid, meta) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    findById: db.prepare('SELECT path FROM meetings_stamps WHERE id = ?'),
    matchAll: db.prepare('SELECT s.path, s.id, s.date, s.meta FROM meetings_fts f JOIN meetings_stamps s ON s.fts_rowid = f.rowid WHERE meetings_fts MATCH ?'),
    matchSource: db.prepare('SELECT s.path, s.id, s.date, s.meta FROM meetings_fts f JOIN meetings_stamps s ON s.fts_rowid = f.rowid WHERE meetings_fts MATCH ? AND s.source = ?'),
    instrAll: db.prepare('SELECT s.path, s.id, s.date, s.meta FROM meetings_fts f JOIN meetings_stamps s ON s.fts_rowid = f.rowid WHERE instr(f.header, ?) > 0 OR instr(f.summary, ?) > 0 OR instr(f.transcript, ?) > 0'),
    instrSource: db.prepare('SELECT s.path, s.id, s.date, s.meta FROM meetings_fts f JOIN meetings_stamps s ON s.fts_rowid = f.rowid WHERE (instr(f.header, ?) > 0 OR instr(f.summary, ?) > 0 OR instr(f.transcript, ?) > 0) AND s.source = ?'),
    listAll: db.prepare('SELECT path, meta FROM meetings_stamps ORDER BY date COLLATE NOCASE DESC, date ASC, id COLLATE NOCASE ASC, id DESC LIMIT ? OFFSET ?'),
    listSource: db.prepare('SELECT path, meta FROM meetings_stamps WHERE source = ? ORDER BY date COLLATE NOCASE DESC, date ASC, id COLLATE NOCASE ASC, id DESC LIMIT ? OFFSET ?'),
    countAll: db.prepare('SELECT COUNT(*) AS count FROM meetings_stamps'),
    countSource: db.prepare('SELECT COUNT(*) AS count FROM meetings_stamps WHERE source = ?')
  }
  dbStmts.set(db, cached)
  return cached
}

function fileStamp(path: string): string {
  try {
    const st = statSync(path)
    return `${st.ino}:${st.mtimeMs}:${st.size}`
  } catch {
    return '-'
  }
}

function folderStamp(path: string): string {
  return `${fileStamp(join(path, 'metadata.md'))}|${fileStamp(join(path, 'summary.md'))}|${fileStamp(join(path, 'transcript.md'))}`
}

function headerText(m: Pick<MeetingRecord, 'title' | 'date' | 'attendees'>): string {
  return [m.title, m.date, ...m.attendees].join('\n').toLowerCase()
}

function removeIndexedRow(stmts: MeetingsStmts, path: string): void {
  const row = stmts.rowidFor.get(path) as { fts_rowid: number | bigint } | undefined
  if (row) {
    stmts.deleteFts.run(row.fts_rowid)
    stmts.deleteStamp.run(path)
  }
}

function writeIndexedRow(stmts: MeetingsStmts, meeting: MeetingRecord, summary: string, transcript: string, stamp: string): void {
  removeIndexedRow(stmts, meeting.path)
  const { path: _path, ...meta } = meeting
  const { lastInsertRowid } = stmts.insertFts.run(headerText(meeting), summary.toLowerCase(), transcript.toLowerCase())
  stmts.upsertStamp.run(meeting.path, meeting.id, meeting.source, meeting.date, stamp, lastInsertRowid, JSON.stringify(meta))
}

function upsertIndexedMeeting(db: Database.Database, meeting: MeetingRecord, summary: string, transcript: string, stamp: string, movedFrom?: string | null): void {
  const stmts = getStmts(db)
  db.transaction(() => {
    if (movedFrom && movedFrom !== meeting.path) removeIndexedRow(stmts, movedFrom)
    writeIndexedRow(stmts, meeting, summary, transcript, stamp)
  }).immediate()
}

function deleteIndexedPath(db: Database.Database, stmts: MeetingsStmts, path: string): void {
  db.transaction(() => { removeIndexedRow(stmts, path) }).immediate()
}

function syncIndex(db: Database.Database): MeetingsStmts {
  const stmts = getStmts(db)
  const rootKey = JSON.stringify(activeRoots())
  const now = Date.now()
  if (indexState.db === db && indexState.roots === rootKey && now - indexState.syncedAt < SYNC_TTL) return stmts

  const live = new Map<string, string>()
  for (const path of folders()) live.set(path, folderStamp(path))

  const existing = new Map((stmts.allStamps.all() as { path: string; stamp: string }[]).map((r) => [r.path, r.stamp]))
  const removed: string[] = []
  for (const path of existing.keys()) if (!live.has(path)) removed.push(path)

  const changed: string[] = []
  for (const [path, stamp] of live) if (existing.get(path) !== stamp) changed.push(path)

  if (removed.length || changed.length) {
    const ready: { path: string; meeting: MeetingRecord | null; summary: string; transcript: string; stamp: string }[] = []
    for (const path of changed) {
      const m = record(path)
      if (!m) {
        if (existing.has(path)) removed.push(path)
        continue
      }
      // Re-compute stamp after record() in case legacy metadata.json was migrated to metadata.md.
      ready.push({
        path,
        meeting: m,
        summary: readOptional(join(path, 'summary.md')),
        transcript: readOptional(join(path, 'transcript.md')),
        stamp: folderStamp(path)
      })
    }
    if (removed.length || ready.length) {
      db.transaction(() => {
        for (const path of removed) removeIndexedRow(stmts, path)
        for (const item of ready) {
          if (item.meeting) writeIndexedRow(stmts, item.meeting, item.summary, item.transcript, item.stamp)
        }
      }).immediate()
    }
  }

  indexState = { db, roots: rootKey, syncedAt: Date.now() }
  return stmts
}

/**
 * Every lookup, search and digest walks the whole archive, so parsed metadata is cached per folder. Archive writes
 * replace files by rename, which gives a new inode, so any rewrite is seen even where timestamps are coarse.
 */
const parsed = new Map<string, { stamp: string; value: MeetingRecord | null }>()

function record(path: string): MeetingRecord | null {
  let stamp: string | null = null
  try {
    const st = statSync(join(path, 'metadata.md'))
    stamp = `${st.ino}:${st.mtimeMs}:${st.size}`
  } catch {
    // No Markdown metadata yet (legacy JSON is migrated below): parse without caching.
  }
  const hit = stamp ? parsed.get(path) : undefined
  if (hit && hit.stamp === stamp) return hit.value && { ...hit.value }
  const value = readRecord(path)
  if (stamp) {
    if (parsed.size > 20_000) parsed.clear()
    parsed.set(path, { stamp, value })
  }
  return value && { ...value }
}

function readRecord(path: string): MeetingRecord | null {
  try {
    const markdownPath = join(path, 'metadata.md')
    let meta: Omit<MeetingRecord, 'path'>
    try {
      const markdown = readFileSync(markdownPath, 'utf8')
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)
      if (!frontmatter) return null
      meta = parseYaml(frontmatter[1]) as Omit<MeetingRecord, 'path'>
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
      const legacyPath = join(path, 'metadata.json')
      meta = JSON.parse(readFileSync(legacyPath, 'utf8')) as Omit<MeetingRecord, 'path'>
      if (meta?.source !== 'granola' || typeof meta.id !== 'string') return null
      writeMetadata(markdownPath, meta)
      unlinkSync(legacyPath)
    }
    return ['granola', 'wispr-flow', 'inperson'].includes(meta?.source) && typeof meta.id === 'string' && Array.isArray(meta.attendees) && typeof meta.date === 'string' ? { ...meta, path } : null
  } catch {
    return null
  }
}

function writeMetadata(path: string, metadata: Omit<MeetingRecord, 'path'>): void {
  writePrivate(path, `---\n${stringifyYaml(metadata)}---\n\n# ${metadata.title}\n`)
}

function listMeetingsScan(limit: number, offset: number, source?: MeetingRecord['source']): MeetingRecord[] {
  return files().flatMap((p) => record(p) ?? [])
    .filter((meeting) => !source || meeting.source === source)
    .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
    .slice(offset, offset + limit)
}

export function listMeetings(limit = 100, offset = 0, source?: MeetingRecord['source']): MeetingRecord[] {
  if (limit <= 0) return []
  const db = offset >= 0 && Number.isFinite(offset) ? tryGetDb() : null
  if (db) {
    try {
      const stmts = syncIndex(db)
      const sqlLimit = Number.isFinite(limit) ? Math.floor(limit) : -1
      const sqlOffset = Math.floor(offset)
      const rows = (source
        ? stmts.listSource.all(source, sqlLimit, sqlOffset)
        : stmts.listAll.all(sqlLimit, sqlOffset)) as { path: string; meta: string }[]
      return rows.map((row) => ({ ...(JSON.parse(row.meta) as Omit<MeetingRecord, 'path'>), path: row.path }))
    } catch { /* fall back to direct archive scan */ }
  }
  return listMeetingsScan(limit, offset, source)
}

export function countMeetings(source?: MeetingRecord['source']): number {
  const db = tryGetDb()
  if (db) {
    try {
      const stmts = syncIndex(db)
      const row = (source ? stmts.countSource.get(source) : stmts.countAll.get()) as { count: number }
      return row.count
    } catch { /* fall back to direct archive scan */ }
  }
  return files().flatMap((p) => record(p) ?? []).filter((meeting) => !source || meeting.source === source).length
}

/** Lazy walk of the archive, one folder per step, so a background scan can yield between folders. */
export function* walkMeetings(): Generator<MeetingRecord | null> {
  for (const path of folders()) yield record(path)
}

let archived: ((meeting: MeetingRecord, summary: string) => void) | null = null
export function onMeetingArchived(fn: (meeting: MeetingRecord, summary: string) => void): void { archived = fn }

/** `known` is a record the caller already listed; it skips rescanning the whole archive. */
export function readMeetingNotes(id: string, known?: MeetingRecord): MeetingRecord & { summary: string } {
  const m = known?.id === id ? known : findMeeting(id)
  return { ...m, summary: readFileSync(join(m.path, 'summary.md'), 'utf8') }
}

export function readMeeting(id: string): MeetingRecord & { summary: string; transcript: string } {
  const m = readMeetingNotes(id)
  return { ...m, transcript: readFileSync(join(m.path, 'transcript.md'), 'utf8') }
}

function findMeeting(id: string): MeetingRecord {
  const db = tryGetDb()
  if (db) {
    try {
      const stmts = getStmts(db)
      const rows = stmts.findById.all(id) as { path: string }[]
      const roots = activeRoots()
      for (const root of roots) {
        for (const row of rows) {
          if (!isUnderRoot(row.path, root)) continue
          const m = record(row.path)
          if (m?.id === id) return m
          deleteIndexedPath(db, stmts, row.path)
        }
      }
    } catch { /* fall back to folder walk */ }
  }
  const m = files().map(record).find((x) => x?.id === id)
  if (!m) throw new UsageError(`No archived meeting with ID ${id}`)
  if (db) {
    try {
      upsertIndexedMeeting(db, m, readOptional(join(m.path, 'summary.md')), readOptional(join(m.path, 'transcript.md')), folderStamp(m.path))
    } catch { /* best-effort index fill */ }
  }
  return m
}

/** One bounded page of a summary or transcript; reads only that file. */
export function meetingText(id: string, section: 'summary' | 'transcript', offset = 0, maxChars = 8000, known?: MeetingRecord) {
  const m = known ?? findMeeting(id)
  const text = readOptional(join(m.path, `${section}.md`))
  const end = offset + maxChars
  return { text: text.slice(offset, end), nextOffset: end < text.length ? end : null, totalChars: text.length }
}

/** Agent view: metadata plus the first summary page. Transcripts (up to 2 MB) are paged through meetings_text, never inlined. */
export function readMeetingBounded(id: string, maxChars = 8000) {
  const m = findMeeting(id)
  const summary = meetingText(id, 'summary', 0, maxChars, m)
  let transcriptChars = 0
  try { transcriptChars = statSync(join(m.path, 'transcript.md')).size } catch { /* none archived */ }
  const { path: _path, ...meta } = m
  return {
    ...meta, summary: summary.text, summaryChars: summary.totalChars, summaryNextOffset: summary.nextOffset,
    transcriptBytes: m.transcriptStatus === 'available' ? transcriptChars : 0,
    note: m.transcriptStatus === 'available' ? 'Page the transcript with meetings_text {section:"transcript"} only if the summary does not answer the question.' : 'No transcript was archived for this meeting.'
  }
}

/** Digest never reads transcript files or more than its total note budget. */
export function meetingDigestContext(now = Date.now(), maxChars = 18000) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: cfg().timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
  const part = (name: string) => parts.find(p => p.type === name)?.value ?? ''
  const day = `${part('year')}-${part('month')}-${part('day')}`
  let remaining = maxChars, noteChars = 0
  const today = files(day).flatMap((p) => record(p) ?? []).filter(m => m.day === day).sort((a, b) => b.date.localeCompare(a.date))
  const meetings = []
  for (const m of today) {
    const meta = { id: m.id, title: m.title, date: m.date, attendees: m.attendees, source: m.source }
    // Leave room for JSON escaping (notably newlines) and metadata, so the
    // harness result wrapper never cuts this response into invalid JSON.
    remaining -= JSON.stringify(meta).length + 80
    if (remaining < 0) break
    const text = readOptional(join(m.path, 'summary.md'))
    let summary = text.slice(0, Math.max(0, Math.floor(remaining / 2)))
    while (summary && JSON.stringify(summary).length > remaining) summary = summary.slice(0, Math.floor(summary.length / 2))
    remaining -= JSON.stringify(summary).length
    noteChars += summary.length
    meetings.push({ ...meta, summary, truncated: summary.length < text.length })
  }
  return { day, meetings, noteChars, omittedMeetings: today.length - meetings.length }
}

function searchMeetingsScan(terms: string[], limit: number, offset: number, source?: MeetingRecord['source']): MeetingRecord[] {
  return files().flatMap((p) => record(p) ?? []).filter(m => !source || m.source === source).flatMap((m) => {
    // Search terms are clues, not an all-words constraint: callers often combine a person and topic,
    // while the archive may use a different attendee/title spelling. Rank partial matches so those
    // broad queries still surface useful calls without letting a weak match outrank an exact one.
    const matched = new Set<string>()
    for (const read of [() => [m.title, m.date, ...m.attendees].join('\n'), () => readOptional(join(m.path, 'summary.md')), () => readOptional(join(m.path, 'transcript.md'))]) {
      const text = read().toLowerCase()
      for (const term of terms) if (text.includes(term)) matched.add(term)
      if (matched.size === terms.length) break
    }
    return matched.size ? [{ meeting: m, score: matched.size }] : []
  }).sort((a, b) => b.score - a.score || b.meeting.date.localeCompare(a.meeting.date) || a.meeting.id.localeCompare(b.meeting.id))
    .slice(offset, offset + limit)
    .map(({ meeting }) => meeting)
}

export function searchMeetings(query: string, limit = 30, offset = 0, source?: MeetingRecord['source']): MeetingRecord[] {
  const terms = [...new Set(query.toLowerCase().trim().split(/\s+/).filter(Boolean))]
  if (!terms.length) return []
  const db = terms.some((t) => t.includes('\0')) ? null : tryGetDb()
  if (db) {
    try {
      const stmts = syncIndex(db)
      const hits = new Map<string, { path: string; id: string; date: string; meta: string; score: number }>()
      for (const term of terms) {
        let rows: { path: string; id: string; date: string; meta: string }[]
        if ([...term].length >= 3) {
          const ftsQuery = `"${term.replace(/"/g, '""')}"`
          rows = (source ? stmts.matchSource.all(ftsQuery, source) : stmts.matchAll.all(ftsQuery)) as typeof rows
        } else {
          rows = (source ? stmts.instrSource.all(term, term, term, source) : stmts.instrAll.all(term, term, term)) as typeof rows
        }
        for (const row of rows) {
          const prev = hits.get(row.path)
          if (prev) prev.score++
          else hits.set(row.path, { ...row, score: 1 })
        }
      }
      return [...hits.values()]
        .sort((a, b) => b.score - a.score || b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
        .slice(offset, offset + limit)
        .map((hit) => ({ ...(JSON.parse(hit.meta) as Omit<MeetingRecord, 'path'>), path: hit.path }))
    } catch { /* fall back to direct archive scan */ }
  }
  return searchMeetingsScan(terms, limit, offset, source)
}

/** `previous` (a record, or null for none) is what the caller already knows exists under this ID; it skips rescanning the archive. */
export function archiveMeeting(input: MeetingInput, previous?: MeetingRecord | null): MeetingRecord {
  const id = input.id.trim()
  const title = input.title.trim()
  const source = input.source ?? 'granola'
  if (!id || !title || !input.summary.trim()) throw new UsageError('Meeting ID, title and summary are required')
  if (id.length > 300 || title.length > 500 || input.summary.length > 500_000 || (input.transcript?.length ?? 0) > 2_000_000) throw new UsageError('Meeting content exceeds archive limits')
  const day = dayFor(input.date)
  const path = folder(id, day, source)
  let existing = existsSync(path) ? record(path) : null
  if (existing && existing.id !== id) throw new Error('Meeting archive ID collision')
  let movedFrom: string | null = null
  if (!existing) {
    const moved = source === 'granola' ? (previous === undefined ? files().map(record).find((m) => m?.source === 'granola' && m.id === id && m.path !== path) : previous?.source === 'granola' && previous.path !== path ? previous : null) : null
    if (moved && !existsSync(path)) {
      mkdirSync(join(meetingsRoot(), day), { recursive: true, mode: 0o700 })
      renameSync(moved.path, path)
      parsed.delete(moved.path)
      movedFrom = moved.path
      existing = { ...moved, path }
    }
  }
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const transcript = input.transcript?.trim() ? input.transcript : null
  const hasTranscript = !!transcript || existing?.transcriptStatus === 'available'
  const metadata: Omit<MeetingRecord, 'path'> = {
    id, title, date: input.date, day, attendees: input.attendees ?? [], source,
    archivedAt: new Date().toISOString(), transcriptStatus: hasTranscript ? 'available' : 'unavailable'
  }
  writePrivate(join(path, 'summary.md'), input.summary)
  if (transcript) writePrivate(join(path, 'transcript.md'), transcript)
  else if (!hasTranscript) writePrivate(join(path, 'transcript.md'), UNAVAILABLE_TRANSCRIPT)
  writeMetadata(join(path, 'metadata.md'), metadata)
  const saved = { ...metadata, path }
  const db = tryGetDb()
  if (db) {
    try {
      const transcriptText = transcript ?? (hasTranscript ? readOptional(join(path, 'transcript.md')) : UNAVAILABLE_TRANSCRIPT)
      upsertIndexedMeeting(db, saved, input.summary, transcriptText, folderStamp(path), movedFrom)
    } catch {
      indexState.syncedAt = 0
    }
  } else {
    indexState.syncedAt = 0
  }
  archived?.(saved, input.summary)
  return saved
}
