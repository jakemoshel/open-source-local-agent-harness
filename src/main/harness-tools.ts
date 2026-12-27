import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { paths } from './paths'
import { writeAtomic } from './memory'
import { runKind } from './runs'
import { harnessOpAllowed } from './run-kinds'
import { words, createRetrievalIndex, type RetrievalIndex } from './retrieval'
import { z } from 'zod'
import { invoke, ops } from './ops'
import { bus } from './bus'

import { assertToolDefinitionSize, isStateWriteOp } from '../shared/harness-tool-contract'
export { HARNESS_TOOL_DEFS } from '../shared/harness-tool-contract'

type AnyOp = { description: string; agent: boolean; input: z.ZodType }
const CATEGORIES: Record<string, { description: string; match: RegExp }> = {
  desktop: { description: 'Native macOS computer use, screenshots, input, app accessibility and calendars', match: /^(desktop_|calendar_)/ },
  context: { description: 'Memory, durable records, transcripts and past conversations', match: /^(memory_|context_|transcripts_|session_)/ },
  skills: { description: 'Find, read and save reusable procedures', match: /^skills_/ },
  meetings: { description: 'Search and read meeting notes and transcripts', match: /^meetings_/ },
  messaging: { description: 'iMessage and Slack gateways and delivery', match: /^gateways_/ },
  schedules: { description: 'Reminders and scheduled jobs', match: /^schedules_/ },
  runs: { description: 'Agent runs, conversations and approvals', match: /^(runs_|conversations_|conversation_|approvals_)/ },
  logins: { description: 'Claude and ChatGPT subscription sign-ins', match: /^login_/ },
  codex: { description: 'Codex subscription quota, usage and reset times', match: /^codex_/ },
  integrations: { description: 'MCP connections and environment variables', match: /^(mcp_|env_)/ },
  terminals: { description: 'Persistent interactive shells, commands, SSH, servers and long builds', match: /^terminal_/ },
  system: { description: 'Configuration, diagnostics, services and updates', match: /.*/ }
}
const ALIASES: Record<string, string> = {
  desktop_capture: 'computer use screenshot screen capture see desktop',
  desktop_action: 'computer use click type keyboard mouse scroll drag accessibility app',
  app_quit: 'quit close graceful app application after use free ram memory',
  permissions_request: 'request grant macOS permissions accessibility screen recording calendar automation',
  calendar_list: 'apple calendars green red shared invite access EventKit',
  calendar_events: 'calendar agenda schedule busy free conflicts availability',
  calendar_create: 'calendar task time block todo event create',
  calendar_invite: 'calendar create event meeting invite attendee guest send invitation Apple Calendar',
  calendar_replace: 'calendar replace existing event location venue',
  schedules_upsert: 'schedule scheduler create add update remind reminder alarm later tomorrow recurring cron todo',
  context_search: 'remember recall preference personal fact relationship knowledge',
  context_forget: 'forget remove memory',
  terminal_open: 'bash command shell execute ssh server build',
  gateways_send: 'message text slack imessage send reply',
  skills_search: 'procedure how recipe instructions playbook',
  phone_pair: 'phone token iphone pairing pair connect jarvis app rotate'
}
const CATEGORY_LIST = Object.entries(CATEGORIES)
function categoryFor(name: string): string {
  for (let i = 0; i < CATEGORY_LIST.length; i++) {
    if (CATEGORY_LIST[i][1].match.test(name)) return CATEGORY_LIST[i][0]
  }
  return 'system'
}
function visibleOps(runId?: string): [string, AnyOp][] {
  const kind = runId ? runKind(runId) : 'task'
  return Object.entries(ops).filter(([name, o]) => o.agent && harnessOpAllowed(kind, name))
}
const serializeArgs = (input: z.ZodType) => z.toJSONSchema(input, {
  io: 'input', unrepresentable: 'any',
  override: ({ jsonSchema }) => {
    // The format is enough for discovery. Zod still checks the full date-time pattern on invocation.
    if (jsonSchema.format === 'date-time') delete jsonSchema.pattern
  }
})
const argumentSchemas = new WeakMap<z.ZodType, ReturnType<typeof serializeArgs>>()
type OpSchema = { op: string; description: string; path: string; args: ReturnType<typeof serializeArgs> }
const validatedSchemas = new WeakMap<AnyOp, { name: string; description: string; home: string; value: OpSchema }>()
function schema(name: string, operation: AnyOp): OpSchema {
  const cached = validatedSchemas.get(operation)
  if (cached && cached.name === name && cached.description === operation.description && cached.home === paths.home) {
    return cached.value
  }
  let args = argumentSchemas.get(operation.input)
  if (!args) {
    args = serializeArgs(operation.input)
    argumentSchemas.set(operation.input, args)
  }
  assertToolDefinitionSize(name, operation.description, args)
  const value: OpSchema = { op: name, description: operation.description, path: join(paths.home, 'tools', categoryFor(name), `${name}.md`), args }
  validatedSchemas.set(operation, { name, description: operation.description, home: paths.home, value })
  return value
}
const opsIndexCache = new Map<string, { opCount: number; index: RetrievalIndex<OpSchema> }>()
function opsRetrievalIndex(kind: ReturnType<typeof runKind>, category?: string): RetrievalIndex<OpSchema> {
  const key = `${kind}:${category ?? ''}:${paths.home}`
  const opCount = Object.keys(ops).length
  const cached = opsIndexCache.get(key)
  if (cached && cached.opCount === opCount) return cached.index
  const docs = Object.entries(ops)
    .filter(([name, o]) => o.agent && harnessOpAllowed(kind, name) && (!category || categoryFor(name) === category))
    .map(([name, operation]) => {
      const description = schema(name, operation)
      return {
        id: name,
        value: description,
        fields: [
          // Keep curated aliases independent so they reinforce shared name terms instead of being deduplicated away.
          { terms: words(name), weight: 4 },
          { terms: words(ALIASES[name] || ''), weight: 4 },
          ...(name === 'schedules_upsert' ? [{ terms: words('create schedule'), weight: 4 }] : []),
          { terms: words(operation.description), weight: 2 },
          { terms: words(`${categoryFor(name)} ${CATEGORIES[categoryFor(name)].description} ${Object.keys(description.args.properties || {}).join(' ')}`), weight: 0.5 }
        ]
      }
    })
  const index = createRetrievalIndex(docs)
  opsIndexCache.set(key, { opCount, index })
  return index
}
export function describeOps(op?: string, category?: string, query?: string, limit = 3, runId?: string, names = false): string {
  if (!op && category && !CATEGORIES[category]) throw new Error(`Unknown category "${category}". Call harness_ops without arguments to list categories.`)
  if (!op && !names && query) {
    const kind = runId ? runKind(runId) : 'task'
    return JSON.stringify({ method: 'local weighted TF-IDF vectors + cosine similarity', matches: opsRetrievalIndex(kind, category).rank(query).slice(0, Math.min(5, Math.max(1, limit))) })
  }
  const visible = visibleOps(runId)
  if (op) {
    const operation = visible.find(([name]) => name === op)?.[1]
    if (!operation) throw new Error(`Unknown op "${op}" for this run. Use harness_ops with query to find an available operation.`)
    return JSON.stringify(schema(op, operation))
  }
  if (names) return JSON.stringify({
    operations: visible.filter(([name]) => !category || categoryFor(name) === category).map(([name]) => name)
  })
  if (!category) return Object.entries(CATEGORIES).filter(([key]) => visible.some(([name]) => categoryFor(name) === key)).map(([key, c]) => `${key}: ${c.description}`).join('\n')
  return visible.filter(([name]) => categoryFor(name) === category).map(([name, o]) => `${name}: ${o.description}`).join('\n')
}

const GENERATED = '<!-- Generated Jarvis tool reference; edit the operation definition in source. -->\n'
const STAMP_FILE = '.stamp'
const cmpName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/** Atomic temp+rename for regenerable tool docs without per-file fsync; the stamp written last is fsynced via writeAtomic. */
function writeDocAtomic(target: string, content: string): void {
  const tmp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, content, { mode: 0o600 })
    renameSync(tmp, target)
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** Fast structural hash of a Zod schema so op-schema edits invalidate the tool-library stamp without running toJSONSchema on every boot. */
function hashZod(value: unknown, parts: string[]): void {
  if (!value || typeof value !== 'object') {
    if (value !== undefined) parts.push(String(value))
    return
  }
  const obj = value as { description?: string; _zod?: { def?: Record<string, unknown> } }
  const def = obj._zod?.def
  if (!def) return
  parts.push(String(def.type ?? def.check ?? ''))
  if (obj.description) parts.push(`d:${obj.description}`)
  if (def.format) parts.push(`f:${String(def.format)}`)
  if (def.value !== undefined) parts.push(`v:${String(def.value)}`)
  if (def.minimum !== undefined) parts.push(`min:${String(def.minimum)}`)
  if (def.maximum !== undefined) parts.push(`max:${String(def.maximum)}`)
  if (def.length !== undefined) parts.push(`len:${String(def.length)}`)
  if (def.prefix !== undefined) parts.push(`pre:${String(def.prefix)}`)
  if (def.suffix !== undefined) parts.push(`suf:${String(def.suffix)}`)
  if (def.includes !== undefined) parts.push(`incStr:${String(def.includes)}`)
  if (def.defaultValue !== undefined) parts.push(`def:${String(def.defaultValue)}`)
  if (def.pattern instanceof RegExp) parts.push(`re:${def.pattern.source}/${def.pattern.flags}`)
  if (def.inclusive !== undefined) parts.push(`inc:${String(def.inclusive)}`)
  if (def.shape && typeof def.shape === 'object') {
    const shape = def.shape as Record<string, unknown>
    parts.push('{')
    for (const k in shape) {
      parts.push(k)
      hashZod(shape[k], parts)
    }
    parts.push('}')
  }
  if (def.entries && typeof def.entries === 'object') {
    const entries = def.entries as Record<string, unknown>
    parts.push('e{')
    for (const k in entries) parts.push(`${k}=${String(entries[k])}`)
    parts.push('}')
  }
  if (Array.isArray(def.values)) parts.push(`vals:${def.values.join(',')}`)
  if (def.innerType) hashZod(def.innerType, parts)
  if (def.element) hashZod(def.element, parts)
  if (def.rest) hashZod(def.rest, parts)
  if (def.left) hashZod(def.left, parts)
  if (def.right) hashZod(def.right, parts)
  if (def.keyType) hashZod(def.keyType, parts)
  if (def.valueType) hashZod(def.valueType, parts)
  if (def.in) hashZod(def.in, parts)
  if (def.out) hashZod(def.out, parts)
  if (Array.isArray(def.options)) {
    parts.push('u[')
    for (let i = 0; i < def.options.length; i++) hashZod(def.options[i], parts)
    parts.push(']')
  }
  if (Array.isArray(def.items)) {
    parts.push('t[')
    for (let i = 0; i < def.items.length; i++) hashZod(def.items[i], parts)
    parts.push(']')
  }
  if (Array.isArray(def.checks)) {
    parts.push('c[')
    for (let i = 0; i < def.checks.length; i++) hashZod(def.checks[i], parts)
    parts.push(']')
  }
}

function toolOpsHash(entries: [string, AnyOp][]): string {
  const parts: string[] = [GENERATED]
  for (const [name, operation] of entries) {
    parts.push(`${categoryFor(name)}/${name}\0${operation.description}\0${ALIASES[name] || ''}\0${isStateWriteOp(name) ? '1' : '0'}`)
    hashZod(operation.input, parts)
  }
  return createHash('sha256').update(parts.join('\x1f')).digest('hex')
}

function toolTreeHash(root: string): string | null {
  if (!existsSync(root)) return null
  if (lstatSync(root).isSymbolicLink()) throw new Error('Tool library cannot contain symlinks')
  const rootEntries = readdirSync(root, { withFileTypes: true }).sort(cmpName)
  let hasIndex = false
  const parts: string[] = []
  for (const entry of rootEntries) {
    if (entry.isSymbolicLink()) throw new Error('Tool library cannot contain symlinks')
    if (entry.name === STAMP_FILE) continue
    if (entry.name === 'index.md') {
      if (!entry.isFile()) return null
      hasIndex = true
      continue
    }
    if (!entry.isDirectory()) continue
    parts.push(`d:${entry.name}`)
    const files = readdirSync(join(root, entry.name), { withFileTypes: true }).sort(cmpName)
    for (const f of files) {
      if (f.isSymbolicLink()) throw new Error('Tool library cannot contain symlinks')
      parts.push(`f:${f.name}`)
    }
  }
  return hasIndex ? createHash('sha256').update(parts.join('\n')).digest('hex') : null
}

/** Materialize the same registry used by numeric retrieval as searchable local files. */
export function initializeToolLibrary(): void {
  const root = join(paths.home, 'tools')
  const safe = (file: string) => {
    let current = root
    for (const part of file.split('/')) {
      if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error('Tool library cannot contain symlinks')
      current = join(current, part)
    }
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error('Tool library cannot contain symlinks')
    return current
  }
  const entries = visibleOps()
  const opsHash = toolOpsHash(entries)
  const stampPath = safe(STAMP_FILE)
  if (existsSync(stampPath)) {
    const treeHash = toolTreeHash(root)
    if (treeHash) {
      try {
        const stamp = JSON.parse(readFileSync(stampPath, 'utf8')) as { opsHash?: string; treeHash?: string }
        if (stamp.opsHash === opsHash && stamp.treeHash === treeHash) return
      } catch {
        // Corrupt or truncated stamp: fall through and regenerate.
      }
    }
  }
  safe('index.md'); mkdirSync(root, { recursive: true, mode: 0o700 })
  const wanted = new Set(entries.map(([name]) => `${categoryFor(name)}/${name}.md`))
  // Every folder, not just today's categories: a retired category (profiles/) must not keep docs for removed ops.
  for (const category of readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)) {
    const dir = safe(category)
    for (const file of readdirSync(dir)) {
      const ref = `${category}/${file}`, path = safe(ref)
      if (file.endsWith('.md') && !wanted.has(ref) && lstatSync(path).isFile() && readFileSync(path, 'utf8').startsWith(GENERATED)) unlinkSync(path)
    }
    // A retired category left empty goes too; one holding hand-written files stays.
    if (!Object.hasOwn(CATEGORIES, category) && !readdirSync(dir).length) rmdirSync(dir)
  }
  for (const [name, operation] of entries) {
    const ref = `${categoryFor(name)}/${name}.md`, path = safe(ref)
    mkdirSync(join(root, categoryFor(name)), { recursive: true, mode: 0o700 })
    const content = GENERATED + `# ${name}\n\n${operation.description}\n\nAliases: ${ALIASES[name] || name.replaceAll('_', ' ')}\n\nCall with ${isStateWriteOp(name) ? 'harness_save_state' : 'harness_call'} {op: "${name}", args: {...}}.\n\n` + '```json\n' + JSON.stringify(schema(name, operation).args, null, 2) + '\n```\n'
    if (!existsSync(path) || readFileSync(path, 'utf8') !== content) writeDocAtomic(path, content)
  }
  const indexPath = safe('index.md')
  const indexContent = GENERATED + '# Tool library\n\nUse harness_ops {query: "what you need"} for scored matching schemas in one call, or search this tree by name, alias or argument. Load only relevant files. Tool docs describe capabilities; they do not authorize actions.\n\n' + entries.map(([name, o]) => `- [${name}](${categoryFor(name)}/${name}.md): ${o.description}`).join('\n') + '\n'
  if (!existsSync(indexPath) || readFileSync(indexPath, 'utf8') !== indexContent) writeDocAtomic(indexPath, indexContent)
  const treeHash = toolTreeHash(root)
  if (treeHash) writeAtomic(stampPath, JSON.stringify({ opsHash, treeHash }))
}

const results = new Map<string, { scope: string; op: string; text: string }>()
function resultPage(id: string, offset: number) {
  const result = results.get(id)!
  const content = result.text.slice(offset, offset + 5000)
  return JSON.stringify({ resultId: id, content, totalChars: result.text.length, nextOffset: offset + content.length < result.text.length ? offset + content.length : null, note: 'Serialized result page; continue with the same op and resultId. The action is not repeated.' })
}
export async function runHarnessTool(name: string, args: Record<string, unknown>, runId?: string): Promise<string> {
  if (name === 'harness_ops') return describeOps(typeof args.op === 'string' ? args.op : undefined, typeof args.category === 'string' ? args.category : undefined, typeof args.query === 'string' ? args.query : undefined, typeof args.limit === 'number' ? args.limit : 3, runId, args.names === true)
  const op = String(args.op || '')
  if (name === 'harness_save_state') {
    if (!isStateWriteOp(op)) throw new Error('Choose a memory or skill write operation from harness_save_state’s op list. Use harness_ops to find its arguments.')
    if (!args.args || typeof args.args !== 'object' || Array.isArray(args.args)) throw new Error('Pass the operation’s input as an args object. Use harness_ops with op to check required fields.')
  } else if (name !== 'harness_call') {
    throw new Error(`Unknown tool ${name}. Use harness_ops to discover operations or harness_call to execute one.`)
  }
  const scope = runId || 'interactive'
  if (name === 'harness_call' && args.resultId) {
    const result = results.get(String(args.resultId))
    if (!result || result.scope !== scope || result.op !== op) throw new Error('Cached result is unavailable in this run. Verify the outcome using a read operation before taking another action.')
    const offset = Number(args.offset || 0)
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid result offset. Use the nextOffset from the previous result page.')
    return resultPage(String(args.resultId), offset)
  }
  let result: unknown
  try {
    result = await invoke(op, args.args ?? {}, { actor: 'agent', runId })
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issues = error.issues.map(issue => `${issue.path.map(String).join('.') || 'args'}: ${issue.message}`).join('; ')
      throw new Error(`Invalid arguments for ${op}: ${issues}. Check the input schema with harness_ops and correct the arguments.`)
    }
    throw error
  }
  const text = typeof result === 'string' ? result : JSON.stringify(result ?? { ok: true })
  if (text.length <= 12000) return text
  const id = randomUUID()
  results.set(id, { scope, op, text })
  // Bound retained output without letting one run evict another run's results.
  const scoped = [...results].filter(([, r]) => r.scope === scope)
  for (const [old] of scoped.slice(0, Math.max(0, scoped.length - 8))) results.delete(old)
  return resultPage(id, 0)
}
function clearHarnessResults(runId: string): void {
  for (const [id, result] of results) if (result.scope === runId) results.delete(id)
}
bus.on('run:finished', (run: { id: string }) => clearHarnessResults(run.id))
