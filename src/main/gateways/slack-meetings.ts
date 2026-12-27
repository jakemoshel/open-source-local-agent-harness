import type { MeetingInput } from '../meetings'

/** A Slack message event as delivered to a meeting-notes channel (Granola posts as a bot). */
export interface SlackNoteMessage {
  channel: string
  ts: string
  thread_ts?: string
  text?: string
  user?: string
  bot_id?: string
  subtype?: string
  blocks?: unknown[]
  attachments?: { title?: string; title_link?: string; pretext?: string; text?: string; fields?: { title?: string; value?: string }[] }[]
  message?: SlackNoteMessage
}

type Node = Record<string, unknown>
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const textObj = (v: unknown): string => str((v as Node | undefined)?.text)

function inline(elements: unknown): string {
  if (!Array.isArray(elements)) return ''
  // A null element in a malformed post is skipped rather than aborting the whole archive.
  return elements.filter((e): e is Node => !!e && typeof e === 'object').map((e) => {
    if (e.type === 'link') return str(e.text) ? `[${str(e.text)}](${str(e.url)})` : str(e.url)
    if (e.type === 'emoji') return `:${str(e.name)}:`
    if (e.type === 'user') return `<@${str(e.user_id)}>`
    if (e.type === 'text' && (e.style as Node | undefined)?.bold && str(e.text).trim()) return `**${str(e.text)}**`
    return str(e.text)
  }).join('')
}

function richText(el: Node, depth = 0): string {
  switch (el.type) {
    case 'rich_text_section': return inline(el.elements)
    case 'rich_text_preformatted': return '```\n' + inline(el.elements) + '\n```'
    case 'rich_text_quote': return '> ' + inline(el.elements)
    case 'rich_text_list': {
      // A negative indent makes repeat() throw; a huge one would allocate without limit.
      const indent = '  '.repeat(Math.min(8, Math.max(0, Math.trunc(Number(el.indent)) || 0)))
      return (el.elements as Node[] ?? []).map((item, i) => `${indent}${el.style === 'ordered' ? `${i + 1}.` : '-'} ${richText(item, depth + 1)}`).join('\n')
    }
    default: return ''
  }
}

/** Flatten Slack Block Kit into Markdown-ish text, keeping the wording exactly as posted. */
function blocksToText(blocks: unknown[] | undefined): string {
  if (!Array.isArray(blocks)) return ''
  const out: string[] = []
  for (const b of blocks as Node[]) {
    if (b.type === 'header') out.push(`# ${textObj(b.text)}`)
    else if (b.type === 'section') {
      if (textObj(b.text)) out.push(textObj(b.text))
      if (Array.isArray(b.fields)) out.push((b.fields as unknown[]).map(textObj).filter(Boolean).join('\n'))
    } else if (b.type === 'context') out.push((b.elements as unknown[] ?? []).map(textObj).filter(Boolean).join(' '))
    else if (b.type === 'rich_text') out.push((b.elements as Node[] ?? []).map((e) => richText(e)).join('\n'))
    else if (b.type === 'markdown') out.push(str(b.text))
  }
  return out.map((s) => s.trim()).filter(Boolean).join('\n\n')
}

function attachmentsToText(atts: SlackNoteMessage['attachments']): string {
  if (!Array.isArray(atts)) return ''
  return atts.map((a) => [
    a.pretext, a.title && (a.title_link ? `[${a.title}](${a.title_link})` : a.title), a.text,
    ...(a.fields ?? []).map((f) => [f.title, f.value].filter(Boolean).join(': '))
  ].filter(Boolean).join('\n')).filter(Boolean).join('\n\n')
}

/** The full posted text: blocks if present (richest), otherwise the plain text, plus attachments. */
export function slackNoteText(m: SlackNoteMessage): string {
  const body = blocksToText(m.blocks) || str(m.text)
  return [body, attachmentsToText(m.attachments)].map((s) => s.trim()).filter(Boolean).join('\n\n')
}

const GRANOLA_URL = /https?:\/\/(?:notes\.)?granola\.(?:ai|so)\/[^\s|>)]*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

function titleFrom(text: string): string {
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^#+\s*/, '').replace(/\*+/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^|>]*\|([^>]*)>/g, '$1').replace(/<[^>]*>/g, '').trim()
    if (line) return line.slice(0, 200)
  }
  return 'Untitled meeting'
}

const slackTsToIso = (ts: string): string => new Date(Math.round(Number(ts) * 1000)).toISOString()

export const meetingIdFor = (m: SlackNoteMessage): string => `slack:${m.channel}:${m.thread_ts ?? m.ts}`
export const granolaNoteId = (text: string): string | null => GRANOLA_URL.exec(text)?.[1]?.toLowerCase() ?? null

/**
 * Turn a Slack post into a meeting archive record, one record per Slack thread so edits and
 * thread replies land together. Pass the existing summary for a thread reply to append to it.
 */
export function slackNoteToMeeting(m: SlackNoteMessage, existing?: { title: string; date: string; summary: string } | null): MeetingInput | null {
  const text = slackNoteText(m)
  if (!text) return null
  const isReply = !!m.thread_ts && m.thread_ts !== m.ts
  if (isReply && existing) {
    if (existing.summary.includes(text)) return null
    return { id: meetingIdFor(m), title: existing.title, date: existing.date, summary: `${existing.summary.trimEnd()}${REPLY_SEP}${text}\n` }
  }
  // Root post (new or edited): replace the root text but keep any thread replies already archived.
  const sep = existing?.summary.indexOf(REPLY_SEP) ?? -1
  const replies = existing && sep >= 0 ? existing.summary.slice(sep) : ''
  return { id: meetingIdFor(m), title: titleFrom(text), date: slackTsToIso(m.thread_ts ?? m.ts), summary: replies ? `${text}${replies}` : `${text}\n` }
}

const REPLY_SEP = '\n\n---\n\n'

/** Normalise edits (message_changed) to the edited message; drop deletions and other noise. */
export function unwrapSlackEvent(m: SlackNoteMessage): SlackNoteMessage | null {
  if (m.subtype === 'message_changed' && m.message) return { ...m.message, channel: m.channel }
  if (m.subtype && m.subtype !== 'bot_message' && m.subtype !== 'thread_broadcast') return null
  return m
}

/** Canonical public URL only, never a redirect, query string or arbitrary Slack-supplied host. */
export function granolaShareUrl(text: string): string | null {
  const id = granolaNoteId(text.split(REPLY_SEP, 1)[0])
  return id ? `https://notes.granola.ai/d/${id}` : null
}

export const FULL_NOTES_MARKER = '## full notes from granola share page'
export function hasFullGranolaNotes(summary: string): boolean {
  const url = granolaShareUrl(summary)
  if (!url) return false
  const source = `source: ${url}\n\n`
  // Legacy blocks have no immutable source, so keep them but re-fetch rather than
  // attributing old notes to a root URL that Slack may have edited meanwhile.
  return summary.split(`\n${FULL_NOTES_MARKER}\n`).slice(1).some(section =>
    section.startsWith(source) && section.slice(source.length).trim().length >= 100)
}

/** Preserve the Slack preview/replies verbatim; full notes are not a transcript. */
export function appendFullGranolaNotes(summary: string, url: string, raw: string): string {
  if (granolaShareUrl(summary) !== url) throw new Error('Granola share URL no longer matches the archived meeting')
  if (hasFullGranolaNotes(summary)) return summary
  // Strip only a complete, paired BrowserOS envelope. Partial/mismatched wrappers
  // must remain visible to validation rather than silently becoming complete notes.
  const wrapped = /^\[UNTRUSTED_PAGE_CONTENT nonce=([^\s\]]+)[^\]\n]*\][^\n]*\n([\s\S]*)\n\[END_UNTRUSTED_PAGE_CONTENT nonce=\1\]\s*$/.exec(raw.trim())
  const notes = (wrapped ? wrapped[2] : raw).trim()
  if (/\[[^\]\n]*\btruncated\b[^\]\n]*\]|output (?:was |has been )?truncated|exceeds maximum.{0,30}tokens/i.test(raw)) throw new Error('Expected complete Granola notes, not truncated browser output')
  if (notes.length < 100 || notes.length > 400_000 || !/^# .+\n/.test(notes) || /\[UNTRUSTED_PAGE_CONTENT|\[END_UNTRUSTED_PAGE_CONTENT/.test(notes)) throw new Error('Expected complete Granola notes with a heading, not an empty page, login screen or truncated wrapper')
  return `${summary.trimEnd()}\n\n---\n\n${FULL_NOTES_MARKER}\nsource: ${url}\n\n${notes}\n`
}
