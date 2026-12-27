import type Database from 'better-sqlite3'
import { existsSync, promises as fsPromises, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { cfg } from './config'
import { getDb, kvGet, kvSet, listRuns } from './db'
import { recordRsiMetric } from './rsi-metrics'
import { expandHome } from './paths'
import { UsageError } from './errors'

interface ContextRecord {
  id: string
  type: string | null
  aliases: string[]
  status: string | null
  updated: string | null
  created: string | null
  expires: string | null
  sources: string[]
  path: string
  root: string
  links: string[]
  body: string
}

/** Navigation files, not records: never search hits or backlinks. */
const NAV = ['index.md', 'SCHEMA.md']
/** One-pagers already injected at session start; pointing at them again would only cost tokens. */
const SNAPSHOTS = ['PROFILE.md', 'NOW.md', 'TASKS.md']
const NAV_SET = new Set(NAV)
const NAV_OR_SNAPSHOTS = new Set([...NAV, ...SNAPSHOTS])
/**
 * Body limits that keep each record about one subject. Retrieval only saves tokens when a hit is small and specific:
 * a broad record costs as much to open as loading memory upfront. Timeline digests summarise many subjects, so they get more room.
 */
const RECORD_LIMITS: Record<string, number> = { recap: 4000, conversation: 3000 }
export const DEFAULT_RECORD_LIMIT = 1500
export const recordLimit = (type: string | null) => (type && RECORD_LIMITS[type]) || DEFAULT_RECORD_LIMIT
const LINK = /\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g

function configuredRoots(): string[] {
  const configured = cfg().memory.contextRoots
  return (configured.length ? configured : [join(expandHome(cfg().memory.memoriesDir), 'Context')]).map(expandHome)
}
export function roots(): string[] {
  return configuredRoots().filter((r) => existsSync(r))
}

function walk(dir: string, out: string[], depth = 0): void {
  if (depth > 8) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out, depth + 1)
    else if (e.isFile() && e.name.endsWith('.md')) out.push(p)
  }
}

async function walkAsync(dir: string, out: string[], gen: number, depth = 0): Promise<void> {
  if (depth > 8 || gen !== cacheGen) return
  let entries
  try {
    entries = await fsPromises.readdir(dir, { withFileTypes: true })
  } catch (err) {
    // Propagate root-level I/O failures (e.g. disconnected volume) so background refresh preserves the last good cache.
    if (depth === 0) throw err
    return
  }
  for (const e of entries) {
    if (gen !== cacheGen) return
    if (e.name.startsWith('.') || e.name === 'node_modules') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) await walkAsync(p, out, gen, depth + 1)
    else if (e.isFile() && e.name.endsWith('.md')) out.push(p)
  }
}

function stamp(path: string): string {
  try { const s = statSync(path); return `${s.mtimeMs}:${s.ctimeMs}:${s.size}:${s.ino}` } catch { return 'missing' }
}
async function stampAsync(path: string): Promise<string> {
  try { const s = await fsPromises.stat(path); return `${s.mtimeMs}:${s.ctimeMs}:${s.size}:${s.ino}` } catch { return 'missing' }
}
/** Saved with every parse. Bump it when parse(), stamp() or the saved fields change, so files an older build parsed are read again. */
const INDEX_VERSION = 2
/** A file changed this recently could change again without its stamp moving (coarse file clocks), so its parse is not reused after a restart. */
const SETTLED_MS = 2000
const settled = (version: string, scannedAt: number) => scannedAt - Number(version.split(':')[1]) > SETTLED_MS
interface ContextCache {
  roots: string
  records?: ContextRecord[]
  byId?: Map<string, ContextRecord[]>
  files: Map<string, { stamp: string; record: ContextRecord }>
  at: number
  invalidated?: boolean
  db?: ReturnType<typeof getDb>
}
let contextCache: ContextCache | undefined
/**
 * External-edit staleness window. Once LIST_TTL elapses without an invalidation, records() serves the cached snapshot immediately and triggers one
 * coalesced async background refresh so external edits are picked up without blocking the main thread.
 */
const LIST_TTL = 10_000
const ASYNC_STAT_CONCURRENCY = 32
let cacheGen = 0
let refreshInFlight: Promise<void> | undefined

function parseText(path: string, root: string, text: string): ContextRecord {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  let fm: Record<string, unknown> = {}
  if (m) {
    try {
      fm = (parseYaml(m[1]) as Record<string, unknown>) ?? {}
    } catch {
      fm = {}
    }
  }
  const body = m ? text.slice(m[0].length) : text
  const aliases = Array.isArray(fm.aliases) ? fm.aliases.map(String) : typeof fm.aliases === 'string' ? fm.aliases.split(',').map((s) => s.trim()) : []
  return {
    id: String(fm.id ?? basename(path, '.md')),
    type: fm.type ? String(fm.type) : null,
    aliases,
    status: fm.status ? String(fm.status) : null,
    updated: fm.updated ? String(fm.updated) : null,
    created: fm.created ? String(fm.created) : null,
    expires: fm.expires ? String(fm.expires) : null,
    sources: Array.isArray(fm.sources) ? fm.sources.map(String) : [],
    path,
    root,
    links: [...new Set([...body.matchAll(LINK)].map((x) => x[1].trim()))],
    body
  }
}

function parse(path: string, root: string): ContextRecord {
  return parseText(path, root, readFileSync(path, 'utf8'))
}

/** What parse() found last time. The body stays in context_fts until something asks for it. */
type Rowid = number | bigint
type Db = ReturnType<typeof getDb>
type Found = Map<string, { stamp: string; root: string }>
type Meta = Omit<ContextRecord, 'path' | 'root' | 'body'>

/** A record without its body, which is read when asked for and never kept: context_fts already holds it. */
class SavedRecord implements ContextRecord {
  id; type; aliases; status; updated; created; expires; sources; path; root; links
  #db: Db
  #row: Rowid
  constructor(db: Db, meta: Meta, path: string, root: string, row: Rowid) {
    this.id = meta.id; this.type = meta.type; this.aliases = meta.aliases; this.status = meta.status
    this.updated = meta.updated; this.created = meta.created; this.expires = meta.expires; this.sources = meta.sources
    this.path = path; this.root = root; this.links = meta.links
    this.#db = db; this.#row = row
  }
  get body(): string {
    // A forgotten record's body is left out of the search index.
    const saved = this.status === 'forgotten' ? undefined : indexedBody(this.#db, this.#row, this.path)
    if (saved !== undefined) return saved
    try { return parse(this.path, this.root).body } catch { return '' }
  }
}
function parseMeta(text: string): Meta {
  const meta = JSON.parse(text) as Meta
  if (typeof meta?.id !== 'string' || ![meta.aliases, meta.sources, meta.links].every(Array.isArray)) throw new Error('Damaged context index')
  return meta
}
const ftsStmts = new WeakMap<Db, { search?: Database.Statement; body?: Database.Statement }>()
function getFtsStmt(db: Db, kind: 'search' | 'body'): Database.Statement {
  let cached = ftsStmts.get(db)
  if (!cached) { cached = {}; ftsStmts.set(db, cached) }
  if (kind === 'search') return cached.search ??= db.prepare('SELECT path, body FROM context_fts WHERE context_fts MATCH ?')
  return cached.body ??= db.prepare('SELECT body FROM context_fts WHERE rowid = ? AND path = ?')
}
function indexedBody(db: Db, row: Rowid, path: string): string | undefined {
  try { return (getFtsStmt(db, 'body').get(row, path) as { body: string | null } | undefined)?.body ?? undefined } catch { return undefined }
}

const INDEX_TABLES = `CREATE VIRTUAL TABLE IF NOT EXISTS context_fts USING fts5(path UNINDEXED, id, aliases, body, tokenize='unicode61');
  CREATE TABLE IF NOT EXISTS context_stamps(path TEXT PRIMARY KEY, stamp TEXT NOT NULL, fts_rowid INTEGER, parser INTEGER, meta TEXT)`
interface SavedIndex { stamps: Map<string, string>; reusable: Map<string, ContextRecord> }

/**
 * The saved stamps and, when restoring, the records whose file has not changed since. Undefined when any part is damaged
 * or missing: nothing in it is trusted then, and the whole index is rebuilt.
 */
function readIndex(db: Db, found: Found, restoring: boolean): SavedIndex | undefined {
  try {
    const columns = (db.prepare('PRAGMA table_info(context_stamps)').all() as { name: string }[]).map(c => c.name)
    if (!['fts_rowid', 'parser', 'meta'].every(name => columns.includes(name))) return undefined
    // Exactly one search row per file, holding that file's path (c0) and some text (c3). Only the start of each row is read.
    const { files, rows, matched } = db.prepare(`SELECT (SELECT COUNT(*) FROM context_stamps) AS files, (SELECT COUNT(*) FROM context_fts_docsize) AS rows,
      (SELECT COUNT(*) FROM context_stamps s JOIN context_fts_docsize d ON d.id = s.fts_rowid JOIN context_fts_content c ON c.id = d.id AND c.c0 = s.path AND typeof(c.c3) = 'text') AS matched`).get() as Record<string, number>
    if (files !== rows || files !== matched) return undefined
    const stamps = new Map<string, string>(), reusable = new Map<string, ContextRecord>()
    const meta = restoring ? `CASE parser WHEN ${INDEX_VERSION} THEN meta END` : 'NULL'
    for (const row of db.prepare(`SELECT path, stamp, fts_rowid, ${meta} AS meta FROM context_stamps`).iterate() as Iterable<{ path: string; stamp: string; fts_rowid: Rowid; meta: string | null }>) {
      const file = found.get(row.path)
      stamps.set(row.path, row.stamp)
      if (row.meta !== null && file?.stamp === row.stamp) reusable.set(row.path, new SavedRecord(db, parseMeta(row.meta), row.path, file.root, row.fts_rowid))
    }
    return { stamps, reusable }
  } catch { return undefined }
}

function scanDb(): Db | undefined {
  try { return getDb() } catch { return undefined }
}

function reuseCache(cache: ContextCache | undefined, db: Db | undefined, found: Found): ContextCache | undefined {
  if (cache && cache.db === db && found.size === cache.files.size && [...found].every(([path, f]) => cache.files.get(path)?.stamp === f.stamp)) {
    cache.at = Date.now()
    cache.invalidated = false
    return cache
  }
  return undefined
}

function reusableFile(cache: ContextCache | undefined, index: SavedIndex | undefined, restoring: boolean, path: string, version: string) {
  const saved = index?.reusable.get(path)
  if (saved) return { stamp: version, record: saved }
  const old = cache?.files.get(path)
  if (old?.stamp === version && (!(old.record instanceof SavedRecord) || (!restoring && index?.stamps.get(path) === version))) return old
  return undefined
}

function publishCache(rootKey: string, db: Db | undefined, files: ContextCache['files'], index: SavedIndex | undefined, restoring: boolean, scannedAt: number): ContextCache {
  const next: ContextCache = { roots: rootKey, at: Date.now(), files }
  if (db) try {
    saveIndex(db, files, index, restoring, scannedAt)
    next.db = db
  } catch { /* memory still works when the database is unavailable */ }
  contextCache = next
  return next
}

function refreshSync(live: string[], rootKey: string, cache: ContextCache | undefined): ContextCache {
  cacheGen++
  const db = scanDb()
  const scannedAt = Date.now()
  const found: Found = new Map()
  for (const root of live) {
    const paths: string[] = []; walk(root, paths)
    for (const path of paths) found.set(path, { stamp: stamp(path), root })
  }
  const reusable = reuseCache(cache, db, found)
  if (reusable) return reusable

  const restoring = cache?.db !== db
  const index = db && readIndex(db, found, restoring)
  const files: ContextCache['files'] = new Map()
  for (const [path, { stamp: version, root }] of found) {
    try {
      files.set(path, reusableFile(cache, index, restoring, path, version) ?? { stamp: version, record: parse(path, root) })
    } catch { /* removed during scan */ }
  }
  return publishCache(rootKey, db, files, index, restoring, scannedAt)
}

function ensureCache(syncIfStale = false): ContextCache {
  const live = roots()
  const rootKey = JSON.stringify(live)
  const cache = contextCache?.roots === rootKey ? contextCache : undefined
  if (!cache || cache.invalidated) return refreshSync(live, rootKey, cache)
  if (Date.now() - cache.at >= LIST_TTL) {
    if (syncIfStale) return refreshSync(live, rootKey, cache)
    scheduleAsyncRefresh(live, rootKey, cache)
  }
  return cache
}

export function records(opts?: { syncIfStale?: boolean }): ContextRecord[] {
  const cache = ensureCache(opts?.syncIfStale)
  return cache.records ??= Array.from(cache.files.values(), f => f.record)
}

export function recordsById(root: string, id: string): ContextRecord[] {
  const cache = ensureCache(true)
  if (!cache.byId) {
    const map = new Map<string, ContextRecord[]>()
    for (const { record } of cache.files.values()) {
      const key = record.id.toLowerCase()
      const list = map.get(key)
      if (list) list.push(record)
      else map.set(key, [record])
    }
    cache.byId = map
  }
  return (cache.byId.get(id.toLowerCase()) ?? []).filter(r => r.root === root)
}

interface IndexStmts {
  rowidFor: Database.Statement
  removeByRowid: Database.Statement
  removeByPath: Database.Statement
  forget: Database.Statement
  insert: Database.Statement
  remember: Database.Statement
}
const indexStmts = new WeakMap<Db, IndexStmts>()
function getIndexStmts(db: Db): IndexStmts {
  let cached = indexStmts.get(db)
  if (!cached) {
    cached = {
      rowidFor: db.prepare('SELECT fts_rowid FROM context_stamps WHERE path = ?'),
      removeByRowid: db.prepare('DELETE FROM context_fts WHERE rowid = ? AND path = ?'),
      removeByPath: db.prepare('DELETE FROM context_fts WHERE path = ?'),
      forget: db.prepare('DELETE FROM context_stamps WHERE path = ?'),
      insert: db.prepare('INSERT INTO context_fts(path, id, aliases, body) VALUES (?, ?, ?, ?)'),
      remember: db.prepare('INSERT OR REPLACE INTO context_stamps(path, stamp, fts_rowid, parser, meta) VALUES (?, ?, ?, ?, ?)')
    }
    indexStmts.set(db, cached)
  }
  return cached
}
function indexFileRecord(db: Db, stmts: IndexStmts, path: string, file: { stamp: string; record: ContextRecord }, scannedAt: number): SavedRecord {
  const { id, type, aliases, status, updated, created, expires, sources, links } = file.record
  const meta: Meta = { id, type, aliases, status, updated, created, expires, sources, links }
  const { lastInsertRowid } = stmts.insert.run(path, `${id} ${basename(path, '.md')}`, aliases.join(' '), status === 'forgotten' ? '' : file.record.body)
  stmts.remember.run(path, file.stamp, lastInsertRowid, INDEX_VERSION, settled(file.stamp, scannedAt) ? JSON.stringify(meta) : null)
  return new SavedRecord(db, meta, path, file.record.root, lastInsertRowid)
}

/** Brings the saved index in line with files, whole or not at all, then lets go of the bodies it now holds. */
function saveIndex(db: Db, files: ContextCache['files'], index: SavedIndex | undefined, restoring: boolean, scannedAt: number): void {
  const current = (path: string) => !!index && index.stamps.get(path) === files.get(path)?.stamp && (!restoring || index.reusable.has(path))
  const removed = index ? [...index.stamps.keys()].filter(path => !files.has(path)) : []
  const added = [...files].filter(([path]) => !current(path))
  if (index && !removed.length && !added.length) return
  const saved: [string, SavedRecord][] = []
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!index) {
      db.exec(`DROP TABLE IF EXISTS context_fts; DROP TABLE IF EXISTS context_stamps; ${INDEX_TABLES}`)
      indexStmts.delete(db)
      ftsStmts.delete(db)
    }
    const stmts = getIndexStmts(db)
    // Read the current rowid under the write lock: another process could have indexed the path during the scan.
    if (index) for (const path of [...removed, ...added.map(([path]) => path)]) unindexFile(stmts, path)
    for (const [path, file] of added) saved.push([path, indexFileRecord(db, stmts, path, file, scannedAt)])
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* best-effort rollback */ }
    indexStmts.delete(db)
    throw err
  }
  for (const [path, record] of saved) files.get(path)!.record = record
}

function unindexFile(stmts: IndexStmts, path: string): void {
  const row = stmts.rowidFor.get(path) as { fts_rowid: Rowid | null } | undefined
  if (row?.fts_rowid != null) {
    if (!stmts.removeByRowid.run(row.fts_rowid, path).changes) stmts.removeByPath.run(path)
  } else if (row) {
    stmts.removeByPath.run(path)
  }
  stmts.forget.run(path)
}

async function mapScan<T, R>(items: T[], current: () => boolean, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < items.length && current()) {
      const i = cursor++
      results[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(ASYNC_STAT_CONCURRENCY, items.length) }, worker))
  return results
}

function scheduleAsyncRefresh(live: string[], rootKey: string, cache: ContextCache): void {
  if (refreshInFlight) return
  const gen = cacheGen
  const current = () => gen === cacheGen && contextCache === cache
  refreshInFlight = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
    if (!current()) return
    const scannedAt = Date.now()
    const discovered: { root: string; path: string }[] = []
    for (const root of live) {
      const paths: string[] = []
      await walkAsync(root, paths, gen)
      if (!current()) return
      for (const path of paths) discovered.push({ root, path })
    }
    const stamps = await mapScan(discovered, current, async ({ root, path }) => ({ root, path, stamp: await stampAsync(path) }))
    if (!current()) return
    const found: Found = new Map()
    for (const { path, root, stamp: version } of stamps) if (version !== 'missing') found.set(path, { stamp: version, root })
    const db = scanDb()
    if (reuseCache(cache, db, found)) return
    const restoring = cache.db !== db
    const index = db && readIndex(db, found, restoring)
    const entries = await mapScan([...found], current, async ([path, { stamp: version, root }]) => {
      try {
        const entry = reusableFile(cache, index, restoring, path, version)
          ?? { stamp: version, record: parseText(path, root, await fsPromises.readFile(path, 'utf8')) }
        return [path, entry] as const
      } catch { return undefined }
    })
    if (!current() || JSON.stringify(roots()) !== rootKey) return
    publishCache(rootKey, db, new Map(entries.filter(entry => entry !== undefined)), index, restoring, scannedAt)
  }).catch(() => {
    if (current()) cache.at = Date.now()
  }).finally(() => {
    refreshInFlight = undefined
  })
}

export function invalidateContext(): void {
  cacheGen++
  const cache = contextCache
  if (cache) {
    cache.at = 0
    cache.invalidated = true
  }
}

/** Resolves when any in-flight background context refresh finishes (no-op if idle). */
export function flushContextRefresh(): Promise<void> {
  return refreshInFlight ?? Promise.resolve()
}

/**
 * Incrementally apply a single in-process write or delete to the warm cache and SQLite index.
 * Keeps `cache.at` at the last full-scan timestamp so external edits are still detected on the
 * normal LIST_TTL cadence. Any unexpected state falls back to invalidateContext().
 */
export function syncContextFile(root: string, path: string, content?: string): void {
  const cache = contextCache
  if (!cache || cache.invalidated || Date.now() - cache.at >= LIST_TTL) {
    invalidateContext()
    return
  }
  const live = roots()
  const rootIdx = live.indexOf(root)
  if (cache.roots !== JSON.stringify(live) || rootIdx < 0) {
    invalidateContext()
    return
  }
  const rel = relative(root, path)
  if (!path.endsWith('.md') || !rel || rel.startsWith('..') || isAbsolute(rel)) {
    invalidateContext()
    return
  }
  const parts = rel.split(/[\\/]/)
  if (parts.length - 1 > 8 || parts.some(p => p.startsWith('.') || p === 'node_modules')) {
    invalidateContext()
    return
  }
  for (let i = rootIdx + 1; i < live.length; i++) {
    const nestedRel = relative(live[i], path)
    if (nestedRel && !nestedRel.startsWith('..') && !isAbsolute(nestedRel)) {
      invalidateContext()
      return
    }
  }
  const key = join(root, rel)
  const version = stamp(key)
  if (content !== undefined && version === 'missing') {
    invalidateContext()
    return
  }
  let entry: { stamp: string; record: ContextRecord } | undefined
  if (version !== 'missing') {
    try {
      const record = content !== undefined ? parseText(key, root, content) : parse(key, root)
      entry = { stamp: version, record }
    } catch {
      invalidateContext()
      return
    }
  }
  let db: Db | undefined
  try {
    db = getDb()
  } catch { /* memory still works when the database is unavailable */ }
  if (db !== cache.db) {
    invalidateContext()
    return
  }
  cacheGen++
  if (db) {
    try {
      const scannedAt = Date.now()
      const stmts = getIndexStmts(db)
      db.exec('BEGIN IMMEDIATE')
      try {
        unindexFile(stmts, key)
        const saved = entry && indexFileRecord(db, stmts, key, entry, scannedAt)
        db.exec('COMMIT')
        if (entry && saved) entry.record = saved
      } catch (err) {
        try { db.exec('ROLLBACK') } catch { /* best-effort rollback */ }
        throw err
      }
    } catch {
      indexStmts.delete(db)
      invalidateContext()
      return
    }
  }
  const prev = cache.files.get(key)
  if (!prev && entry && rootIdx < live.length - 1) {
    invalidateContext()
    return
  }
  if (!entry) {
    if (!prev) return
    cache.files.delete(key)
  } else {
    cache.files.set(key, entry)
  }
  cache.records = undefined
  if (cache.byId) {
    if (prev) {
      const oldKey = prev.record.id.toLowerCase()
      const list = cache.byId.get(oldKey)
      if (list) {
        const filtered = list.filter(r => r !== prev.record)
        if (filtered.length) cache.byId.set(oldKey, filtered)
        else cache.byId.delete(oldKey)
      }
    }
    if (entry) {
      const newKey = entry.record.id.toLowerCase()
      const list = cache.byId.get(newKey)
      if (list) list.push(entry.record)
      else cache.byId.set(newKey, [entry.record])
    }
  }
}
export function effectiveStatus(r: ContextRecord): string {
  return r.expires && Date.parse(r.expires) <= Date.now() && r.status !== 'forgotten' ? 'historical' : r.status || 'current'
}
/** One page of the tree, filtered, so maintenance never has to pull every record into context. */
export function contextList(opts: { type?: string; folder?: string; oversized?: boolean; offset?: number; limit?: number } = {}) {
  const { offset = 0, limit = 50 } = opts
  const folder = opts.folder?.replace(/^\/+|\/+$/g, '')
  const matches = records({ syncIfStale: true }).filter(r => r.status !== 'forgotten' && !NAV.includes(basename(r.path))
    && (!opts.type || r.type === opts.type)
    && (!folder || relative(r.root, r.path).startsWith(`${folder}/`))
    && (!opts.oversized || r.body.trim().length > recordLimit(r.type)))
    .sort((a, b) => a.path.localeCompare(b.path))
  return {
    roots: roots(), total: matches.length,
    records: matches.slice(offset, offset + limit).map(r => ({ id: r.id, type: r.type, aliases: r.aliases, status: effectiveStatus(r), updated: r.updated, path: relative(r.root, r.path), chars: r.body.trim().length, limit: recordLimit(r.type) })),
    nextOffset: offset + limit < matches.length ? offset + limit : null
  }
}

export function contextSearch(query: string, limit = 12, includeHistorical = false) {
  const q = query.toLowerCase().trim()
  const typed = [...new Set(q.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 1))]
  if (!typed.length) return []
  const started = performance.now()
  const all = records({ syncIfStale: true })
  // A misspelt name ("Samm", "Jonh") still finds its record: unknown words also try the nearest id/alias words.
  const terms = [...typed, ...typed.flatMap(t => nearNames(t, all))]
  const cache = contextCache
  interface ScoredHit {
    record: ContextRecord; rawBody: string
    id: string; type: string | null; path: string; aliases: string[]
    status: string; updated: string | null; sources: string[]
    score: number; named: boolean
  }
  const maxBodyScore = terms.length * 20
  const top: ScoredHit[] = []
  const scoreCandidate = (r: ContextRecord, indexed?: string | null) => {
    if (r.status === 'forgotten') return
    const slash = r.path.lastIndexOf('/')
    const fileName = slash >= 0 ? r.path.slice(slash + 1) : r.path
    if (NAV_SET.has(fileName)) return
    const status = effectiveStatus(r)
    if (!includeHistorical && status === 'historical') return
    const id = r.id.toLowerCase()
    const file = (fileName.endsWith('.md') ? fileName.slice(0, -3) : fileName).toLowerCase()
    const aliases = r.aliases.map((a) => a.toLowerCase())

    let score = 0, named = false
    if (id === q || file === q) score += 100
    if (aliases.includes(q)) score += 80
    for (const t of terms) {
      if (id.includes(t) || file.includes(t)) { score += 25; named = true }
      if (aliases.some((a) => a.includes(t))) { score += 20; named = true }
    }
    if (limit <= 0) return
    if (top.length >= limit) {
      const worst = top[top.length - 1]
      const maxScore = status === 'historical' ? (score + maxBodyScore) * 0.7 : score + maxBodyScore
      if (maxScore < worst.score || (maxScore === worst.score && r.id.localeCompare(worst.id) >= 0)) return
    }
    const rawBody = indexed ?? r.body
    const body = rawBody.toLowerCase()
    for (const t of terms) {
      let hits = 0, from = 0
      while (hits < 10) { const at = body.indexOf(t, from); if (at < 0) break; hits++; from = at + t.length }
      score += hits * 2
    }
    if (status === 'historical') score *= 0.7
    if (score <= 0) return
    if (top.length >= limit) {
      const worst = top[top.length - 1]
      if (score < worst.score || (score === worst.score && r.id.localeCompare(worst.id) >= 0)) return
    }
    const item: ScoredHit = { record: r, rawBody, id: r.id, type: r.type, path: r.path, aliases: r.aliases, status, updated: r.updated, sources: r.sources, score, named: named || score >= 80 }
    let pos = top.length
    while (pos > 0) {
      const prev = top[pos - 1]
      if (score < prev.score || (score === prev.score && r.id.localeCompare(prev.id) >= 0)) break
      pos--
    }
    top.splice(pos, 0, item)
    if (top.length > limit) top.pop()
  }
  let candidates: number | undefined
  if (cache?.db) {
    try {
      let matched = 0
      const hits = getFtsStmt(cache.db, 'search').iterate(terms.map(t => `"${t}"*`).join(' OR ')) as Iterable<{ path: string; body: string | null }>
      for (const hit of hits) {
        const record = cache.files.get(hit.path)?.record
        if (!record) continue
        matched++
        scoreCandidate(record, hit.body)
      }
      candidates = matched
    } catch { top.length = 0 }
  }
  if (candidates === undefined) {
    for (const record of all) scoreCandidate(record)
    candidates = all.length
  }
  recordRsiMetric('retrieval', { durationMs: performance.now() - started, candidates, records: all.length, succeeded: true })
  // Centre the excerpt on the first query term the body actually contains, not just the first term typed. Positions come
  // from the original text: lower-casing can change string length (e.g. "İ"), which would shift a lower-cased offset.
  const termRegexes = top.length ? terms.map(t => new RegExp(escapeRegExp(t), 'iu')) : []
  return top.map(({ record, rawBody, ...hit }) => {
    let i = -1
    for (const rx of termRegexes) {
      const at = rawBody.search(rx)
      if (at >= 0 && (i < 0 || at < i)) i = at
    }
    const snippet = i >= 0 ? rawBody.slice(Math.max(0, i - 120), i + 220).replace(/\s+/g, ' ').trim() : rawBody.slice(0, 200).replace(/\s+/g, ' ').trim()
    return { ...hit, snippet, related: relatedRecords(record, all).slice(0, 3).map(r => ({ id: r.id, type: r.type })) }
  })
}

function pushMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

/** One graph hop, within the same source tree; old or disputed neighbours are never implicit current context. */
function relatedRecords(record: ContextRecord, all: ContextRecord[]): ContextRecord[] {
  const graph = graphForRoot(all, record.root)
  const backlinks = backlinksForGraph(graph)
  const out = new Set<ContextRecord>()
  for (const link of record.links) {
    let target = resolveFromLookup(link, graph.lookup)
    if (target === record) target = resolveRecord(link, graph.live.filter(r => r !== record))
    if (target && target !== record) out.add(target)
  }
  const keys = [record.id, basename(record.path, '.md'), ...record.aliases]
  for (const key of keys) {
    const incoming = backlinks.get(key.toLowerCase())
    if (!incoming) continue
    for (const r of incoming) if (r !== record) out.add(r)
  }
  return [...out].sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.id.localeCompare(b.id) || graph.order.get(a)! - graph.order.get(b)!)
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The words of every id, filename and alias, built once per tree version. */
const nameWords = new WeakMap<ContextRecord[], Set<string>>()
function namesOf(all: ContextRecord[]): Set<string> {
  let names = nameWords.get(all)
  if (!names) {
    names = new Set<string>()
    const addWords = (text: string) => {
      for (const w of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) if (w.length > 2) names!.add(w)
    }
    for (const r of all) {
      addWords(r.id)
      const slash = r.path.lastIndexOf('/')
      const file = slash >= 0 ? r.path.slice(slash + 1) : r.path
      addWords(file.endsWith('.md') ? file.slice(0, -3) : file)
      for (const a of r.aliases) addWords(a)
    }
    nameWords.set(all, names)
  }
  return names
}
/** Id/alias words one edit away (two for long words) from a word that names nothing itself. */
function nearNames(term: string, all: ContextRecord[]): string[] {
  if (term.length < 4) return []
  const names = namesOf(all)
  if (names.has(term)) return []
  for (const n of names) if (n.startsWith(term)) return []
  const max = term.length >= 8 ? 2 : 1
  const out: string[] = []
  for (const n of names) {
    if (Math.abs(n.length - term.length) <= max && editDistance(term, n, max) <= max) {
      out.push(n)
      if (out.length === 3) break
    }
  }
  return out
}
/** Levenshtein distance, giving up (returning max + 1) as soon as it must exceed max. */
function editDistance(a: string, b: string, max: number): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    let best = i
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      best = Math.min(best, row[j])
    }
    if (best > max) return max + 1
    prev = row
  }
  return prev[b.length]
}

/** Lower-case word sequence, with the same plural folding as tool retrieval, padded for whole-phrase matching. */
function phraseTokens(text: string): string[] {
  const raw = text.toLowerCase().split(/[^\p{L}\p{N}]+/u)
  const out: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i]
    if (!w) continue
    out.push(w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w)
  }
  return out
}
const phrase = (text: string) => ` ${phraseTokens(text).join(' ')} `
const hintKeys = new WeakMap<ContextRecord, string[]>()
const HINT_TYPES = new Set(['person', 'organization', 'preference', 'decision', 'fact', 'workstream', 'topic'])

interface HintPosting {
  record: ContextRecord
  order: number
  /** Full padded phrase for multi-token keys; null for single-token keys (first-token match is exact). */
  key: string | null
}
const hintIndexCache = new WeakMap<ContextRecord[], Map<string, HintPosting[]>>()

function getHintIndex(all: ContextRecord[]): Map<string, HintPosting[]> {
  let index = hintIndexCache.get(all)
  if (index) return index
  // Pass 1: collect eligible records and token frequencies so multi-token phrases
  // are indexed under their rarest token (avoiding hot buckets like "my" or "project").
  const eligible: { record: ContextRecord; order: number; keys: string[] }[] = []
  const tokenFreq = new Map<string, number>()
  for (let i = 0; i < all.length; i++) {
    const r = all[i]
    if ((r.status || 'current') !== 'current' || !HINT_TYPES.has(r.type ?? '') || NAV_OR_SNAPSHOTS.has(basename(r.path))) continue
    let keys = hintKeys.get(r)
    if (!keys) {
      keys = [...new Set([r.id.replace(/[-_]+/g, ' '), ...r.aliases].map(phrase).filter(k => k.trim().length > 2))]
      hintKeys.set(r, keys)
    }
    if (keys.length === 0) continue
    eligible.push({ record: r, order: i, keys })
    for (let j = 0; j < keys.length; j++) {
      const k = keys[j]
      let start = 1
      while (start < k.length - 1) {
        const end = k.indexOf(' ', start)
        const tok = k.slice(start, end)
        tokenFreq.set(tok, (tokenFreq.get(tok) ?? 0) + 1)
        start = end + 1
      }
    }
  }
  index = new Map()
  for (let i = 0; i < eligible.length; i++) {
    const { record, order, keys } = eligible[i]
    for (let j = 0; j < keys.length; j++) {
      const k = keys[j]
      const secondSpace = k.indexOf(' ', 1)
      if (secondSpace === k.length - 1) {
        pushMap(index, k.slice(1, secondSpace), { record, order, key: null })
      } else {
        let bestTok = k.slice(1, secondSpace)
        let bestFreq = tokenFreq.get(bestTok) ?? 0
        let start = secondSpace + 1
        while (start < k.length - 1) {
          const end = k.indexOf(' ', start)
          const tok = k.slice(start, end)
          const freq = tokenFreq.get(tok) ?? 0
          if (freq < bestFreq) { bestTok = tok; bestFreq = freq }
          start = end + 1
        }
        pushMap(index, bestTok, { record, order, key: k })
      }
    }
  }
  hintIndexCache.set(all, index)
  return index
}

/**
 * Records a message names by id or alias ("Sam", "my gf", "takeout"), for a one-line pointer on that message. The agent then
 * knows a relevant record exists without anything being loaded: implicit personalization at a few tokens per message.
 */
export function memoryHints(text: string, limit = 3): { id: string; type: string | null; via?: string }[] {
  if (limit <= 0) return []
  const tokens = phraseTokens(text)
  if (tokens.length === 0 || (tokens.length === 1 && tokens[0].length < 2)) return []
  const all = records()
  const index = getHintIndex(all)
  const counts = new Map<ContextRecord, { matched: number; order: number }>()
  let said: string | undefined
  const uniqueTokens = tokens.length > 1 ? new Set(tokens) : tokens
  for (const tok of uniqueTokens) {
    const postings = index.get(tok)
    if (!postings) continue
    for (let i = 0; i < postings.length; i++) {
      const p = postings[i]
      if (p.record.expires && effectiveStatus(p.record) !== 'current') continue
      if (p.key !== null) {
        said ??= ` ${tokens.join(' ')} `
        if (!said.includes(p.key)) continue
      }
      const existing = counts.get(p.record)
      if (existing) existing.matched++
      else counts.set(p.record, { matched: 1, order: p.order })
    }
  }
  if (counts.size === 0) return []
  const direct = [...counts]
    .sort((a, b) =>
      b[1].matched - a[1].matched ||
      (b[0].updated ?? '').localeCompare(a[0].updated ?? '') ||
      a[0].id.localeCompare(b[0].id) ||
      a[1].order - b[1].order
    )
    .slice(0, limit)
  const hints: { id: string; type: string | null; via?: string }[] = direct.map(([r]) => ({ id: r.id, type: r.type }))
  for (const [r] of direct) {
    if (hints.length >= limit) break
    for (const related of relatedRecords(r, all)) {
      if (!HINT_TYPES.has(related.type ?? '')) continue
      if (hints.length >= limit) break
      if (!hints.some(h => h.id === related.id)) hints.push({ id: related.id, type: related.type, via: r.id })
    }
  }
  return hints
}

const MAP_ORDER: [string, string][] = [['person', 'people'], ['organization', 'orgs'], ['workstream', 'workstreams'], ['topic', 'topics'], ['preference', 'preferences'], ['decision', 'decisions'], ['fact', 'facts']]
const MAP_EXCLUDED = new Set([...NAV, ...SNAPSHOTS])
interface MemoryMapCacheEntry {
  day: string
  nextExpiryMs: number
  groups: { label: string; ids: string[] }[]
  byMaxChars: Map<number, string>
}
const memoryMapCache = new WeakMap<ContextRecord[], MemoryMapCacheEntry>()
/**
 * An index of what memory holds: current record ids by kind, most recently updated first. Ids only, so the agent knows what it
 * can look up (and that it should) without loading any of it.
 */
export function memoryMap(maxChars: number): string {
  if (maxChars <= 0) return ''
  const all = records()
  const now = Date.now()
  const day = new Date(now).toISOString().slice(0, 10)
  let entry = memoryMapCache.get(all)
  if (!entry || entry.day !== day || now >= entry.nextExpiryMs) {
    let nextExpiryMs = Infinity
    const buckets = new Map<string, ContextRecord[]>()
    for (const r of all) {
      if (r.status === 'forgotten' || (r.status || 'current') !== 'current' || MAP_EXCLUDED.has(basename(r.path))) continue
      if (r.expires) {
        const exp = Date.parse(r.expires)
        if (exp <= now) continue
        if (exp < nextExpiryMs) nextExpiryMs = exp
      }
      if (!r.type) continue
      const list = buckets.get(r.type)
      if (list) list.push(r)
      else buckets.set(r.type, [r])
    }
    const groups: { label: string; ids: string[] }[] = []
    for (const [type, label] of MAP_ORDER) {
      const list = buckets.get(type)
      if (!list?.length) continue
      list.sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.id.localeCompare(b.id))
      groups.push({ label, ids: list.map(r => r.id) })
    }
    entry = { day, nextExpiryMs, groups, byMaxChars: new Map() }
    memoryMapCache.set(all, entry)
  }
  const cached = entry.byMaxChars.get(maxChars)
  if (cached !== undefined) return cached
  if (!entry.groups.length) {
    if (entry.byMaxChars.size < 16) entry.byMaxChars.set(maxChars, '')
    return ''
  }
  // Every kind gets an equal share, so a long list of facts cannot crowd out the people.
  const share = Math.max(40, Math.floor(maxChars / entry.groups.length))
  const lines = entry.groups.map(({ label, ids }) => {
    let line = `${label} (${ids.length}):`
    let shown = 0
    for (const id of ids) {
      if (line.length + id.length + 2 > share - 6) break
      line += `${shown ? ',' : ''} ${id}`; shown++
    }
    return shown < ids.length ? `${line}${shown ? ',' : ''} …` : line
  })
  const result = lines.join('\n').slice(0, maxChars)
  if (entry.byMaxChars.size < 16) entry.byMaxChars.set(maxChars, result)
  return result
}

interface RecordLookup {
  all: ContextRecord[]
  byId: Map<string, ContextRecord>
  byBaseCase: Map<string, ContextRecord>
  bySlashSuffix?: Map<string, ContextRecord>
  byBaseLower: Map<string, ContextRecord>
  byAliasLower: Map<string, ContextRecord>
}
const recordLookups = new WeakMap<ContextRecord[], RecordLookup>()
function lookupFor(all: ContextRecord[]): RecordLookup {
  let cached = recordLookups.get(all)
  if (cached) return cached
  const byId = new Map<string, ContextRecord>()
  const byBaseCase = new Map<string, ContextRecord>()
  const byBaseLower = new Map<string, ContextRecord>()
  const byAliasLower = new Map<string, ContextRecord>()
  for (const r of all) {
    const id = r.id.toLowerCase()
    if (!byId.has(id)) byId.set(id, r)
    const slash = r.path.lastIndexOf('/')
    const file = slash >= 0 ? r.path.slice(slash + 1) : r.path
    const base = file.endsWith('.md') ? file.slice(0, -3) : file
    if (slash < 0) {
      if (!byBaseCase.has(r.path)) byBaseCase.set(r.path, r)
    } else {
      if (!byBaseCase.has(file)) byBaseCase.set(file, r)
      if (file.endsWith('.md') && !byBaseCase.has(base)) byBaseCase.set(base, r)
    }
    const baseLower = base.toLowerCase()
    if (!byBaseLower.has(baseLower)) byBaseLower.set(baseLower, r)
    for (const a of r.aliases) {
      const al = a.toLowerCase()
      if (!byAliasLower.has(al)) byAliasLower.set(al, r)
    }
  }
  cached = { all, byId, byBaseCase, byBaseLower, byAliasLower }
  recordLookups.set(all, cached)
  return cached
}
function slashSuffixMap(lookup: RecordLookup): Map<string, ContextRecord> {
  if (lookup.bySlashSuffix) return lookup.bySlashSuffix
  const map = new Map<string, ContextRecord>()
  for (const r of lookup.all) {
    if (!map.has(r.path)) map.set(r.path, r)
    for (let idx = r.path.indexOf('/'); idx >= 0; idx = r.path.indexOf('/', idx + 1)) {
      const sub = r.path.slice(idx + 1)
      if (!sub) continue
      if (!map.has(sub)) map.set(sub, r)
      if (sub.endsWith('.md')) {
        const noExt = sub.slice(0, -3)
        if (!map.has(noExt)) map.set(noExt, r)
      }
    }
  }
  lookup.bySlashSuffix = map
  return map
}
function resolveFromLookup(ref: string, lookup: RecordLookup): ContextRecord | null {
  const q = ref.toLowerCase()
  return (
    lookup.byId.get(q) ??
    (ref.includes('/') ? slashSuffixMap(lookup).get(ref) : lookup.byBaseCase.get(ref)) ??
    lookup.byBaseLower.get(q) ??
    lookup.byAliasLower.get(q) ??
    null
  )
}

export function resolveRecord(ref: string, all = records({ syncIfStale: true })): ContextRecord | null {
  return resolveFromLookup(ref, lookupFor(all))
}

interface GraphEdge { from: ContextRecord; to: ContextRecord; link: string; evidence?: string }
interface RootGraph {
  live: ContextRecord[]
  order: Map<ContextRecord, number>
  lookup: RecordLookup
  adj?: Map<ContextRecord, GraphEdge[]>
  backlinksByKey?: Map<string, ContextRecord[]>
  snippets?: Map<ContextRecord, string>
  nextExpiryMs: number
}
const rootGraphs = new WeakMap<ContextRecord[], Map<string, RootGraph>>()
function graphForRoot(all: ContextRecord[], root: string): RootGraph {
  const now = Date.now()
  let perRoot = rootGraphs.get(all)
  const cached = perRoot?.get(root)
  if (cached && now < cached.nextExpiryMs) return cached
  const live: ContextRecord[] = []
  let nextExpiryMs = Infinity
  for (const r of all) {
    if (r.root !== root) continue
    if (r.expires && r.status !== 'forgotten') {
      const exp = Date.parse(r.expires)
      if (exp > now && exp < nextExpiryMs) nextExpiryMs = exp
    }
    const slash = r.path.lastIndexOf('/')
    const file = slash >= 0 ? r.path.slice(slash + 1) : r.path
    if (effectiveStatus(r) === 'current' && !NAV_OR_SNAPSHOTS.has(file)) live.push(r)
  }
  const graph: RootGraph = { live, order: new Map(live.map((record, i) => [record, i])), lookup: lookupFor(live), nextExpiryMs }
  if (!perRoot) { perRoot = new Map(); rootGraphs.set(all, perRoot) }
  perRoot.set(root, graph)
  return graph
}
function adjForGraph(graph: RootGraph): Map<ContextRecord, GraphEdge[]> {
  if (graph.adj) return graph.adj
  const adj = new Map<ContextRecord, GraphEdge[]>()
  for (const from of graph.live) {
    const targets = new Set<ContextRecord>()
    for (const rawLink of from.links) {
      if (rawLink.includes('\n')) continue
      const to = resolveFromLookup(rawLink, graph.lookup)
      if (!to || to === from || targets.has(to)) continue
      targets.add(to)
      const edge: GraphEdge = { from, to, link: rawLink }
      let fromEdges = adj.get(from)
      if (!fromEdges) { fromEdges = []; adj.set(from, fromEdges) }
      fromEdges.push(edge)
      let toEdges = adj.get(to)
      if (!toEdges) { toEdges = []; adj.set(to, toEdges) }
      toEdges.push(edge)
    }
  }
  graph.adj = adj
  return adj
}
function backlinksForGraph(graph: RootGraph): Map<string, ContextRecord[]> {
  if (graph.backlinksByKey) return graph.backlinksByKey
  const backlinksByKey = new Map<string, ContextRecord[]>()
  for (const from of graph.live) {
    const seenKeys = new Set<string>()
    for (const rawLink of from.links) {
      const key = rawLink.toLowerCase()
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      const list = backlinksByKey.get(key)
      if (list) list.push(from)
      else backlinksByKey.set(key, [from])
    }
  }
  graph.backlinksByKey = backlinksByKey
  return backlinksByKey
}
function copyExcerpt(text: string): string {
  return Buffer.from(text, 'utf16le').toString('utf16le')
}

function edgeEvidence(edge: GraphEdge, bodyFor: (record: ContextRecord) => string): string {
  if (edge.evidence !== undefined) return edge.evidence
  const body = bodyFor(edge.from)
  for (const line of body.split('\n')) {
    for (const match of line.matchAll(LINK)) {
      if (match[1].trim() === edge.link) {
        const at = match.index ?? 0
        edge.evidence = copyExcerpt(line.slice(Math.max(0, at - 80), Math.max(0, at - 80) + 240))
        return edge.evidence
      }
    }
  }
  for (const match of body.matchAll(LINK)) {
    if (match[1].trim() === edge.link) {
      const idx = match.index ?? 0
      const lineStart = body.lastIndexOf('\n', idx - 1) + 1
      const lineEnd = body.indexOf('\n', idx)
      const line = body.slice(lineStart, lineEnd < 0 ? body.length : lineEnd)
      const at = idx - lineStart
      edge.evidence = copyExcerpt(line.slice(Math.max(0, at - 80), Math.max(0, at - 80) + 240))
      return edge.evidence
    }
  }
  edge.evidence = ''
  return ''
}

const MAX_BACKLINKS = 25
/**
 * One record plus its neighbourhood. content is the body only: id, type, status, dates and sources come back as fields,
 * so the frontmatter is never paid for twice. Each neighbour carries its type, so the agent can choose the next hop without opening it.
 */
export function contextRead(ref: string, offset = 0, maxChars = 4000) {
  const all = records({ syncIfStale: true })
  const r = resolveRecord(ref, all)
  if (!r) throw new UsageError(`No context record matches "${ref}". Try context_search.`)
  if (r.status === 'forgotten') throw new UsageError('This record was forgotten and is unavailable for retrieval')
  const content = r.body.trim()
  const live = all.filter(x => x.status !== 'forgotten' && x.root === r.root)
  // [[links]] resolve by id, filename or alias, so a backlink may use any of them.
  const keys = new Set([r.id, basename(r.path, '.md'), ...r.aliases].map(k => k.toLowerCase()))
  // index.md links every record; listing it as a backlink everywhere is pure noise.
  const backlinks = live.filter((x) => x !== r && !NAV.includes(basename(x.path)) && x.links.some((l) => keys.has(l.toLowerCase())))
  return {
    id: r.id, type: r.type, path: r.path,
    status: effectiveStatus(r), updated: r.updated, sources: r.sources,
    content: content.slice(offset, offset + maxChars), totalChars: content.length,
    nextOffset: offset + maxChars < content.length ? offset + maxChars : null,
    links: r.links.map((l) => { const x = resolveRecord(l, live); return { id: l, type: x?.type ?? null, path: x?.path ?? null } }),
    backlinks: backlinks.slice(0, MAX_BACKLINKS).map((x) => ({ id: x.id, type: x.type, path: x.path })),
    ...(backlinks.length > MAX_BACKLINKS ? { moreBacklinks: backlinks.length - MAX_BACKLINKS } : {})
  }
}

/** Bounded evidence paths over Markdown links; link direction comes from the source file, not traversal order. */
export function contextTrace(ref: string, depth = 2, limit = 8) {
  if (!Number.isInteger(depth) || depth < 1 || depth > 3 || !Number.isInteger(limit) || limit < 1 || limit > 12) throw new UsageError('Trace depth must be 1–3 and limit 1–12')
  const all = records({ syncIfStale: true })
  const start = resolveRecord(ref, all)
  if (!start || effectiveStatus(start) !== 'current' || NAV_OR_SNAPSHOTS.has(basename(start.path))) throw new UsageError('Trace requires a current record; use context_search, or context_read/history for older evidence')
  const graph = graphForRoot(all, start.root)
  const adj = adjForGraph(graph)
  const queue = [{ record: start, via: [] as string[], hops: 0 }]
  const seen = new Set([start])
  const connections: GraphEdge[] = []
  const seenEdges = new Set<GraphEdge>()
  let truncated = false
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i]
    if (item.hops >= depth) continue
    for (const edge of adj.get(item.record) ?? []) {
      const next = edge.from === item.record ? edge.to : edge.from
      if (!seen.has(next)) {
        if (queue.length >= limit || connections.length >= 24) { truncated = true; continue }
        seen.add(next)
        queue.push({ record: next, hops: item.hops + 1, via: [...item.via, item.record.id] })
      }
      if (!seenEdges.has(edge)) {
        if (connections.length >= 24) { truncated = true; continue }
        seenEdges.add(edge)
        connections.push(edge)
      }
    }
  }
  const bodies = new Map<ContextRecord, string>()
  const bodyFor = (r: ContextRecord) => {
    const cached = bodies.get(r)
    if (cached !== undefined) return cached
    const body = r.body
    bodies.set(r, body)
    return body
  }
  const snippets = graph.snippets ??= new Map()
  const snippetFor = (r: ContextRecord) => {
    const cached = snippets.get(r)
    if (cached !== undefined) return cached
    const snippet = copyExcerpt(bodyFor(r).trim().slice(0, 400))
    snippets.set(r, snippet)
    return snippet
  }
  return {
    root: start.id, depth, truncated,
    records: queue.map(({ record: r, via, hops }) => ({ id: r.id, type: r.type, path: r.path, status: effectiveStatus(r), updated: r.updated, sources: r.sources, hops, via, snippet: snippetFor(r) })),
    connections: connections.map(e => ({ from: e.from.id, to: e.to.id, evidence: edgeEvidence(e, bodyFor), sources: e.from.sources, updated: e.from.updated })),
    note: 'Connections are stored link evidence, not inferred causation or authority. Read relevant records in full before acting; check live sources for changing facts.'
  }
}

function fileUpdatedDate(path: string): string {
  const mtimeMs = statSync(path).mtimeMs
  return Number.isFinite(mtimeMs) ? `updated ${new Date(mtimeMs).toISOString().slice(0, 10)}` : 'updated unknown'
}

export function injectedSnapshot(): { file: string; path: string; chars: number; text: string }[] {
  // The one-pagers live in the first configured root (the one the reconciler writes). When it is missing, a later
  // read-only root must not stand in for it.
  const root = configuredRoots()[0]
  if (!root || !existsSync(root)) return []
  const out: { file: string; path: string; chars: number; text: string }[] = []
  let remaining = cfg().memory.durableMaxChars ?? 3600
  for (const { file, maxChars } of cfg().memory.inject) {
    if (maxChars === 0 || remaining <= 0) continue
    const path = join(root, file)
    if (!existsSync(path)) continue
    let text = parse(path, root).body.trim()
    const budget = Math.min(maxChars, remaining)
    if (text.length > budget) text = `${text.slice(0, Math.max(0, budget - 90))}\n… [excerpt; use context_read for ${file}]`.slice(0, budget)
    remaining -= text.length
    out.push({ file, path, chars: text.length, text: `### ${file} (${fileUpdatedDate(path)})\n${text}` })
  }
  return out
}

const TRANSCRIPT_TRIGGERS = "('ui','slack','imessage')"

export function hasUserTranscriptAfter(eventId: number): boolean {
  return !!getDb().prepare(`SELECT 1 FROM events e JOIN runs r ON r.id = e.run_id
    WHERE e.id > ? AND e.type = 'user' AND r.trigger IN ${TRANSCRIPT_TRIGGERS} LIMIT 1`).get(eventId)
}

const transcriptStmts = new WeakMap<Database.Database, { maxId: Database.Statement; byTs: Database.Statement; byId: Database.Statement }>()

function getTranscriptStmts(db: Database.Database) {
  let cached = transcriptStmts.get(db)
  if (!cached) {
    const pageSql = (idCol: string) => `SELECT e.id, e.ts, e.type, e.data, r.id AS run_id, r.conversation_key, r.trigger
      FROM events e JOIN runs r ON r.id = e.run_id
      WHERE ${idCol} >= ? AND ${idCol} <= ? AND e.ts >= ? AND e.type IN ('user','text') AND (? = 0 OR e.type = 'user')
        AND r.trigger IN ${TRANSCRIPT_TRIGGERS}
      ORDER BY ${idCol} LIMIT 100`
    cached = {
      maxId: db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events'),
      // Unary + disables rowid-range preference when filtering by a recent ts window so events_transcript_ts is used.
      byTs: db.prepare(pageSql('+e.id')),
      byId: db.prepare(pageSql('e.id'))
    }
    transcriptStmts.set(db, cached)
  }
  return cached
}

export interface TranscriptCursor { eventId: number; offset: number; throughEventId: number; since: number }
/** Stable event-id window; includes follow-ups on runs that began before the window. */
export function transcriptPage(hours = 26, maxChars = 5000, cursor?: TranscriptCursor, afterEventId?: number, userOnly = false) {
  const db = getDb()
  const stmts = getTranscriptStmts(db)
  const throughEventId = cursor?.throughEventId ?? (stmts.maxId.get() as { id: number }).id
  const since = cursor?.since ?? (afterEventId !== undefined ? 0 : Date.now() - hours * 3_600_000)
  const start = cursor?.eventId ?? ((afterEventId || 0) + 1)
  // Only the initial time-window page needs events_transcript_ts; cursor pages already start at a recent eventId.
  const rows = (since > 0 && !cursor ? stmts.byTs : stmts.byId).all(start, throughEventId, since, Number(userOnly)) as { id: number; ts: number; type: string; data: string; run_id: string; conversation_key: string | null; trigger: string }[]
  let content = ''
  const sources: string[] = []
  let nextCursor: TranscriptCursor | null = null
  for (const row of rows) {
    // One malformed event row must not make the whole transcript window unreadable for the reconciler.
    let text = ''
    try { text = String(JSON.parse(row.data)?.text ?? '') } catch { text = '[unreadable event]' }
    const offset = row.id === cursor?.eventId ? cursor.offset : 0
    const header = `\n[event:${row.id} | run:${row.run_id} | ${row.trigger} | ${row.conversation_key || row.run_id} | ${new Date(row.ts).toISOString()} | ${row.type === 'user' ? 'User' : 'Assistant'}${offset ? ` | continued at ${offset}` : ''}]\n`
    // Keep complete events together when possible. Split only an event too
    // large for an empty page, so checkpoints have safe whole-message boundaries.
    if (content && content.length + header.length + text.length - offset > maxChars) { nextCursor = { eventId: row.id, offset, throughEventId, since }; break }
    let end = offset + Math.max(1, maxChars - content.length - header.length)
    // MCP JSON cannot carry an isolated half of a Unicode surrogate pair.
    const previous = text.charCodeAt(end - 1), next = text.charCodeAt(end)
    if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end += end - offset === 1 ? 1 : -1
    }
    const excerpt = text.slice(offset, end)
    content += header + excerpt; sources.push(`event:${row.id}`)
    if (offset + excerpt.length < text.length) { nextCursor = { eventId: row.id, offset: offset + excerpt.length, throughEventId, since }; break }
  }
  if (!nextCursor && rows.length === 100) nextCursor = { eventId: rows.at(-1)!.id + 1, offset: 0, throughEventId, since }
  return { content, sources, nextCursor, throughEventId, since, note: 'User statements are evidence. Assistant text is not a user fact. Continue nextCursor until null before checkpointing.' }
}

/**
 * The last turns of the previous session. scale > 1 widens it, for a session rotated mid-task when the old session could not
 * write its own handover. With `handover` (written by that session at compaction: anchors, open loops, exact identifiers,
 * completed work), the summary leads and the raw turns follow.
 */
export function compactionRecap(conversationKey: string | null | undefined, excludeRunId?: string, scale = 1, handover?: string | null, recap: { enabled: boolean; maxTurns: number; maxChars: number } = cfg().memory.recap): string {
  if (!conversationKey) return ''
  if (kvGet<boolean>(`norecap:${conversationKey}`)) {
    // A one-shot flag left by builds before resetAt; turn it into a boundary so it can't suppress recaps forever.
    kvSet(`norecap:${conversationKey}`, null)
    kvSet(`resetAt:${conversationKey}`, Date.now())
    return ''
  }
  const resetAt = kvGet<number>(`resetAt:${conversationKey}`) ?? 0
  const base = recap
  const r = { ...base, maxTurns: base.maxTurns * scale, maxChars: base.maxChars * scale }
  if (!r.enabled || r.maxTurns === 0 || r.maxChars === 0) return ''
  // Headroom for the current run and any queued follow-ups, which are filtered out below and must not cost real turns.
  const recent = (key: string, since: number) => listRuns({ conversationKey: key, limit: r.maxTurns + 4 })
    .filter((x) => x.id !== excludeRunId && x.status !== 'queued' && x.createdAt >= since)
    .slice(0, r.maxTurns).reverse()
  let runs = recent(conversationKey, resetAt)
  // A thread opened by the idle reset has no turns yet; recap the thread it replaced.
  const from = kvGet<string>(`recapFrom:${conversationKey}`)
  if (!runs.length && from) runs = recent(from, 0)
  if (!runs.length) return ''
  const lines: string[] = []
  for (const run of runs) {
    lines.push(`User: ${run.prompt.replace(/\s+/g, ' ').slice(0, 600 * scale)}`)
    if (run.result) lines.push(`You: ${run.result.replace(/\s+/g, ' ').slice(0, 900 * scale)}`)
  }
  let text = lines.join('\n')
  if (text.length > r.maxChars) text = `…${text.slice(text.length - r.maxChars)}`
  const last = runs[runs.length - 1]
  const lastTurn = new Date(last.finishedAt ?? last.createdAt).toISOString()
  const header = '## Compaction recap\nThis is an index for continuity, not verified fact. Newer messages win if they disagree. Retrieve details with memory_search, session_search or runs_list.'
  if (handover?.trim()) return `${header}\nIts own handover (last active at ${lastTurn}):\n${handover.trim()}\n\nIts last turns:\n${text}`
  return `${header}\nIts last turns, for continuity (last active at ${lastTurn}):\n${text}`
}

export function markExplicitReset(conversationKey: string): void {
  kvSet(`resetAt:${conversationKey}`, Date.now())
  kvSet(`norecap:${conversationKey}`, null)
}
