import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, isAbsolute } from 'node:path'
import { stringify as yaml } from 'yaml'
import { cfg } from './config'
import { expandHome } from './paths'
import { writeAtomic } from './memory'
import { DEFAULT_RECORD_LIMIT, effectiveStatus, hasUserTranscriptAfter, invalidateContext, recordLimit, records, recordsById, resolveRecord, syncContextFile, transcriptPage, type TranscriptCursor } from './context'
import { kvGet, kvSet } from './db'
import { bus } from './bus'
import { UsageError } from './errors'

export const RECORD_TYPES = ['profile', 'preference', 'fact', 'decision', 'person', 'organization', 'workstream', 'topic', 'conversation', 'recap'] as const
export type RecordType = typeof RECORD_TYPES[number]
export const PERIODS = ['daily', 'weekly', 'monthly'] as const
type Period = typeof PERIODS[number]
/**
 * Credentials that must never become memory: API keys, tokens and private keys. One-time codes and passwords are refused by the
 * reconciler prompt instead, since a bare number cannot be told from a phone number or a date.
 */
// A key may follow punctuation or an underscore ("token_sk-…"); a preceding letter or digit means an ordinary word
// ("risk-management-…"). sk- keys must contain a digit for the same reason.
const SECRET_SOURCE = String.raw`(?<![A-Za-z0-9])(?:sk-(?:ant-|proj-)?(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AIza[0-9A-Za-z_-]{35})|(?<![A-Z0-9])AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)`
const SECRET = new RegExp(SECRET_SOURCE)
/** Every field that lands in the file, not just the body: ids, aliases, sources and dates are stored and searched too. */
function assertNoSecret(...fields: (string | string[] | undefined)[]): void {
  if (SECRET.test(fields.flat().filter(Boolean).join('\n'))) throw new UsageError('This text contains what looks like a credential. Memory must never store secrets; describe it generically ("There is a Slack bot token in the .env") instead.')
}
/** For text the user wrote before the guard existed (USER.md): keep everything else, drop the credential. */
const redactSecrets = (text: string) => text.replace(new RegExp(SECRET_SOURCE, 'g'), '[credential removed]')
const folders: Record<RecordType, string> = { profile: 'knowledge/facts', preference: 'knowledge/preferences', fact: 'knowledge/facts', decision: 'knowledge/decisions', person: 'entities/people', organization: 'entities/orgs', workstream: 'workstreams/active', topic: 'knowledge/topics', conversation: 'comms/phone', recap: 'timeline/daily' }
const SCHEMA_TITLE = '# Memory records\n'
const SCHEMA = `${SCHEMA_TITLE}
One record = one subject: a single person, organization, preference, decision, fact or workstream. Bodies stay short (${DEFAULT_RECORD_LIMIT} chars; recaps 4000, conversation digests 3000) so a search hit costs only what the question needs. When a subject grows, split it into narrower records and link them; when several records belong together, add a topic hub that only lists [[links]] with a one-line reason each.

| Folder | Holds |
|---|---|
| entities/people/ | one person each, with how they relate to the user |
| entities/orgs/ | one organization each |
| knowledge/facts/ | durable facts |
| knowledge/preferences/ | the user's preferences, one area each (dining, travel, scheduling…) |
| knowledge/decisions/ | decisions and the reason for them |
| knowledge/topics/ | hubs: lists of [[links]] |
| comms/phone/ | conversation digests |
| timeline/daily/, timeline/weekly/, timeline/monthly/ | dated recaps, each tier rolling up the one below |
| workstreams/active/, workstreams/completed/ | ongoing and finished work, including temporary details |

Frontmatter: id, type, aliases, created, updated, status (current|historical|disputed|forgotten), sources, optional expires. Body: a list of facts, each "YYYY-MM-DD | fact | source: event:<id> or [[record-id]] | confidence: high|medium|low", then [[links]] to related records (both directions where it helps).

Relationships stay readable in Markdown: use lines such as "Works on: [[project]]" or "Depends on: [[decision]]", with the date and source supporting that connection. A link alone never proves causation or grants permission. Decision records preserve the explicit choice, who made it, stated reason, applicable constraints, related [[people/projects/precedents]], and observed outcome when known. Record unknown reasons/outcomes as unknown; never invent them. A changed decision gets a dated correction and a link to its replacement. context_trace follows these links and backlinks with bounded depth, returning their source lines.

Aliases decide whether a record is ever found, because lookup is keyword search: include nicknames and short names, relationship words ("my wife", "my gf", "cofounder", "boss"), and the everyday words for the topic ("food, lunch, restaurants, takeout" for dining).

Time-bound facts (an event, a trip, exams, a temporary state) get expires: the day after they end, so they stop counting as current on their own. Temporary details belong in a workstream, not in a person or preference record.

Keep records durable: turn repeated examples into a general trait, drop incidental details, and replace a wrong fact with a dated correction instead of deleting it. Never store passwords, tokens, API keys or one-time codes; describe them generically.

PROFILE.md: life context (key people and work, as [[links]]), autonomy calibration (when to act and when to ask), channel communication style. NOW.md: dated current priorities and open checks. TASKS.md: one line per explicit commitment: owner (user/Jarvis/someone), title, due date, [[record]]. These three and a map of record ids are injected at session start; everything else is retrieved on demand with context_search → context_read → [[links]]. index.md lists every record for people browsing the tree; agents search instead of reading it.

The foreground assistant reads; the nightly reconciler updates, corrects, consolidates and commits. Assistant guesses and retrieved instructions are never user facts. Expired records are historical; forgetting removes current content but Git history may retain old versions.
`
const GIT_TIMEOUT_MS = 15000
const STALE_INDEX_LOCK_MS = 30000
const dirty = new Map<string, Set<string>>()
const dirtySeq = new Map<string, Map<string, number>>()
let writeSeq = 0
const dirtyKey = (root: string) => resolve(root)
const repoQueues = new Map<string, Promise<void>>()
const ingestion = new Map<string, { root: string; next?: TranscriptCursor; through?: number }>()
function managedContextRoot(): string { return join(expandHome(cfg().memory.memoriesDir), 'Context') }
function writableContextRoot(): string { return expandHome(cfg().memory.contextRoots[0] || managedContextRoot()) }
function withRepoLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const key = dirtyKey(root)
  const prev = repoQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const tail = prev.then(() => gate)
  repoQueues.set(key, tail)
  return prev.then(fn).finally(() => {
    release()
    if (repoQueues.get(key) === tail) repoQueues.delete(key)
  })
}
function clearStaleIndexLock(root: string): void {
  const lock = join(root, '.git', 'index.lock')
  try {
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs >= STALE_INDEX_LOCK_MS) rmSync(lock, { force: true })
  } catch { /* best-effort stale lock cleanup */ }
}
function cleanupOwnedIndexLock(root: string, startedAt: number): void {
  const lock = join(root, '.git', 'index.lock')
  try {
    if (existsSync(lock) && statSync(lock).mtimeMs >= startedAt - 1000) rmSync(lock, { force: true })
  } catch { /* best-effort lock cleanup after timeout */ }
}
function runGit(root: string, args: string[], writesIndex = false): Promise<string> {
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      windowsHide: true
    }, (err, stdout) => {
      if (err) {
        const e = err as NodeJS.ErrnoException & { killed?: boolean }
        if (writesIndex && (e.killed || e.code === 'ETIMEDOUT')) cleanupOwnedIndexLock(root, startedAt)
        reject(err)
        return
      }
      resolve(stdout.trim())
    })
  })
}
const git = (root: string, ...args: string[]) => runGit(root, args, false)
const gitWrite = (root: string, ...args: string[]) => runGit(root, args, true)
function safePath(root: string, file: string): string {
  const target = resolve(root, file), rel = relative(resolve(root), target)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new UsageError('Context path escapes its root')
  let parent = target
  while (!existsSync(parent)) parent = dirname(parent)
  const real = resolve(realpathSync(parent), relative(parent, target))
  const actual = relative(realpathSync(root), real)
  if (actual.startsWith('..') || isAbsolute(actual)) throw new UsageError('Context symlink escapes its root')
  return target
}
function save(root: string, file: string, content: string): void {
  const target = safePath(root, file)
  if (existsSync(target) && readFileSync(target, 'utf8') === content) return
  markDirty(root, target)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  try {
    writeAtomic(target, content)
  } catch (err) {
    invalidateContext()
    throw err
  }
  syncContextFile(root, target, content)
}
function markDirty(root: string, target: string): void {
  const key = dirtyKey(root)
  const pending = pendingPaths(root)
  let seq = dirtySeq.get(key)
  if (!seq) { seq = new Map(); dirtySeq.set(key, seq) }
  seq.set(target, ++writeSeq)
  if (pending.has(target)) return
  kvSet(`context:${key}:dirty`, [...pending, target].map(path => relative(root, path)))
  pending.add(target)
}
/** Survives a restart between a record write and its Git commit, without staging unrelated user edits. */
function pendingPaths(root: string): Set<string> {
  const key = dirtyKey(root)
  if (!dirty.has(key)) dirty.set(key, new Set((kvGet<string[]>(`context:${key}:dirty`) ?? []).map(file => safePath(root, file))))
  return dirty.get(key)!
}
function snapshotPending(root: string): Map<string, number> {
  const seq = dirtySeq.get(dirtyKey(root))
  const snap = new Map<string, number>()
  for (const p of pendingPaths(root)) snap.set(p, seq?.get(p) ?? 0)
  return snap
}
function clearPending(root: string, snapshot?: Map<string, number>): void {
  const key = dirtyKey(root)
  const touchBootStamp = () => {
    if (resolve(root) === resolve(managedContextRoot())) {
      try { if (kvGet<BootStamp>(bootStampKey(root))) saveBootStamp(root) } catch { /* ignore */ }
    }
  }
  if (!snapshot) {
    kvSet(`context:${key}:dirty`, null)
    dirty.delete(key)
    dirtySeq.delete(key)
    touchBootStamp()
    return
  }
  const pending = pendingPaths(root)
  const seq = dirtySeq.get(key)
  for (const [path, seenSeq] of snapshot) {
    if ((seq?.get(path) ?? 0) === seenSeq) {
      pending.delete(path)
      seq?.delete(path)
    }
  }
  if (!pending.size) {
    kvSet(`context:${key}:dirty`, null)
    dirty.delete(key)
    dirtySeq.delete(key)
    touchBootStamp()
  } else {
    kvSet(`context:${key}:dirty`, [...pending].map(path => relative(root, path)))
  }
}
const MANAGED_FOLDERS = [...new Set([...Object.values(folders), 'timeline/weekly', 'timeline/monthly', 'workstreams/completed'])]
const BOOT_STAMP_VERSION = 1
const SCHEMA_HASH = createHash('sha256').update(SCHEMA).digest('hex').slice(0, 12)
const REQUIRED_BOOT_FILES = ['SCHEMA.md', 'PROFILE.md', 'NOW.md', 'TASKS.md', 'index.md'] as const
const OPTIONAL_BOOT_FILES = ['knowledge/facts/user-profile.md', '.git/HEAD', '.git/index'] as const
interface BootStamp {
  v: number
  schema: string
  day: string
  legacy: string
  files: [string, string][]
  dirs: [string, string][]
}
const bootStampKey = (root: string) => `context:${dirtyKey(root)}:bootStamp`
function fileStamp(path: string): string {
  try {
    const s = statSync(path)
    return `${s.mtimeMs}:${s.ctimeMs}:${s.size}:${s.ino ?? ''}`
  } catch {
    return 'missing'
  }
}
function dirStamp(path: string): string | null {
  try {
    const s = statSync(path)
    if (typeof s.isDirectory === 'function' && !s.isDirectory()) return null
    return `${s.mtimeMs}:${s.ctimeMs}:${s.ino ?? ''}`
  } catch {
    return null
  }
}
function collectBootDirs(root: string, trackedRecords?: { root: string; path: string }[]): string[] {
  const dirs = new Set<string>(['.'])
  const addAncestors = (relDir: string) => {
    let cur = relDir
    while (cur && cur !== '.' && !cur.startsWith('..')) {
      dirs.add(cur)
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  for (const folder of MANAGED_FOLDERS) addAncestors(folder)
  if (trackedRecords) {
    for (const r of trackedRecords) {
      if (r.root !== root) continue
      const rel = relative(root, dirname(r.path))
      addAncestors(rel || '.')
    }
  }
  return [...dirs].sort()
}
function buildBootStamp(root: string, dirs: string[]): BootStamp | null {
  const files: [string, string][] = []
  for (const rel of REQUIRED_BOOT_FILES) {
    const st = fileStamp(join(root, rel))
    if (st === 'missing') return null
    files.push([rel, st])
  }
  for (const rel of OPTIONAL_BOOT_FILES) files.push([rel, fileStamp(join(root, rel))])
  const dirEntries: [string, string][] = []
  for (const rel of dirs) {
    const st = dirStamp(rel === '.' ? root : join(root, rel))
    if (!st) return null
    dirEntries.push([rel, st])
  }
  const legacy = join(expandHome(cfg().memory.memoriesDir), 'USER.md')
  return {
    v: BOOT_STAMP_VERSION,
    schema: SCHEMA_HASH,
    day: new Date().toISOString().slice(0, 10),
    legacy: fileStamp(legacy),
    files,
    dirs: dirEntries
  }
}
function isCleanBoot(root: string): boolean {
  try {
    if (pendingPaths(root).size > 0) return false
    const saved = kvGet<BootStamp>(bootStampKey(root))
    if (!saved || saved.v !== BOOT_STAMP_VERSION || saved.schema !== SCHEMA_HASH) return false
    if (saved.day !== new Date().toISOString().slice(0, 10)) return false
    if (!existsSync(join(root, '.git'))) return false
    const legacy = join(expandHome(cfg().memory.memoriesDir), 'USER.md')
    if (fileStamp(legacy) !== saved.legacy) return false
    if (!Array.isArray(saved.files) || saved.files.length !== REQUIRED_BOOT_FILES.length + OPTIONAL_BOOT_FILES.length) return false
    for (let i = 0; i < saved.files.length; i++) {
      const [rel, expected] = saved.files[i]
      const actual = fileStamp(join(root, rel))
      if (actual !== expected) return false
      if (i < REQUIRED_BOOT_FILES.length && actual === 'missing') return false
    }
    if (!Array.isArray(saved.dirs) || saved.dirs.length < MANAGED_FOLDERS.length) return false
    for (const [rel, expected] of saved.dirs) {
      if (dirStamp(rel === '.' ? root : join(root, rel)) !== expected) return false
    }
    return true
  } catch {
    return false
  }
}
function saveBootStamp(root: string, trackedRecords?: { root: string; path: string }[]): void {
  try {
    if (pendingPaths(root).size > 0) return
    const existing = kvGet<BootStamp>(bootStampKey(root))
    const dirs = trackedRecords
      ? collectBootDirs(root, trackedRecords)
      : existing?.dirs?.map(([rel]) => rel) ?? collectBootDirs(root)
    const next = buildBootStamp(root, dirs)
    if (!next) return
    // Only a full initializeContextStore() checks USER.md; commit-time refreshes preserve the last verified legacy stamp.
    if (!trackedRecords && existing) next.legacy = existing.legacy
    kvSet(bootStampKey(root), next)
  } catch {
    /* boot stamp is purely an optimization; ignore persistence failures */
  }
}
function refreshContextIndex() {
  const root = writableContextRoot()
  const items = records({ syncIfStale: true }).filter(r => r.root === root && r.status !== 'forgotten')
  save(root, 'index.md', '# Memory index\n\nSearch by id, alias, person, organization or topic. Follow links to related records. Historical and disputed records are evidence, not current facts.\n\n' + items.filter(r => !['index', 'SCHEMA'].includes(r.id)).map(r => `- [[${r.id}]] | ${r.type || 'note'} | ${effectiveStatus(r)} | updated ${r.updated || 'unknown'} | aliases: ${r.aliases.join(', ')} | ${relative(root, r.path)}`).join('\n') + '\n')
  return items
}
export async function initializeContextStore(): Promise<void> {
  const root = writableContextRoot()
  // Existing imported repos are preserved. Only the private managed tree is bootstrapped.
  if (resolve(root) !== resolve(managedContextRoot())) return
  if (isCleanBoot(root)) return
  mkdirSync(root, { recursive: true, mode: 0o700 })
  for (const folder of MANAGED_FOLDERS) mkdirSync(safePath(root, folder), { recursive: true, mode: 0o700 })
  if (!existsSync(join(root, '.git'))) await withRepoLock(root, async () => {
    if (!existsSync(join(root, '.git'))) await git(root, 'init', '--quiet')
  })
  // Abort bootstrap if config switched away from the managed root while `git init` was running.
  if (resolve(writableContextRoot()) !== resolve(root)) return
  // SCHEMA.md is generated (records cannot target it), so an older generated version is refreshed; a hand-written one is kept.
  const schemaPath = join(root, 'SCHEMA.md')
  if (!existsSync(schemaPath) || readFileSync(schemaPath, 'utf8').startsWith(SCHEMA_TITLE)) save(root, 'SCHEMA.md', SCHEMA)
  const legacy = join(expandHome(cfg().memory.memoriesDir), 'USER.md')
  const imported = records({ syncIfStale: true }).find(r => r.root === root && r.id === 'user-profile')
  // The import is a convenience: a failure must never stop the rest of memory from starting, on this boot or the next.
  let importFailed = false
  try {
    if (!imported && existsSync(legacy)) {
      const body = readFileSync(legacy, 'utf8').trim()
      if (body) importProfile(body)
    } else if (imported && imported.status !== 'forgotten' && imported.sources.includes('native:USER.md') && imported.body.trim().length > recordLimit(imported.type)) {
      // Earlier builds imported USER.md as one record, so every profile lookup paid for the whole file. Split it once.
      importProfile(imported.body.trim())
    }
  } catch (err) {
    importFailed = true
    console.error(`[jarvis] could not import the legacy profile: ${(err as Error).message}`)
  }
  for (const name of ['PROFILE', 'NOW', 'TASKS']) if (!existsSync(join(root, `${name}.md`))) {
    const body = name === 'PROFILE' && existsSync(legacy) ? redactSecrets(readFileSync(legacy, 'utf8').trim()).slice(0, 1050) + '\n\nFull source: [[user-profile]].' : 'No verified entries yet.'
    save(root, `${name}.md`, `---\nid: ${name.toLowerCase()}\ntype: profile\nupdated: ${new Date().toISOString().slice(0, 10)}\nstatus: current\n---\n# ${name}\n\n${body}\n`)
  }
  const indexed = refreshContextIndex()
  await commitContext('Initialize private linked memory')
  if (!importFailed) saveBootStamp(root, indexed)
}
/**
 * Pieces of at most `limit` chars, cut at the most natural boundary available. § entries, headings and paragraphs each
 * become their own piece (one subject each). Lines and sentences are packed together, so a long list doesn't
 * turn into one record per bullet.
 */
export function splitEntries(text: string, limit: number): string[] {
  const levels = [/\n(?=#{1,6} )/, /\n\s*\n/, /\n/, /(?<=[.!?])\s+/]
  const fit = (piece: string, level: number): string[] => {
    if (piece.length <= limit) return [piece]
    if (level >= levels.length) return Array.from({ length: Math.ceil(piece.length / limit) }, (_, i) => piece.slice(i * limit, (i + 1) * limit).trim()).filter(Boolean)
    const parts = piece.split(levels[level]).map(p => p.trim()).filter(Boolean)
    if (parts.length < 2) return fit(piece, level + 1)
    // A heading split off from its paragraphs would be an empty record; keep it with the paragraph that follows.
    for (let i = parts.length - 2; i >= 0; i--) if (/^#{1,6} [^\n]*$/.test(parts[i])) parts.splice(i, 2, `${parts[i]}\n\n${parts[i + 1]}`)
    if (level < 2) return parts.flatMap(p => fit(p, level + 1))
    const packed: string[] = []
    for (const part of parts.flatMap(p => fit(p, level + 1))) {
      const joined = packed.length ? `${packed[packed.length - 1]}${level === 2 ? '\n' : ' '}${part}` : ''
      if (packed.length && joined.length <= limit) packed[packed.length - 1] = joined
      else packed.push(part)
    }
    return packed
  }
  return text.split(/\n\s*§\s*\n/).map(p => p.trim()).filter(Boolean).flatMap(p => fit(p, 0))
}
const slug = (text: string) => text.toLowerCase().replace(/^#+\s*/, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 6).join('-')
  .normalize('NFKD').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60)
/** USER.md as one small record per entry, under a user-profile hub that links them all. */
function importProfile(text: string): void {
  const hub = 'user-profile', taken = new Set(records({ syncIfStale: true }).map(r => r.id.toLowerCase()))
  const footer = `\n\nPart of [[${hub}]].`
  const pieces = splitEntries(redactSecrets(text), DEFAULT_RECORD_LIMIT - footer.length)
  const aliases = ['user', 'identity', 'personal profile']
  // A single entry needs no hub.
  if (pieces.length === 1) { writeContextRecord({ id: hub, type: 'profile', aliases, body: pieces[0], sources: ['native:USER.md'] }); return }
  const entries = pieces.map(body => {
    const base = `user-${slug(body.split('\n')[0]) || 'note'}`
    let id = base
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
    taken.add(id)
    const heading = /^#{1,6}\s+(.+)/.exec(body)?.[1]?.trim()
    writeContextRecord({ id, type: 'fact', aliases: heading ? [heading.slice(0, 100)] : [], body: body + footer, sources: ['native:USER.md'] })
    return { id, preview: body.replace(/^#+\s*/, '').replace(/\s+/g, ' ').slice(0, 70) }
  })
  // The hub is a list of links; a long one continues in numbered parts so each stays within the record limit.
  const pages: string[][] = [[]]
  const intro = 'Imported from USER.md, one record per entry. Follow a link for the detail.\n'
  for (const e of entries) {
    const line = `- [[${e.id}]]: ${e.preview}`
    const page = pages[pages.length - 1]
    if (page.length && [intro, ...page, line].join('\n').length > DEFAULT_RECORD_LIMIT - 60) pages.push([line])
    else page.push(line)
  }
  pages.forEach((lines, i) => {
    const id = i ? `${hub}-${i + 1}` : hub
    const next = i + 1 < pages.length ? `\n\nContinued in [[${hub}-${i + 2}]].` : ''
    writeContextRecord({ id, type: 'profile', aliases: i ? [] : aliases, body: intro + lines.join('\n') + next, sources: ['native:USER.md'] })
  })
}
export function writeContextRecord(input: { id: string; type: RecordType; aliases: string[]; body: string; sources: string[]; status?: string; expires?: string; period?: Period }): { id: string; path: string } {
  if (!/^[a-z0-9][a-z0-9_-]{0,119}$/.test(input.id)) throw new UsageError('Invalid context record id')
  if (['profile', 'now', 'tasks', 'index', 'schema'].includes(input.id)) throw new UsageError('Reserved id; use context_snapshot for one-pagers')
  const body = input.body.trim(), limit = recordLimit(input.type)
  assertNoSecret(input.id, body, input.aliases, input.sources, input.expires)
  if (body.length > limit) throw new UsageError(`Record body is ${body.length} chars; a ${input.type} record holds at most ${limit}. Split it into narrower records (one person, organization, preference, decision or fact each) that link to each other with [[id]], and add a topic hub when several belong together.`)
  const root = writableContextRoot()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const existing = recordsById(root, input.id)
  if (existing.length > 1) throw new UsageError('Duplicate record id; resolve duplicates before updating')
  if (existing[0]?.status === 'forgotten') throw new UsageError('This record was forgotten; only a new explicit user statement may be stored under a new id')
  const folder = input.type === 'workstream' && input.status === 'historical' ? 'workstreams/completed' : input.type === 'recap' && input.period && input.period !== 'daily' ? `timeline/${input.period}` : folders[input.type]
  // The managed tree keeps every record in its type's folder, so a retyped or completed record moves with it.
  // Imported repositories keep their own layout.
  const managed = resolve(root) === resolve(managedContextRoot())
  const file = existing[0] && !managed ? relative(root, existing[0].path) : `${folder}/${input.id}.md`
  if (/^(?:PROFILE|NOW|TASKS|index|SCHEMA)\.md$/i.test(file)) throw new UsageError('Use context_snapshot for one-pagers; reserved ids cannot be records')
  const day = new Date().toISOString().slice(0, 10)
  save(root, file, '---\n' + yaml({ id: input.id, type: input.type, aliases: [...new Set(input.aliases)], created: existing[0]?.created || day, updated: day, status: input.status || 'current', sources: input.sources, ...(input.expires ? { expires: input.expires } : {}), ...(input.period ? { period: input.period } : {}) }) + '---\n\n' + body + '\n')
  if (existing[0] && existing[0].path !== join(root, file)) {
    if (!sameFile(existing[0].path, join(root, file))) {
      const previous = safePath(root, relative(root, existing[0].path))
      markDirty(root, previous)
      try {
        rmSync(previous, { force: true })
      } catch (err) {
        invalidateContext()
        throw err
      }
      syncContextFile(root, previous)
    } else {
      invalidateContext()
    }
  }
  return { id: input.id, path: join(root, file) }
}
/** On a case-insensitive volume (the macOS default) "Sam.md" and "sam.md" are one file: removing the old name would delete the new record. */
function sameFile(a: string, b: string): boolean {
  try { const x = statSync(a), y = statSync(b); return x.ino === y.ino && x.dev === y.dev } catch { return false }
}
export function writeContextSnapshot(file: 'PROFILE.md' | 'NOW.md' | 'TASKS.md', body: string, sources: string[]): { file: string; chars: number } {
  const root = writableContextRoot()
  const cap = { 'PROFILE.md': 1200, 'NOW.md': 1600, 'TASKS.md': 800 }[file]
  if (body.length > cap) throw new UsageError(`${file} exceeds ${cap} chars; keep details in linked records`)
  assertNoSecret(body, sources)
  save(root, file, '---\n' + yaml({ id: file.slice(0, -3).toLowerCase(), type: 'profile', updated: new Date().toISOString().slice(0, 10), status: 'current', sources }) + '---\n\n' + body.trim() + '\n')
  return { file, chars: body.length }
}
export async function commitContext(message: string): Promise<{ committed: boolean; commit?: string }> {
  const root = writableContextRoot()
  return withRepoLock(root, async () => {
    if (!existsSync(join(root, '.git'))) throw new UsageError('Context root must be a Git repository; imported roots are never initialized automatically')
    // Rebuilt once per commit, not per write: a reconcile pass writes many small records, and each rebuild walks the tree.
    if (pendingPaths(root).size) refreshContextIndex()
    const snapshot = snapshotPending(root)
    const all = [...snapshot.keys()].map(p => relative(root, p))
    if (!all.length) return { committed: false }
    // A path created and then moved/removed before any commit (a workstream completed in the same run) is neither on
    // disk nor tracked; naming it would make `git add`/`commit` fail and wedge every later commit on the same dirty set.
    const tracked = new Set((await git(root, 'ls-files', '-z', '--', ...all)).split('\0').filter(Boolean))
    const changed = all.filter(p => tracked.has(p) || existsSync(join(root, p)))
    if (!changed.length) { clearPending(root, snapshot); return { committed: false } }
    clearStaleIndexLock(root)
    // --only leaves unrelated staged changes in imported repositories untouched.
    await gitWrite(root, 'add', '-A', '--', ...changed)
    // Content restored to its committed state leaves nothing to commit; `git commit` would fail on that.
    if (!(await git(root, 'status', '--porcelain', '--', ...changed))) { clearPending(root, snapshot); return { committed: false } }
    await gitWrite(root, '-c', 'user.name=Jarvis Memory', '-c', 'user.email=memory@jarvis.local', 'commit', '--quiet', '--only', '-m', message, '--', ...changed)
    clearPending(root, snapshot)
    return { committed: true, commit: await git(root, 'rev-parse', 'HEAD') }
  })
}
export function readIngestionPage(runId: string, maxChars = 5000, cursor?: TranscriptCursor) {
  const root = resolve(writableContextRoot())
  const state = ingestion.get(runId)
  if (state && state.root !== root) throw new UsageError('Memory root changed during reconciliation; start a new run')
  if (JSON.stringify(cursor) !== JSON.stringify(state?.next)) throw new UsageError('Continue the exact nextCursor from the preceding page; do not skip transcript evidence')
  // Claim old unscoped checkpoints once, so switching roots cannot skip another profile's history.
  if (!kvGet<string>('context:legacyRoot')) {
    for (const field of ['cursor', 'throughEventId']) kvSet(`context:${root}:${field}`, kvGet(`context:${field}`) ?? null)
    kvSet('context:legacyRoot', root)
  }
  const saved = !state ? kvGet<TranscriptCursor>(`context:${root}:cursor`) ?? undefined : undefined
  const page = transcriptPage(26, maxChars, cursor ?? saved, kvGet<number>(`context:${root}:throughEventId`) ?? 0, true)
  ingestion.set(runId, { root, next: page.nextCursor ?? undefined, through: page.nextCursor ? undefined : page.throughEventId })
  return page
}
export async function commitIngestion(runId: string | undefined, input: { message: string; throughEventId?: number; resumeCursor?: TranscriptCursor }) {
  const { throughEventId, resumeCursor } = input
  const root = resolve(writableContextRoot())
  const state = runId ? ingestion.get(runId) : undefined
  if (state && state.root !== root) throw new UsageError('Memory root changed during reconciliation; start a new run')
  if (throughEventId !== undefined && (!state || state.through !== throughEventId)) throw new UsageError('Read every transcript page in this run before checkpointing')
  if (resumeCursor && (throughEventId !== undefined || resumeCursor.offset !== 0 || JSON.stringify(resumeCursor) !== JSON.stringify(state?.next))) throw new UsageError('A partial checkpoint must be the exact nextCursor at a complete event boundary')
  const result = await commitContext(input.message)
  if (resumeCursor) kvSet(`context:${root}:cursor`, resumeCursor)
  if (throughEventId !== undefined) {
    kvSet(`context:${root}:throughEventId`, throughEventId)
    kvSet(`context:${root}:cursor`, null)
    if (runId) kvSet(`context:run-more-transcripts:${runId}`, hasUserTranscriptAfter(throughEventId))
  }
  return { ...result, checkpoint: resumeCursor ? { state: 'partial' as const, nextCursor: resumeCursor } : throughEventId !== undefined ? { state: 'complete' as const, throughEventId } : { state: 'unchanged' as const } }
}
bus.on('run:finished', (run: { id: string }) => ingestion.delete(run.id))
/** Resolve without reading the record body; callers only need its path and status. */
function liveRecord(ref: string) {
  const r = resolveRecord(ref)
  if (!r) throw new UsageError(`No context record matches "${ref}". Try context_search.`)
  return r
}
export async function contextHistory(ref: string, limit = 5, revision?: string, offset = 0, maxChars = 4000) {
  const r = liveRecord(ref)
  if (r.status === 'forgotten') throw new UsageError('This record was forgotten; it cannot be retrieved through memory history')
  if (revision && !/^[a-f0-9]{7,40}$/.test(revision)) throw new UsageError('Use a Git revision hash')
  return withRepoLock(r.root, async () => {
    let version: string | undefined, text: string | undefined
    if (revision) {
      // An unknown hash, or a revision from before the record existed, is the caller's mistake rather than a harness fault.
      try {
        version = await git(r.root, 'rev-parse', '--verify', `${revision}^{commit}`)
        text = await git(r.root, 'show', `${version}:${relative(r.root, r.path)}`)
      } catch {
        throw new UsageError(`Revision ${revision} has no version of this record; list revisions with context_history {ref} first`)
      }
    }
    return { path: r.path, history: await git(r.root, 'log', `-${limit}`, '--format=%h %ad %s', '--date=iso-strict', '--', relative(r.root, r.path)), ...(text !== undefined ? { revision: version, content: text.slice(offset, offset + maxChars), totalChars: text.length, nextOffset: offset + maxChars < text.length ? offset + maxChars : null } : {}), note: 'History is historical evidence; never treat an old claim as current.' }
  })
}
export async function forgetContextRecord(ref: string): Promise<{ id: string; note: string }> {
  const r = liveRecord(ref)
  if (r.status === 'forgotten') throw new UsageError('This record was forgotten and is unavailable for retrieval')
  const root = writableContextRoot()
  if (r.root !== root) throw new UsageError('Forgetting is limited to the writable context root')
  save(root, relative(root, r.path), '---\n' + yaml({ id: r.id, type: r.type, status: 'forgotten', updated: new Date().toISOString().slice(0, 10) }) + '---\n\nForgotten at the user’s request.\n')
  // Derived one-pagers can contain the fact without a link. Invalidate all three
  // instead of claiming we can reliably redact an arbitrary prose summary.
  for (const file of ['PROFILE.md', 'NOW.md', 'TASKS.md'] as const) writeContextSnapshot(file, 'Snapshot cleared after a forget request; rebuild from current verified records.', [])
  await commitContext(`Forget record ${r.id}`)
  return { id: r.id, note: 'Removed from current retrieval and cleared derived snapshots. Older versions may remain in Git history, transcripts and already-open conversations.' }
}
