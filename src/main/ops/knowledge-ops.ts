import { enrichMeetingNotes } from '../meeting-enrichment'
import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import { cfg, ensureGranolaArchiveSchedule, files, hasGranolaConnection } from '../config'
import { audit, kvSet, getRun, searchTranscripts, kvGet } from '../db'
import { editMemory, listMemoryFiles, soul, soulPath, writeAtomic, writeMemoryFile, readMemoryFile, searchMemoryFiles, startupMemoryFiles, buildContext } from '../memory'
import { archiveMeeting, countMeetings, listMeetings, allMeetingsRoot, readMeeting, readMeetingBounded, meetingText, searchMeetings, meetingDigestContext } from '../meetings'
import { runKind, reviewSkillAccess } from '../runs'
import { fireSchedule } from '../scheduler'
import { listSkills, readSkill, saveSkill, searchSkills, patchSkill, readSkillPage, writeSkillReference } from '../skills'
import { notifySkillCreated } from '../skill-notifications'
import { recordSkill, skillStats, skillPageSeen, evaluateSkills } from '../skill-usage'
import { contextList, contextRead, contextSearch, contextTrace, injectedSnapshot, roots, transcriptPage } from '../context'
import { PERIODS, RECORD_TYPES, writeContextRecord, writeContextSnapshot, commitIngestion, readIngestionPage, contextHistory, forgetContextRecord } from '../context-store'
import { memoryBackup } from '../system'
import { UsageError } from '../errors'
import { none, op, type OpContext, type Ops } from './define'

const transcriptCursor = z.object({ eventId: z.number().int().min(0), offset: z.number().int().min(0), throughEventId: z.number().int().min(0), since: z.number().min(0) })

function skillPage(name: string, offset: number, maxChars: number, reload: boolean, ctx: OpContext, file?: string) {
  const page = readSkillPage(name, offset, maxChars, file)
  const result = ctx.actor === 'agent' ? { ...page, skill: { name: page.skill.name, description: page.skill.description.slice(0, 240), pinned: page.skill.pinned } } : page
  if (ctx.actor === 'agent' && ctx.runId) {
    const run = getRun(ctx.runId)
    const background = ['reflection', 'curation'].includes(runKind(ctx.runId))
    const session = run?.sessionId ? `${run.provider}:${run.sessionId}` : ctx.runId
    // Reviews must be able to reload a page even when only an unseen page changed.
    // Keep background reads out of the persistent session suppression cache.
    const seen = !background && skillPageSeen(session, name, page.file, offset, maxChars, page.content, reload)
    if (!file && runKind(ctx.runId) === 'task') recordSkill(name, ctx.runId, 'loaded')
    if (seen) return { ...result, content: undefined, alreadyLoaded: true, message: 'This unchanged page is already in this session. Use the earlier content, or reload:true if it was compacted away.' }
    if (background) {
      const current = readSkillPage(name, 0, Infinity, file).content
      if (current.slice(offset, offset + maxChars) === page.content) reviewSkillAccess(ctx.runId, `${name}/${page.file}`, current, false, offset, page.content.length)
    }
  }
  return result
}

/** Memory, linked context, meetings, transcripts and skills. */
export const knowledgeOps = {
  memory_list: op({
    description: 'List native memory metadata. Use memory_read for contents; only configured startup files are automatically injected.',
    agent: true,
    input: none,
    handler: (_args, ctx) => ctx.actor === 'user'
      ? { soulPath: soulPath(), soul: soul(), files: listMemoryFiles() }
      : { soulPath: soulPath(), files: listMemoryFiles().map(({ content, ...file }) => ({ ...file, chars: content.length })) }
  }),

  memory_search: op({
    description: 'Search native memory notes and return short excerpts; use context_search for durable records and meetings_search for meetings.',
    agent: true,
    input: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(10).default(5) }),
    handler: ({ query, limit }) => searchMemoryFiles(query, limit)
  }),

  memory_read: op({
    description: 'Read one native memory file or SOUL.md, in bounded pages. Continue using nextOffset only when needed.',
    agent: true,
    input: z.object({ file: z.string(), offset: z.number().int().min(0).default(0), maxChars: z.number().int().min(100).max(6000).default(4000) }),
    handler: ({ file, offset, maxChars }) => readMemoryFile(file, offset, maxChars)
  }),

  memory_edit: op({
    description: 'Add, replace or remove compact operational notes in MEMORY.md. USER.md is legacy compatibility; personal facts belong in the linked context tree maintained by the background reconciler. Entries are separated by §; limits are enforced.',
    agent: true,
    input: z.object({ file: z.string().default('MEMORY.md'), action: z.enum(['add', 'replace', 'remove']), text: z.string().default(''), old_text: z.string().optional() }),
    handler: ({ file, action, text, old_text }, ctx) => {
      const next = editMemory(file, action, text, old_text)
      audit(ctx.actor, 'memory', `${action} in ${file}`, old_text ?? null, text || null)
      return { file, chars: next.length, limit: cfg().memory.limits[file] ?? null }
    }
  }),

  memory_write: op({
    description: 'Overwrite a native memory file.',
    agent: false,
    input: z.object({ file: z.string(), content: z.string() }),
    handler: ({ file, content }, ctx) => {
      writeMemoryFile(file, content)
      audit(ctx.actor, 'memory', `Edited ${file}`)
      return { ok: true }
    }
  }),

  meetings_list: op({
    description: 'Browse the local meeting archive, newest first, or search notes and transcripts with query. Filter by source and page using limit and offset. Set idsOnly:true for a compact array of matching IDs.',
    agent: true,
    input: z.object({ limit: z.number().int().min(1).max(500).optional(), offset: z.number().int().min(0).default(0), query: z.string().max(1000).optional(), source: z.enum(['granola', 'wispr-flow', 'inperson']).optional(), idsOnly: z.boolean().optional() }),
    handler: ({ limit, offset, query, source, idsOnly }) => {
      const meetings = query?.trim() ? searchMeetings(query, limit ?? 100, offset, source) : listMeetings(limit, offset, source)
      return idsOnly ? meetings.map(meeting => meeting.id) : meetings
    }
  }),

  meetings_status: op({
    description: 'Location, meeting count and automatic Granola sync status for the separate meeting archive.',
    agent: true,
    input: none,
    handler: () => ({ path: allMeetingsRoot(), count: countMeetings(), syncEnabled: hasGranolaConnection() && files.schedules.value.schedules.some((s) => s.id === 'granola-archive' && s.enabled) })
  }),

  meetings_sync_now: op({
    description: 'Start a Granola archive sync through the connected Granola MCP server.',
    agent: false,
    input: none,
    handler: async () => {
      ensureGranolaArchiveSchedule()
      const schedule = files.schedules.value.schedules.find((s) => s.id === 'granola-archive')
      if (!hasGranolaConnection() || !schedule) throw new UsageError('Connect Granola in Settings → Integrations first')
      return { runId: await fireSchedule(schedule, { manual: true }) }
    }
  }),

  meetings_sync_direct: op({
    description: 'Import Granola notes verbatim through the existing Claude MCP OAuth connection, without a model turn.',
    agent: true,
    input: none,
    handler: async (_args, ctx) => {
      const { syncGranola } = await import('../granola-sync')
      return syncGranola(ctx.signal ?? AbortSignal.timeout(30 * 60_000))
    }
  }),

  meetings_digest_context: op({
    description: 'Today’s local meeting notes, bounded to 10000 characters total and excluding transcripts.',
    agent: true,
    input: none,
    handler: () => ({ ...meetingDigestContext(Date.now(), 10000), granolaLastSync: kvGet<number>('granola:sync:last-success') })
  }),

  meetings_search: op({
    description: 'Search the combined Granola and in-person archive by title, date, attendee, supplied summary and available transcript.',
    agent: true,
    input: z.object({ query: z.string().min(1).max(1000), limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().min(0).default(0) }),
    handler: ({ query, limit, offset }) => searchMeetings(query, limit, offset)
  }),

  meetings_read: op({
    description: 'Read one archived Granola or in-person meeting: metadata, the first 8,000 summary characters and the transcript size. Page longer summaries and transcripts with meetings_text.',
    agent: true,
    input: z.object({ id: z.string().min(1) }),
    handler: ({ id }, ctx) => ctx.actor === 'user' ? readMeeting(id) : readMeetingBounded(id)
  }),

  meetings_text: op({
    description: 'Read a bounded slice of a meeting summary or transcript. Use offset to continue through long source text.',
    agent: true,
    input: z.object({ id: z.string().min(1), section: z.enum(['summary', 'transcript']), offset: z.number().int().min(0).default(0), maxChars: z.number().int().min(100).max(8_000).default(8_000) }),
    handler: ({ id, section, offset, maxChars }) => meetingText(id, section, offset, maxChars)
  }),

  meetings_enrich: op({
    description: 'Save complete notes read from the canonical Granola public share page into an EXISTING Slack meeting. Preserves Slack preview, replies, metadata and transcript. Never recreates deleted records; not a transcript import.',
    agent: true,
    input: z.object({ id: z.string().startsWith('slack:'), url: z.string().url(), notes: z.string().min(100).max(400_000) }),
    handler: ({ id, url, notes }, ctx) => {
      if (ctx.runId && runKind(ctx.runId) === 'meeting' && getRun(ctx.runId)?.triggerRef !== id) throw new UsageError('Meeting worker may enrich only its assigned meeting')
      return enrichMeetingNotes(id, url, notes)
    }
  }),

  meetings_archive: op({
    description: 'Archive a meeting from Granola or Wispr Flow. Copy the provider summary/notes verbatim and include the full transcript when supplied. Repeated imports update the same meeting without discarding an existing transcript.',
    agent: true,
    input: z.object({ id: z.string().min(1), title: z.string().min(1), date: z.string().min(1), attendees: z.array(z.string()).optional(), summary: z.string().min(1), transcript: z.string().nullable().optional(), source: z.enum(['granola', 'wispr-flow', 'inperson']).optional() }),
    handler: (input, ctx) => {
      const saved = archiveMeeting(input)
      audit(ctx.actor, 'meetings', `Archived ${saved.source} meeting ${saved.title} (${saved.day})`, undefined, { id: saved.id, transcriptStatus: saved.transcriptStatus })
      return saved
    }
  }),

  soul_set: op({
    description: 'Overwrite SOUL.md (agent identity and startup instructions).',
    agent: false,
    input: z.object({ content: z.string() }),
    handler: ({ content }, ctx) => {
      const p = soulPath()
      const before = existsSync(p) ? readFileSync(p, 'utf8') : ''
      writeAtomic(p, content)
      audit(ctx.actor, 'soul', 'Edited SOUL.md', before.length, content.length)
      return { ok: true }
    }
  }),

  session_search: op({
    description: 'Full-text search over past run transcripts (including imported Hermes sessions). Returns snippets with run ids, source channel, triggerRef and conversationKey.',
    agent: true,
    input: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(100).optional() }),
    handler: ({ query, limit }) => searchTranscripts(query, limit)
  }),

  skills_list: op({
    description: 'Installed skills.',
    agent: true,
    input: none,
    handler: (_args, ctx) => ctx.actor === 'user' ? listSkills() : listSkills().map(s => ({ name: s.name, description: s.description.slice(0, 240), pinned: s.pinned }))
  }),

  skills_search: op({
    description: 'Find skills for a task by keywords. Returns the best matches with descriptions and paths; read one with skills_get.',
    agent: true,
    input: z.object({ query: z.string().min(1), category: z.string().optional(), limit: z.number().int().min(1).max(20).optional() }),
    handler: ({ query, category, limit }, ctx) => {
      const hits = searchSkills(query, limit, category)
      return ctx.actor === 'user' ? hits : hits.map(({ dir: _dir, path: _path, ...hit }) => hit)
    }
  }),

  skills_get: op({
    description: 'Load a core procedure (up to 6,000 chars by default) and reference paths. Continue with nextOffset only as needed. Repeated unchanged pages are suppressed; reload:true reloads after compaction.',
    agent: true,
    input: z.object({ name: z.string(), offset: z.number().int().min(0).default(0), maxChars: z.number().int().min(100).max(6000).default(6000), reload: z.boolean().default(false) }),
    handler: ({ name, offset, maxChars, reload }, ctx) => {
      if (ctx.actor === 'agent') return skillPage(name, offset, maxChars, reload, ctx)
      const s = readSkill(name)
      if (!s) throw new UsageError('Skill not found')
      return s
    }
  }),

  skills_save: op({
    description: 'Create/update a short SKILL.md core with YAML name, description and optional aliases. New agent cores are at most 6,000 chars; detailed recipes go in references/ via skills_write_reference. category groups new skills.',
    agent: true,
    input: z.object({ name: z.string(), content: z.string(), category: z.string().default('general') }),
    handler: async ({ name, content, category }, ctx) => {
      const before = readSkill(name)?.content ?? null
      if (before !== null && ctx.actor === 'agent' && ctx.runId) reviewSkillAccess(ctx.runId, `${name}/SKILL.md`, before, true)
      const s = saveSkill(name, content, ctx.actor === 'agent', category)
      if (ctx.actor === 'agent' && ctx.runId && runKind(ctx.runId) === 'task') recordSkill(name, ctx.runId, 'saved')
      audit(ctx.actor, 'skills', `${before ? 'Updated' : 'Created'} skill "${name}"`, before, content)
      if (before === null) await notifySkillCreated(name)
      return s
    }
  }),

  skills_read_reference: op({
    description: 'Read one supporting Markdown recipe from a skill’s references/ directory, in bounded pages. Load only the reference needed for the task.',
    agent: true,
    input: z.object({ name: z.string(), file: z.string(), offset: z.number().int().min(0).default(0), maxChars: z.number().int().min(100).max(6000).default(4000), reload: z.boolean().default(false) }),
    handler: ({ name, file, offset, maxChars, reload }, ctx) => skillPage(name, offset, maxChars, reload, ctx, file)
  }),

  skills_write_reference: op({
    description: 'Save a topic-specific Markdown recipe under references/. Preserve a short core; extend an existing topic file rather than adding incident logs.',
    agent: true,
    input: z.object({ name: z.string(), file: z.string(), content: z.string().max(24000) }),
    handler: ({ name, file, content }, ctx) => {
      // A missing file is a new support file; an existing one must be freshly read by this review.
      let before: string | null = null
      try { before = readSkillPage(name, 0, Infinity, file).content } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
      if (before !== null && ctx.actor === 'agent' && ctx.runId) reviewSkillAccess(ctx.runId, `${name}/${file}`, before, true)
      writeSkillReference(name, file, content, ctx.actor === 'agent')
      if (ctx.actor === 'agent' && ctx.runId && runKind(ctx.runId) === 'task') recordSkill(name, ctx.runId, 'saved')
      audit(ctx.actor, 'skills', `Updated ${name}/${file}`, null, { chars: content.length })
      return { name, file, chars: content.length }
    }
  }),

  skills_patch: op({
    description: 'Fix one exact passage in an existing skill. Reload first; old_text must match once. Pinned skills are protected from agent edits.',
    agent: true,
    input: z.object({ name: z.string(), old_text: z.string().min(1), new_text: z.string() }),
    handler: ({ name, old_text, new_text }, ctx) => {
      const before = readSkill(name)?.content ?? null
      if (before !== null && ctx.actor === 'agent' && ctx.runId) reviewSkillAccess(ctx.runId, `${name}/SKILL.md`, before, true)
      const skill = patchSkill(name, old_text, new_text, ctx.actor === 'agent')
      if (ctx.actor === 'agent' && ctx.runId && runKind(ctx.runId) === 'task') recordSkill(name, ctx.runId, 'saved')
      audit(ctx.actor, 'skills', `Patched skill "${name}"`, before, readSkill(name)?.content)
      return skill
    }
  }),

  skills_stats: op({
    description: 'Skill suggestions, actual loads and outcomes of tasks that loaded them. A load is retrieval, not proof the procedure was followed.',
    agent: true, input: none, handler: () => skillStats()
  }),

  skills_evaluate: op({
    description: 'Hermes-style skill utility and health evaluation: inspect success rates, failure patterns, and identify skills needing review or patching.',
    agent: true,
    input: z.object({ sinceDays: z.number().int().min(1).max(365).optional() }),
    handler: ({ sinceDays }) => {
      const since = sinceDays ? Date.now() - sinceDays * 86_400_000 : 0
      return evaluateSkills(since)
    }
  }),

  context_search: op({
    description: 'Find durable memory records about a person, organization, preference, decision, fact or topic. Returns ranked ids, short snippets and up to three related current-record pointers; use context_read and follow relevant links.',
    agent: true,
    input: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(50).optional(), includeHistorical: z.boolean().default(false) }),
    handler: ({ query, limit, includeHistorical }) => contextSearch(query, limit, includeHistorical)
  }),

  context_read: op({
    description: 'Open one memory record by id, alias, filename or path. Returns its body, dates and sources, plus typed [[links]] and backlinks; follow one only when it is relevant.',
    agent: true,
    input: z.object({ ref: z.string().min(1), offset: z.number().int().min(0).default(0), maxChars: z.number().int().min(100).max(6000).default(4000) }),
    handler: ({ ref, offset, maxChars }) => contextRead(ref, offset, maxChars)
  }),

  context_trace: op({
    description: 'Follow a current Markdown memory record through links and backlinks, up to three hops. Returns bounded evidence paths, dates and sources; use for connected people/projects/decisions. Links are evidence, not causation or permission. Read relevant records in full with context_read.',
    agent: true,
    input: z.object({ ref: z.string().min(1), depth: z.number().int().min(1).max(3).default(2), limit: z.number().int().min(1).max(12).default(8) }),
    handler: ({ ref, depth, limit }) => contextTrace(ref, depth, limit)
  }),

  context_list: op({
    description: 'Page through memory records (ids, aliases, type, status, size), filtered by type, folder or oversized:true. For maintenance; to answer a question, use context_search.', agent: true,
    input: z.object({ type: z.enum(RECORD_TYPES).optional(), folder: z.string().max(200).optional(), oversized: z.boolean().optional(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(200).default(50) }),
    handler: (args) => contextList(args)
  }),

  context_upsert: op({
    description: 'Background reconciler: create or correct one canonical sourced record about a single subject (1,500 chars; recaps 4,000, conversations 3,000). Split broader material into linked records; topic records are hubs of [[links]]. Foreground durable memory is read-only.', agent: true,
    input: z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,119}$/), type: z.enum(RECORD_TYPES), aliases: z.array(z.string().max(100)).max(30).default([]), body: z.string().min(1).max(4000), sources: z.array(z.string().max(200)).min(1).max(50), status: z.enum(['current', 'historical', 'disputed']).default('current'), expires: z.preprocess((v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) ? v.slice(0, 10) : v ?? undefined), z.string().date().optional()), period: z.enum(PERIODS).optional() }),
    handler: (args, ctx) => { const result = writeContextRecord(args); audit(ctx.actor, 'memory', `Reconciled [[${args.id}]]`); return result }
  }),

  context_snapshot: op({
    description: 'Background reconciler: replace a compact PROFILE.md (identity/autonomy/style), NOW.md (current priorities), or TASKS.md (explicit commitments), with source links.', agent: true,
    input: z.object({ file: z.enum(['PROFILE.md', 'NOW.md', 'TASKS.md']), body: z.string().max(1600), sources: z.array(z.string().max(200)).max(50) }),
    handler: ({ file, body, sources }) => writeContextSnapshot(file, body, sources)
  }),

  context_commit: op({
    description: 'Commit reconciled memory files. throughEventId finishes a fully read transcript window. resumeCursor checkpoints verified partial work at the exact nextCursor event boundary (offset:0), so large histories resume next run. Returns checkpoint state partial/complete/unchanged; complete covers only the consumed fixed window, not later arrivals.', agent: true,
    // Agents echo back the null they were given ("nextCursor": null); null means absent.
    input: z.object({ message: z.string().min(1).max(200), throughEventId: z.number().int().min(0).nullish(), resumeCursor: transcriptCursor.nullish() }),
    handler: async ({ message, throughEventId, resumeCursor }, ctx) => {
      const result = await commitIngestion(ctx.runId, { message, throughEventId: throughEventId ?? undefined, resumeCursor: resumeCursor ?? undefined })
      if (ctx.runId) kvSet(`context:run-checkpoint:${ctx.runId}`, result.checkpoint.state)
      return result
    }
  }),

  context_history: op({ description: 'List local Git revisions of a memory record, or page an old version by revision hash. Historical evidence may contain corrected claims.', agent: true, input: z.object({ ref: z.string().min(1), limit: z.number().int().min(1).max(10).default(5), revision: z.string().regex(/^[a-f0-9]{7,40}$/).optional(), offset: z.number().int().min(0).default(0), maxChars: z.number().int().min(100).max(6000).default(4000) }), handler: ({ ref, limit, revision, offset, maxChars }) => contextHistory(ref, limit, revision, offset, maxChars) }),

  context_forget: op({ description: 'Forget a current record and clear derived snapshots. Requires explicit user approval; old Git history and transcripts may retain it.', agent: true, input: z.object({ ref: z.string().min(1) }), handler: async ({ ref }, ctx) => { const result = await forgetContextRecord(ref); audit(ctx.actor, 'memory', `Forgot [[${result.id}]]`); return result } }),

  memory_snapshot: op({
    description: 'What gets injected into every new session: native memory plus the durable context snapshot, with sizes.',
    agent: true,
    input: none,
    handler: () => {
      const startupChars = buildContext().length
      return {
        roots: roots(),
        inject: [...startupMemoryFiles().map(f => ({ file: f.name, path: f.path, chars: f.content.length })), ...injectedSnapshot()].map(({ file, path, chars }) => ({ file, path, chars, approxTokens: Math.ceil(chars / 4) })),
        startupChars,
        approxStartupTokens: Math.ceil(startupChars / 4),
        note: 'Character-based estimates for Jarvis context only; provider tool schemas, project instructions, conversation history and user input are additional.'
      }
    }
  }),

  transcripts_since: op({
    description: 'Read sourced user/assistant transcript pages. Continue nextCursor until null; the stable event window includes late follow-ups. The reconciler resumes its committed checkpoint automatically.',
    agent: true,
    input: z.object({ hours: z.number().min(1).max(24 * 90).default(26), maxChars: z.number().int().min(500).max(6000).default(5000), cursor: transcriptCursor.nullish() }),
    handler: ({ hours, maxChars, cursor }, ctx) => {
      const at = cursor ?? undefined
      return ctx.runId && runKind(ctx.runId) === 'memory' ? readIngestionPage(ctx.runId, maxChars, at) : transcriptPage(hours, maxChars, at)
    }
  }),

  memory_backup: op({
    description: 'Snapshot SOUL.md, memories, skills, harness config and the context roots into a dated .tgz (keeps the newest 30). Secrets (.env) are not included.',
    agent: true,
    input: none,
    handler: () => memoryBackup()
  })
} satisfies Ops
