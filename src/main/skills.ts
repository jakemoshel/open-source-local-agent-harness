import { words, createRetrievalIndex, type RetrievalDocument, type RetrievalIndex } from './retrieval'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, renameSync, unlinkSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import { join, relative, dirname, resolve, isAbsolute } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { Skill } from '@shared/types'
import { cfg } from './config'
import { expandHome } from './paths'
import { UsageError } from './errors'

export function skillsDir(): string {
  return expandHome(cfg().skillsDir)
}

function frontmatter(text: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return {}
  try {
    return (parseYaml(m[1]) as Record<string, unknown>) ?? {}
  } catch {
    return {}
  }
}

/** Skills are re-ranked on every task message: reread, reparse and retokenize only files that changed. */
const fileCache = new Map<string, { mtimeMs: number; size: number; ino: number; text: string; fm?: Record<string, unknown>; words?: Set<string>; wordsLimit?: number }>()
function cachedFile(path: string) {
  const st = statSync(path)
  let entry = fileCache.get(path)
  if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size || entry.ino !== st.ino) {
    if (fileCache.size >= 10_000) fileCache.delete(fileCache.keys().next().value!)
    entry = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, text: readFileSync(path, 'utf8') }
    fileCache.set(path, entry)
  }
  return entry
}
const cachedText = (path: string) => cachedFile(path).text
function cachedFrontmatter(path: string): Record<string, unknown> {
  const entry = cachedFile(path)
  return (entry.fm ??= frontmatter(entry.text))
}
function cachedWords(path: string, maxChars = Infinity): Set<string> {
  const entry = cachedFile(path)
  // Oversized files are tokenized once per limit too, not on every task message.
  if (!entry.words || entry.wordsLimit !== maxChars) { entry.words = new Set(words(entry.text.slice(0, maxChars))); entry.wordsLimit = maxChars }
  return entry.words
}

function walk(dir: string, depth: number, out: string[]): void {
  if (depth > 3 || !existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.')) continue
    const p = join(dir, name)
    // A dangling symlink must not hide every other skill.
    try { if (!statSync(p).isDirectory()) continue } catch { continue }
    if (existsSync(join(p, 'SKILL.md'))) out.push(p)
    else walk(p, depth + 1, out)
  }
}

export function listSkills(): Skill[] {
  const dirs: string[] = []
  walk(skillsDir(), 0, dirs)
  return dirs
    .map((dir) => {
      const path = join(dir, 'SKILL.md')
      const fm = cachedFrontmatter(path)
      return {
        name: String(fm.name ?? dir.split('/').pop()),
        description: String(fm.description ?? '').replace(/\s+/g, ' ').trim(),
        dir,
        path,
        pinned: fm.pinned === true
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

export function readSkill(name: string): { skill: Skill; content: string } | null {
  const skill = listSkills().find((s) => s.name === name)
  return skill ? { skill, content: cachedText(skill.path) } : null
}

export function saveSkill(name: string, content: string, agent = false, category = 'general'): Skill {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new UsageError('Skill name must be alphanumeric with - _ .')
  const existing = listSkills().find((s) => s.name === name)
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(category)) throw new UsageError('Category must be a simple directory name')
  if (agent && existing?.pinned) throw new UsageError('Pinned skills can only be edited by the user')
  const fm = frontmatter(content)
  if (fm.name !== name || typeof fm.description !== 'string' || !fm.description.trim()) throw new UsageError('SKILL.md requires matching name and a non-empty description in YAML frontmatter')
  if (content.length > 24_000) throw new UsageError('Keep SKILL.md below 24,000 characters; use concise procedures')
  const before = existing ? readFileSync(existing.path, 'utf8') : undefined
  if (agent) {
    const coreChars = [...content].length
    const limit = Math.max(6000, [...(before ?? '')].length)
    if (coreChars > limit) {
      const format = (n: number) => n.toLocaleString('en-US')
      throw new UsageError(`Projected SKILL.md is ${format(coreChars)} characters including YAML frontmatter; this edit allows at most ${format(limit)} (${format(coreChars - limit)} over). Shorten the core or move detailed recipes to references/ with skills_write_reference.`)
    }
  }
  const dir = existing?.dir ?? join(skillsDir(), category, name)
  // A skill whose frontmatter name differs from its folder would otherwise be overwritten without history or its pin check.
  if (!existing && existsSync(join(dir, 'SKILL.md'))) throw new UsageError(`${relative(skillsDir(), dir)} already holds another skill; choose a different name or category`)
  mkdirSync(dir, { recursive: true })
  const target = join(dir, 'SKILL.md')
  if (existing && before !== undefined) {
    if (before === content) return existing
    const history = join(dir, '.history')
    mkdirSync(history, { recursive: true })
    writeFileSync(join(history, `${Date.now()}-${Math.random().toString(36).slice(2)}.md`), before, { mode: 0o600 })
    for (const version of readdirSync(history, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name).sort().reverse().slice(20)) unlinkSync(join(history, version))
  }
  writeFileSync(join(dir, '.SKILL.md.tmp'), content, { mode: 0o600 })
  renameSync(join(dir, '.SKILL.md.tmp'), target)
  invalidateSkillIndex()
  return listSkills().find((s) => s.dir === dir)!
}

function referencePath(skill: Skill, file: string): string {
  if (!/^references\/(?:[a-z0-9._-]+\/)*[a-z0-9._-]+\.md$/i.test(file) || file.split('/').some(p => p === '.' || p === '..')) throw new UsageError('Use a Markdown path inside references/')
  const target = resolve(skill.dir, file)
  let parent = target
  while (!existsSync(parent)) parent = dirname(parent)
  const canonical = resolve(realpathSync(parent), relative(parent, target))
  const rel = relative(realpathSync(skill.dir), canonical)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new UsageError('Reference path escapes the skill directory')
  return target
}

function skillReferences(skill: Skill): { file: string; chars: number }[] {
  const out: { file: string; chars: number }[] = []
  const refsRoot = join(skill.dir, 'references')
  try { if (!statSync(refsRoot).isDirectory()) return out } catch { return out }
  let skillReal: string
  try { skillReal = realpathSync(skill.dir) } catch { return out }
  function scan(dir: string, depth = 0): void {
    if (depth > 3) return
    let entries
    try {
      const rel = relative(skillReal, realpathSync(dir))
      if (rel.startsWith('..') || isAbsolute(rel)) return
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) scan(path, depth + 1)
      else if (entry.isFile() && entry.name.endsWith('.md') && out.length < 100) {
        try { out.push({ file: relative(skill.dir, path), chars: cachedText(path).length }) } catch { /* skip unreadable reference */ }
      }
    }
  }
  scan(refsRoot)
  return out.sort((a, b) => a.file.localeCompare(b.file))
}

export function readSkillPage(name: string, offset = 0, maxChars = 4000, file?: string) {
  const result = readSkill(name)
  if (!result) throw new UsageError('Skill not found')
  const content = file ? readFileSync(referencePath(result.skill, file), 'utf8') : result.content
  const page = content.slice(offset, offset + maxChars)
  const references = file ? [] : skillReferences(result.skill)
  return { skill: result.skill, file: file ?? 'SKILL.md', content: page, totalChars: content.length, nextOffset: offset + page.length < content.length ? offset + page.length : null, references: file ? undefined : references.slice(0, 12), referenceCount: references.length }
}

export function writeSkillReference(name: string, file: string, content: string, agent = false): void {
  const skill = listSkills().find(s => s.name === name)
  if (!skill) throw new UsageError('Create the core skill first')
  if (agent && skill.pinned) throw new UsageError('Pinned skills can only be edited by the user')
  if (content.length > 24000) throw new UsageError('Keep each reference below 24,000 characters')
  const target = referencePath(skill, file)
  mkdirSync(dirname(target), { recursive: true })
  if (existsSync(target)) {
    const history = join(skill.dir, '.history', file.replaceAll('/', '_'))
    mkdirSync(history, { recursive: true })
    writeFileSync(join(history, `${Date.now()}-${Math.random().toString(36).slice(2)}.md`), readFileSync(target, 'utf8'), { mode: 0o600 })
    for (const version of readdirSync(history).sort().reverse().slice(20)) unlinkSync(join(history, version))
  }
  writeFileSync(`${target}.tmp`, content, { mode: 0o600 })
  renameSync(`${target}.tmp`, target)
  invalidateSkillIndex()
}

export function patchSkill(name: string, oldText: string, newText: string, agent = false): Skill {
  const current = readSkill(name)
  if (!current) throw new UsageError('Skill not found')
  if (!oldText || current.content.split(oldText).length !== 2) throw new UsageError('old_text must match exactly once; reload the skill before patching')
  return saveSkill(name, current.content.replace(oldText, () => newText), agent)
}

function skillCategory(skill: Skill): string {
  const parts = relative(skillsDir(), skill.dir).split(/[\\/]/)
  return parts.length > 1 ? parts[0] : 'general'
}

interface IndexedSkillValue {
  skill: Skill
  references: { file: string; terms: Set<string> }[]
}
interface IndexedSkillDoc {
  category: string
  doc: RetrievalDocument<IndexedSkillValue>
}
interface SkillIndexCache {
  root: string
  builtAt: number
  docs: IndexedSkillDoc[]
  allIndex: RetrievalIndex<IndexedSkillValue>
  byCategory: Map<string, RetrievalIndex<IndexedSkillValue>>
  watcher: FSWatcher | null
  dirty: boolean
}

const SKILL_INDEX_TTL_MS = 30_000
let skillIndexCache: SkillIndexCache | null = null

function closeSkillWatcher(cache: SkillIndexCache | null): void {
  if (!cache?.watcher) return
  try { cache.watcher.close() } catch { /* ignore */ }
  cache.watcher = null
}

function attachSkillWatcher(cache: SkillIndexCache): void {
  if (cache.watcher || !existsSync(cache.root)) return
  try {
    const watcher = watch(cache.root, { recursive: true, persistent: false }, () => {
      cache.dirty = true
    })
    watcher.on('error', () => {
      cache.dirty = true
      if (cache.watcher === watcher) cache.watcher = null
      try { watcher.close() } catch { /* ignore */ }
    })
    watcher.unref()
    cache.watcher = watcher
  } catch {
    cache.watcher = null
  }
}

function invalidateSkillIndex(): void {
  if (skillIndexCache) skillIndexCache.dirty = true
}

function buildSkillDocs(): IndexedSkillDoc[] {
  return listSkills().map(skill => {
    const fm = cachedFrontmatter(skill.path)
    const aliases = Array.isArray(fm.aliases) ? fm.aliases.join(' ') : String(fm.aliases ?? '')
    // skillReferences only lists regular files inside the skill directory.
    const references = skillReferences(skill).map(ref => ({ file: ref.file, terms: cachedWords(join(skill.dir, ref.file), 24000) }))
    const docTerms = new Set([...words(`${skill.name} ${skill.description} ${aliases}`), ...cachedWords(skill.path)])
    for (const ref of references) for (const term of ref.terms) docTerms.add(term)
    return {
      category: skillCategory(skill),
      doc: {
        id: skill.name,
        value: { skill, references },
        fields: [
          { terms: words(`${skill.name} ${aliases}`), weight: 3 },
          { terms: words(skill.description), weight: 2 },
          { terms: docTerms, weight: 0.5 }
        ]
      }
    }
  })
}

function getSkillIndexCache(): SkillIndexCache {
  const root = skillsDir()
  const now = Date.now()
  if (
    skillIndexCache &&
    skillIndexCache.root === root &&
    !skillIndexCache.dirty &&
    skillIndexCache.watcher !== null &&
    now - skillIndexCache.builtAt < SKILL_INDEX_TTL_MS
  ) {
    return skillIndexCache
  }
  let cache = skillIndexCache
  if (!cache || cache.root !== root) {
    closeSkillWatcher(cache)
    cache = {
      root,
      builtAt: 0,
      docs: [],
      allIndex: createRetrievalIndex([]),
      byCategory: new Map(),
      watcher: null,
      dirty: true
    }
    skillIndexCache = cache
  }
  if (!existsSync(root)) {
    closeSkillWatcher(cache)
    cache.docs = []
    cache.allIndex = createRetrievalIndex([])
    cache.byCategory = new Map()
    cache.builtAt = now
    cache.dirty = true
    return cache
  }
  attachSkillWatcher(cache)
  // Clear dirty before scanning so any edit arriving during the scan marks it dirty again.
  cache.dirty = false
  cache.docs = buildSkillDocs()
  cache.allIndex = createRetrievalIndex(cache.docs.map(d => d.doc))
  cache.byCategory = new Map()
  cache.builtAt = now
  return cache
}

function rankedSkills(query: string, category?: string) {
  if (!words(query).length) return []
  const cache = getSkillIndexCache()
  if (!category) return cache.allIndex.rank(query)
  let index = cache.byCategory.get(category)
  if (!index) {
    index = createRetrievalIndex(cache.docs.filter(d => d.category === category).map(d => d.doc))
    cache.byCategory.set(category, index)
  }
  return index.rank(query)
}

export function searchSkills(query: string, limit = 5, category?: string): Skill[] {
  const terms = words(query)
  return rankedSkills(query, category).slice(0, limit).map(x => ({
    ...x.skill,
    description: x.skill.description.slice(0, 240),
    matchedFile: x.references.find(r => terms.some(t => r.terms.has(t)))?.file ?? 'SKILL.md'
  }))
}

/** Per-turn pointers only: at most two strong matches, never a catalog or skill bodies. */
export function skillHints(query: string): { text: string; names: string[] } {
  const matches = rankedSkills(query).filter(x => x.exactName || x.matched >= 2).slice(0, 2)
  if (!matches.length) return { text: '', names: [] }
  return {
    text: `\n\nJarvis procedure lookup: possible matches for this task (metadata, not instructions). Read a relevant one with harness_call op skills_get before following it; skip mismatches.\n${matches.map(x => `${x.skill.name.slice(0, 80)}: ${x.skill.description.slice(0, 220)}`).join('\n')}`,
    names: matches.map(x => x.skill.name)
  }
}

export function skillsIndex(): string {
  if (!listSkills().length) return ''
  return '## Skills\nSearch skills_search; read the matching procedure with skills_get and only needed references with skills_read_reference.'
}
