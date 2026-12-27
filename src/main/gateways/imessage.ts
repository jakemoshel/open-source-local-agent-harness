import { actionContext, recordSend } from '../action-log'
import { rememberReply } from './reply-routing'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import Database from 'better-sqlite3'
import { bus } from '../bus'
import { cfg } from '../config'
import { audit, IMESSAGE_OUTBOX, kvGet, kvSet, replyPayload, replyTransaction, replyTransition } from '../db'
import { readEnvFile } from '../env'
import { handleInbound } from './commands'
import { authorizedChat, authorizedSender, normalizedPhone, ownerPhone } from './sender-auth'
import { bubbles, chunk, DeliveryUncertain, plainText, replyHash, withRetry, type Gateway, type ReplyTransport } from './types'
import { saveAttachments, type IncomingFile } from './attachments'

const run = promisify(execFile)
const CHAT_DB = join(homedir(), 'Library/Messages/chat.db')
const MESSAGE_EVENTS = new Set(['new-message', 'message', 'updated-message'])

type PendingReceipt = { guid: string; at: number; error?: number }
/** Acceptance by Messages is not delivery to the phone. Never resend an accepted message. */
export function reconcileReceipts(pending: PendingReceipt[], rec: Record<string, unknown>): PendingReceipt[] {
  if (!(rec.isFromMe || rec.fromMe)) return pending
  const delivered = Number(rec.dateDelivered) > 0 || Number(rec.dateRead) > 0 || rec.isDelivered === true
  return pending.flatMap(p => p.guid !== rec.guid ? [p] : delivered ? [] : [{ ...p, ...(Number(rec.error) ? { error: Number(rec.error) } : {}) }])
}

const SEND_SCRIPT = `on run argv
  tell application "Messages" to send (item 1 of argv) to chat id (item 2 of argv)
end run`

const SEND_FILE_SCRIPT = `on run argv
  tell application "Messages" to send (POSIX file (item 1 of argv)) to chat id (item 2 of argv)
end run`

function decodeAttributedBody(buf: Buffer | null): string | null {
  if (!buf) return null
  const idx = buf.indexOf('NSString')
  if (idx < 0) return null
  let i = idx + 'NSString'.length + 5
  if (i >= buf.length) return null
  let len = buf[i]
  i += 1
  if (len === 0x81) {
    if (i + 2 > buf.length) return null
    len = buf.readUInt16LE(i)
    i += 2
  } else if (len === 0x82) {
    if (i + 3 > buf.length) return null
    len = buf.readUIntLE(i, 3)
    i += 3
  }
  if (i + len > buf.length) return null
  return buf.subarray(i, i + len).toString('utf8')
}

function sameSecret(a: string | null, b: string): boolean {
  if (a === null || !b) return false
  const h = (x: string) => createHash('sha256').update(x).digest()
  return timingSafeEqual(h(a), h(b))
}

const normalizeHandle = (h: string) => h.includes('@') ? h.trim().toLowerCase() : normalizedPhone(h) ?? h

/**
 * One name per 1:1 chat. BlueBubbles reports the same chat as `iMessage;-;`, `SMS;-;` or `any;-;`, with the
 * handle formatted differently, depending on the event and the service the text arrived over. Without this the
 * conversation splits: a follow-up starts a second session, and STOP or NEW misses the run it was meant for.
 */
export function canonicalChat(chatId: string, sender: string): string {
  const direct = /^(?:iMessage|SMS|RCS|any);-;(.+)$/.exec(chatId)
  if (direct) return `any;-;${normalizeHandle(direct[1])}`
  return chatId || `any;-;${normalizeHandle(sender)}`
}

// The durable delivery target carries the Apple thread anchor through retries and restarts.
const replyTarget = (chat: string, parent?: string) => parent ? `${chat}#reply:${encodeURIComponent(parent)}` : chat

function parseReplyTarget(target: string): { chat: string; parent?: string } {
  const marker = target.lastIndexOf('#reply:')
  return marker < 0 ? { chat: target } : { chat: target.slice(0, marker), parent: decodeURIComponent(target.slice(marker + 7)) }
}

function replyGuid(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().replace(/^p:\d+\//, '') : undefined
}

let cachedBbConfig: { url: string; password: string } | null = null
bus.on('config:changed', (kind: string) => {
  if (kind === 'env') cachedBbConfig = null
})

function bbConfig(): { url: string; password: string } {
  if (cachedBbConfig) return cachedBbConfig
  const env = readEnvFile()
  return (cachedBbConfig = {
    url: (env.BLUEBUBBLES_SERVER_URL || env.BLUEBUBBLES_URL || 'http://localhost:1234').replace(/\/+$/, ''),
    password: env.BLUEBUBBLES_PASSWORD || ''
  })
}

async function bbApi<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  const { url, password } = bbConfig()
  const res = await fetch(`${url}${path}${path.includes('?') ? '&' : '?'}password=${encodeURIComponent(password)}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs)
  })
  const json = (await res.json().catch(() => ({}))) as T & { message?: string }
  if (!res.ok) throw new Error(`BlueBubbles ${method} ${path} → ${res.status} ${json.message ?? ''}`.trim())
  return json
}

/** Photos and files on a BlueBubbles message; link-preview payloads are not something the person sent. */
export function bbAttachments(raw: unknown): IncomingFile[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((a: Record<string, unknown>) => {
    if (!a || typeof a !== 'object' || typeof a.guid !== 'string' || a.hideAttachment === true) return []
    const name = typeof a.transferName === 'string' ? a.transferName : a.guid
    if (/\.pluginPayloadAttachment$/i.test(name) || /URLBalloonProvider/.test(String(a.uti ?? ''))) return []
    const guid = a.guid
    return [{
      name, mime: typeof a.mimeType === 'string' ? a.mimeType : undefined, bytes: typeof a.totalBytes === 'number' ? a.totalBytes : undefined,
      download: (signal: AbortSignal) => {
        const { url, password } = bbConfig()
        return fetch(`${url}/api/v1/attachment/${encodeURIComponent(guid)}/download?password=${encodeURIComponent(password)}`, { signal })
      }
    }]
  })
}

export function createIMessage(onChange: () => void, sendOutbound?: (gateway: Gateway['name'], target: string, text: string) => Promise<void>, ownerCommand?: (text: string) => string | undefined): Gateway {
  let db: Database.Database | null = null
  let pollStmt: Database.Statement | null = null
  let maxRowidStmt: Database.Statement | null = null
  let timer: NodeJS.Timeout | null = null
  let server: Server | null = null
  let webhookUrl: string | null = null
  let busy = false
  let catchUpTimer: NodeJS.Timeout | null = null
  /** Generation of the running BlueBubbles connection and of the catch-up in flight (0 = none). */
  let generation = 0
  let catchingUp = 0
  const guidCache = new Map<string, string>()
  const CURSOR = 'imessage:bb:lastTs'
  const SEEN = 'imessage:bb:seen'
  const POLL_FLOOR = 'imessage:pollFloor'
  const OUTBOX = IMESSAGE_OUTBOX
  const OUTBOX_NOTICES = 'imessage:outbox-expired'
  const RECEIPTS = 'imessage:pendingReceipts'
  /** Replies older than this are stale; a late "done" hours later is worse than nothing. */
  const OUTBOX_MAX_AGE = 6 * 3600_000
  let flushing = false
  const CATCH_UP_MAX_AGE = 6 * 3600_000
  /** A lost webhook delays a message by at most this; each tick is one small localhost query. */
  const CATCH_UP_MS = 15_000
  const WEBHOOK_CHECK_TICKS = 20
  const CATCH_UP_OVERLAP = 5 * 60_000
  const CATCH_UP_STEADY_OVERLAP = 60_000
  const CATCH_UP_PAGE_LIMIT = 250
  const POLL_LIMIT = 100
  const POLL_OVERLAP_ROWS = 64
  const POLL_OVERLAP_TICKS = 10
  const SEEN_MAX = 2000
  const SERVER_INFO_TTL_MS = 5 * 60_000
  /** Message GUIDs already answered, kept across restarts: a read receipt or edit for an old message must not answer it again. */
  let seen: Set<string> | null = null
  let seenDirty = false
  let seenFlushScheduled = false
  let catchUpFailures = 0
  let catchUpTicks = 0
  let needWideCatchUp = true
  let lastCatchUpAt = 0
  let lastObservedBbCursor = 0
  let pollIdleTicks = 0
  let pollRecheckOverlap = false
  let privateApiSupported: boolean | null = null
  let privateApiCheckedAt = 0

  function cacheServerInfo(data?: { private_api?: boolean; helper_connected?: boolean }): void {
    if (data) {
      privateApiSupported = Boolean(data.private_api && data.helper_connected !== false)
      privateApiCheckedAt = Date.now()
    }
  }

  const neverConnected = (code: string) => /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/.test(code)
  const backend = () => cfg().gateways.imessage.backend

  function reportReceipts(pending = kvGet<PendingReceipt[]>(RECEIPTS) ?? []) {
    if (!pending.length) return
    const failed = pending.some(p => p.error)
    const overdue = pending.some(p => Date.now() - p.at > 120_000)
    const detail = failed ? 'iMessage send error; accepted messages will not be duplicated' : overdue
      ? `${pending.length} iMessage reply awaiting delivery receipt for over 2 minutes; not resent`
      : `${pending.length} iMessage reply awaiting delivery receipt`
    if (gw.status.detail !== detail) { gw.status = { ...gw.status, detail }; onChange() }
  }

  async function resolveGuid(target: string): Promise<string> {
    // Current Messages uses any for direct chats; stale service GUIDs cause unconfirmed sends.
    if (/^(?:iMessage|SMS|any);-;/.test(target)) return target.replace(/^[^;]+/, 'any')
    if (target.includes(';')) return target
    const cached = guidCache.get(target)
    if (cached) return cached
    try {
      const res = await bbApi<{ data?: { guid?: string; chatIdentifier?: string }[] }>('POST', '/api/v1/chat/query', { limit: 200, offset: 0 })
      const hit = res.data?.find((c) => c.chatIdentifier && normalizeHandle(c.chatIdentifier) === normalizeHandle(target))
      if (hit?.guid) {
        const guid = hit.guid.replace(/^(?:iMessage|SMS);-;/, 'any;-;')
        guidCache.set(target, guid)
        return guid
      }
    } catch (err) {
      // Only a missing chat justifies guessing: anything else (a 401, a server error) must surface as itself,
      // not as a later "delivery unconfirmed" that masks a credentials problem as a network one.
      if (!/not found|no chat/i.test((err as Error).message)) throw err
      return `any;-;${target}`
    }
    // BlueBubbles can't confirm sends to a guessed `iMessage;-;` guid on current macOS: the text goes out but the
    // request hangs until timeout. `any;-;` matches how Messages now names 1:1 chats.
    return `any;-;${target}`
  }

  async function nativeReply(parent?: string) {
    if (!parent) return {}
    if (privateApiSupported === null || Date.now() - privateApiCheckedAt > SERVER_INFO_TTL_MS) {
      const { data } = await bbApi<{ data?: { private_api?: boolean; helper_connected?: boolean } }>('GET', '/api/v1/server/info', undefined, 3000)
      cacheServerInfo(data)
    }
    return privateApiSupported ? { method: 'private-api', selectedMessageGuid: parent } : {}
  }

  async function quotedMessage(chat: string, parent: string): Promise<string | undefined> {
    try {
      if (backend() === 'bluebubbles') {
        const { data } = await bbApi<{ data?: { guid?: string; text?: string; chats?: { guid?: string }[] } }>(
          'GET', `/api/v1/message/${encodeURIComponent(parent)}?with=chat`, undefined, 2000)
        if (data?.guid === parent && data.chats?.length === 1 && data.chats[0].guid && canonicalChat(data.chats[0].guid, '') === chat) {
          return data.text?.replace(/\uFFFC/g, '').trim().slice(0, 6000) || undefined
        }
      } else {
        const row = db?.prepare(`
          SELECT m.text, m.attributedBody body FROM message m
          JOIN chat_message_join cm ON cm.message_id = m.ROWID
          JOIN chat c ON c.ROWID = cm.chat_id
          WHERE m.guid = ? AND c.guid = ?
        `).get(parent, chat) as { text: string | null; body: Buffer | null } | undefined
        return (row?.text || decodeAttributedBody(row?.body ?? null))?.replace(/\uFFFC/g, '').trim().slice(0, 6000) || undefined
      }
    } catch {
      // The quoted bubble can be deleted or unavailable while the inbound reply is still valid.
    }
  }

  /** A long reply as a file: BlueBubbles' attachment endpoint, or a Messages file send over AppleScript. */
  function sendFile(target: string, path: string, name: string, conversationKey?: string): Promise<void> {
    return recordSend(`imessage:${target}`, name, () => sendFileRaw(target, path, name, conversationKey))
  }

  async function sendFileRaw(target: string, path: string, name: string, conversationKey?: string): Promise<void> {
    const { chat, parent } = parseReplyTarget(target)
    if (backend() === 'bluebubbles') {
      const chatGuid = await resolveGuid(chat)
      const thread = await nativeReply(parent)
      const { url, password } = bbConfig()
      const form = new FormData()
      form.append('chatGuid', chatGuid)
      form.append('tempGuid', `temp-${randomUUID()}`)
      form.append('name', name)
      for (const [key, value] of Object.entries(thread)) form.append(key, value)
      form.append('attachment', new Blob([readFileSync(path)]), name)
      let res: Response
      try {
        res = await fetch(`${url}/api/v1/message/attachment?password=${encodeURIComponent(password)}`, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) })
      } catch (err) {
        // A timeout means BlueBubbles may have accepted the file; a retry would send it twice.
        const name_ = (err as Error)?.name
        const code = (err as { cause?: { code?: string } }).cause?.code ?? ''
        if (name_ === 'TimeoutError' || name_ === 'AbortError' || (name_ === 'TypeError' && !neverConnected(code))) {
          throw new DeliveryUncertain('iMessage file delivery unconfirmed')
        }
        throw err
      }
      if (res.status >= 500) throw new DeliveryUncertain(`iMessage file delivery unconfirmed: HTTP ${res.status}`)
      if (!res.ok) throw new Error(`BlueBubbles POST /api/v1/message/attachment → ${res.status}`)
      if (conversationKey) {
        const json = await res.json().catch(() => ({})) as { data?: { guid?: string } }
        rememberReply(conversationKey, json.data?.guid)
      }
      return
    }
    const guid = chat.includes(';') ? chat : `iMessage;-;${chat}`
    try {
      await run('/usr/bin/osascript', ['-e', SEND_FILE_SCRIPT, path, guid], { timeout: 30_000 })
    } catch (err) {
      if ((err as { killed?: boolean }).killed) throw new DeliveryUncertain('iMessage file send timed out')
      throw err
    }
  }

  /** A beat between bubbles, so a multi-part reply reads like a person texting, not a dump. */
  const bubblePause = () => new Promise((r) => setTimeout(r, 250))

  const wireParts = (text: string, literal = false) => literal ? [[text]] :
    bubbles(text).map(bubble => {
      const part = plainText(bubble)
      return chunk(backend() === 'bluebubbles' ? part.trim() : part, 4000)
    })

  function sendText(target: string, text: string, conversationKey?: string, literal = false): Promise<void> {
    return recordSend(`imessage:${target}`, text, () => sendTextRaw(target, text, conversationKey, literal))
  }

  async function sendTextRaw(target: string, text: string, conversationKey?: string, literal = false): Promise<void> {
    const parts = wireParts(text, literal)
    const { chat, parent } = parseReplyTarget(target)
    if (backend() === 'bluebubbles') {
      const chatGuid = await resolveGuid(chat)
      const thread = await nativeReply(parent)
      let sent = 0
      let first = true
      for (const bubble of parts) {
        if (!first) await bubblePause()
        first = false
        for (const part of bubble) {
          try {
            const response = await bbApi<{ data?: Record<string, unknown> }>('POST', '/api/v1/message/text', { chatGuid, tempGuid: `temp-${randomUUID()}`, message: part, ...thread })
            const rec = response.data
            rememberReply(conversationKey, rec?.guid)
            if (typeof rec?.guid === 'string') {
              const pending = [...(kvGet<PendingReceipt[]>(RECEIPTS) ?? []), { guid: rec.guid, at: Date.now() }].slice(-50)
              const after = reconcileReceipts(pending, { ...rec, isFromMe: true })
              kvSet(RECEIPTS, after.length ? after : null)
              reportReceipts(after)
            }
          } catch (err) {
            const name = (err as Error)?.name
            // A connection that was never made sent nothing, so a retry (e.g. while BlueBubbles restarts) is safe.
            const code = ((err as Error & { cause?: { code?: string } })?.cause)?.code ?? ''
            // A timeout means BlueBubbles accepted the send but never confirmed it; after the first bubble a retry
            // would repeat what already went out. Either way, resending duplicates texts.
            if (sent > 0 || name === 'TimeoutError' || name === 'AbortError' || (name === 'TypeError' && !neverConnected(code)) || /→ 5\d\d/.test((err as Error).message)) throw new DeliveryUncertain(`iMessage delivery unconfirmed: ${(err as Error).message}`)
            throw err
          }
          sent++
        }
      }
      return
    }
    const guid = chat.includes(';') ? chat : `iMessage;-;${chat}`
    let first = true
    let sent = 0
    for (const bubble of parts) {
      if (!first) await bubblePause()
      first = false
      for (const part of bubble) {
        try {
          await run('/usr/bin/osascript', ['-e', SEND_SCRIPT, part, guid], { timeout: 30_000 })
          sent++
        } catch (err) {
          if (sent > 0 || (err as { killed?: boolean }).killed) throw new DeliveryUncertain(`iMessage delivery incomplete after ${sent} bubble(s): ${(err as Error).message}`)
          throw err
        }
      }
    }
  }

  function dispatch(sender: string, chatId: string, text: string, messageId: string, files: IncomingFile[] = [], guid?: string, attempt = 0, replyTo?: string, service?: unknown): void {
    if (!authorizedChat(chatId, sender)) { if (guid) { pendingGuids.delete(guid); markSeen(guid) } return }
    gw.status = { ...gw.status, lastMessageAt: Date.now() }
    onChange()
    const conf = cfg().gateways.imessage
    // The typing indicator wants the chat as BlueBubbles named it; the conversation and replies use one stable name.
    const chat = backend() === 'bluebubbles' ? canonicalChat(chatId, sender) : chatId
    // Attachments are downloaded first so the agent gets their paths with the message; a failed download still answers.
    // The message is handed over at once: it keeps its place in the chat's order and STOP is not held behind a download.
    const destination = replyTarget(chat, replyTo)
    if (!files.length && ownerCommand && /^JARVIS MCP(?:\s|$)/i.test(text.trim())) {
      const isIMessage = (service ?? chatId.split(';', 1)[0]) === 'iMessage'
      const reply = isIMessage ? ownerCommand(text) ?? 'Remote Jarvis MCP is unavailable or the command is incomplete.'
        : 'Send this command from the owner’s direct iMessage chat.'
      if (guid) { pendingGuids.delete(guid); markSeen(guid) }
      // Invitations and approval codes must stay out of the searchable outbound action log.
      void sendTextRaw(destination, reply, undefined, true).catch(() => console.error('[jarvis] Could not reply to a Jarvis MCP command'))
      return
    }
    const body = files.length
      ? saveAttachments('imessage', files).then((note) => `${text || '(sent an attachment)'}${note}`, (err) => `${text || '(sent an attachment)'}\n\n(An attachment could not be saved: ${(err as Error).message})`)
      : text
    let admitted = false
    void handleInbound({
      key: `imessage:${chat}`,
      text: body,
      // STOP as a photo caption must not wait on the attachment download race; commands read this first.
      immediateText: text,
      sendOutbound,
      ...(files.length ? { untrustedSource: 'message attachment' } : {}),
      onAdmit: () => { admitted = true },
      trigger: 'imessage',
      triggerRef: `${chat}:${messageId}`,
      messageId: guid ?? messageId,
      replyTo,
      ...(replyTo ? { quotedMessage: () => quotedMessage(chat, replyTo) } : {}),
      provider: conf.provider,
      cwd: conf.cwd,
      ownedReplyTarget: destination,
      ...replies(destination),
      onStart: () => backend() === 'bluebubbles' && chatId.includes(';') ? bbApi('POST', `/api/v1/chat/${encodeURIComponent(chatId)}/typing`).then(() => undefined, () => undefined) : Promise.resolve(),
      onDone: () => backend() === 'bluebubbles' && chatId.includes(';') ? bbApi('DELETE', `/api/v1/chat/${encodeURIComponent(chatId)}/typing`).then(() => undefined, () => undefined) : Promise.resolve()
    }).then(
      // A message is 'seen' only once it was actually handled: a transient failure (locked DB, a throw in
      // admission) used to eat the text forever because markSeen ran before dispatch.
      () => { if (guid) { pendingGuids.delete(guid); markSeen(guid) } },
      (err) => {
        gw.status = { ...gw.status, detail: `Message handling failed: ${(err as Error).message}` }
        onChange()
        if (!guid) return
        if (!admitted && attempt < DISPATCH_RETRIES) {
          // Still in pendingGuids, so catch-up will not double-dispatch it while the retry waits.
          setTimeout(() => dispatch(sender, chatId, text, messageId, files, guid, attempt + 1, replyTo, service), 5000 * (attempt + 1)).unref()
        } else {
          // Never rerun an admitted command/task because its reply failed; the result remains in the app.
          pendingGuids.delete(guid)
          markSeen(guid)
        }
      }
    )
  }

  type Queued = { target: string; text: string; at: number; conversationKey?: string; runId?: string }
  type Expired = Pick<Queued, 'target' | 'at' | 'runId'>

  function replies(target: string): ReplyTransport {
    return {
      async reply(text, key, literal, accepted, runId) {
        if (runId) {
          const parts = wireParts(text, literal).flat()
          replyPayload(runId, replyHash(parts), parts.length)
        }
        try { await withRetry(() => actionContext.run(runId ?? actionContext.getStore() ?? '', () => sendText(target, text, key, literal))) }
        catch (err) {
          const queued = !literal && !(err as { noRetry?: boolean }).noRetry && backend() === 'bluebubbles'
          if (queued) queueOutbox({ target, text, conversationKey: key, runId, at: Date.now() })
          gw.status = { ...gw.status, detail: `Send failed${queued ? ' (queued to resend)' : ''}: ${(err as Error).message}` }
          onChange()
          if (runId && !queued) throw err
          return
        }
        accepted?.()
      },
      replyFile: (path, name, key, accepted) => withRetry(() => sendFile(target, path, name, key)).then(() => accepted?.())
    }
  }

  // Called inside the same transaction that drops the original; the notice survives an offline restart.
  function expireOutbox(items: Queued[]): void {
    if (!items.length) return
    const notices = kvGet<Expired[]>(OUTBOX_NOTICES) ?? []
    for (const { target, at, runId } of items) {
      if (runId && !replyTransition(runId, 'queued', 'not_applicable')) continue
      audit('system', 'system', 'iMessage outbox reply expired before delivery', undefined, { runId, at })
      notices.push({ target, at, runId })
    }
    kvSet(OUTBOX_NOTICES, notices)
  }

  function queueOutbox(item: Queued): void {
    replyTransaction(() => {
      const queue = kvGet<Queued[]>(OUTBOX) ?? []
      const hash = replyHash([item.text])
      if (queue.some(q => q.target === item.target && q.runId === item.runId && replyHash([q.text]) === hash)) return
      if (item.runId && !replyTransition(item.runId, 'sending', 'queued')) return
      queue.push(item)
      expireOutbox(queue.splice(0, Math.max(0, queue.length - 50)))
      kvSet(OUTBOX, queue)
    })
  }

  /** Remove and claim atomically, before any network call. Never retry an unconfirmed send. */
  async function flushOutbox(): Promise<void> {
    if (flushing || !(kvGet<Queued[]>(OUTBOX)?.length || kvGet<Expired[]>(OUTBOX_NOTICES)?.length)) return
    flushing = true
    try {
      for (;;) {
        const next = replyTransaction(() => {
          const queue = kvGet<Queued[]>(OUTBOX) ?? []
          const cutoff = Date.now() - OUTBOX_MAX_AGE
          expireOutbox(queue.filter(q => q.at <= cutoff))
          const fresh = queue.filter(q => q.at > cutoff)
          while (fresh.length) {
            const item = fresh.shift()!
            if (item.runId && !replyTransition(item.runId, 'queued', 'sending')) continue
            kvSet(OUTBOX, fresh)
            return item
          }
          if (queue.length) kvSet(OUTBOX, null)
        })
        if (!next) break
        try {
          await actionContext.run(next.runId ?? '', () => sendText(next.target, next.text, next.conversationKey))
        } catch (err) {
          if (!(err as { noRetry?: boolean }).noRetry) {
            replyTransaction(() => {
              if (next.runId && !replyTransition(next.runId, 'sending', 'queued')) return
              const queue = [next, ...(kvGet<Queued[]>(OUTBOX) ?? [])]
              expireOutbox(queue.splice(50))
              kvSet(OUTBOX, queue)
            })
          } else if (next.runId) replyTransition(next.runId, 'sending', 'uncertain')
          break
        }
        if (next.runId) replyTransition(next.runId, 'sending', 'sent')
      }
      for (;;) {
        const notices = kvGet<Expired[]>(OUTBOX_NOTICES) ?? []
        const next = notices.shift()
        if (!next) break
        replyTransaction(() => kvSet(OUTBOX_NOTICES, notices))
        try {
          await sendText(next.target, `A reply from ${new Date(next.at).toLocaleString()} expired before delivery. Ask me to resend it.`)
        } catch (err) {
          if (!(err as { noRetry?: boolean }).noRetry) kvSet(OUTBOX_NOTICES, [next, ...(kvGet<Expired[]>(OUTBOX_NOTICES) ?? [])])
          break
        }
      }
    } finally { flushing = false }
  }

  function seenGuids(): Set<string> {
    return (seen ??= new Set(kvGet<string[]>(SEEN) ?? []))
  }

  function flushSeen(): void {
    seenFlushScheduled = false
    if (!seenDirty || !seen) return
    seenDirty = false
    kvSet(SEEN, [...seen])
  }

  function markSeen(guid: string): void {
    const set = seenGuids()
    set.add(guid)
    for (const old of set) {
      if (set.size <= SEEN_MAX) break
      set.delete(old)
    }
    seenDirty = true
    if (!seenFlushScheduled) {
      seenFlushScheduled = true
      queueMicrotask(flushSeen)
    }
  }

  /** GUIDs being handled right now: not 'seen' yet, but the catch-up overlap must not dispatch them twice. */
  const pendingGuids = new Set<string>()
  /** How often a failed dispatch is retried before the message counts as answered (status keeps the error). */
  const DISPATCH_RETRIES = 3

  /** Shared by the webhook and the catch-up poll; `seen` and the persisted cursor keep each message to one answer. */
  function handleRecord(rec: Record<string, unknown>, type: string): void {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return
    if (rec.isFromMe || rec.fromMe) {
      const before = kvGet<PendingReceipt[]>(RECEIPTS) ?? []
      if (!before.length) return
      const after = reconcileReceipts(before, rec)
      const changed = after.length !== before.length || after.some((p, i) => p.error !== before[i].error)
      if (changed) kvSet(RECEIPTS, after.length ? after : null)
      if (!after.length) {
        gw.status = { ...gw.status, detail: 'iMessage delivery receipts confirmed' }; onChange()
      }
      reportReceipts(after)
      return
    }
    if (typeof rec.associatedMessageType === 'number' && rec.associatedMessageType >= 1000) return
    if (typeof rec.associatedMessageType === 'string' && rec.associatedMessageType && rec.associatedMessageGuid) return
    const guid = String(rec.guid ?? '')
    if (guid && (seenGuids().has(guid) || pendingGuids.has(guid))) return
    if (!guid && type === 'updated-message') return
    // An update (delivery, read, edit) for a message from long ago is never a new request.
    if (typeof rec.dateCreated === 'number' && Date.now() - rec.dateCreated > CATCH_UP_MAX_AGE) return
    const chats = Array.isArray(rec.chats) ? rec.chats as { guid?: string }[] : []
    if (chats.length > 1) return
    const handle = rec.handle as { address?: string; service?: string } | undefined
    const sender = typeof handle?.address === 'string' ? handle.address : typeof rec.sender === 'string' ? rec.sender : ''
    if (!authorizedSender('imessage', sender)) return
    // A missing route could be a group chat: wait for the catch-up query with authoritative chat metadata.
    const chatId = rec.chatGuid ?? chats[0]?.guid
    if (typeof chatId !== 'string') return
    if (!authorizedChat(chatId, sender)) return
    const text = typeof rec.text === 'string' ? rec.text.replace(/\uFFFC/g, '').trim() : ''
    const files = bbAttachments(rec.attachments)
    if (!text && !files.length) return
    // Initial webhook events can lack text; only deduplicate after a usable message arrives. It counts as seen
    // only once handling finishes (see dispatch); until then pendingGuids keeps catch-up from doubling it.
    if (guid) pendingGuids.add(guid)
    // Only the catch-up scan advances its cursor. A live webhook can arrive ahead of missed messages.
    dispatch(sender, chatId, text, String(rec.guid ?? Date.now()), files, guid || undefined, 0,
      replyGuid(rec.threadOriginatorGuid) ?? replyGuid(rec.replyToGuid), rec.service ?? handle?.service)
  }

  /**
   * Keeps exactly one webhook pointing here. Registrations left by an earlier password or a crash (no clean stop)
   * would otherwise post every message twice or fail with 401, and BlueBubbles can lose ours when it is reset.
   */
  async function ensureWebhook(): Promise<void> {
    if (!webhookUrl) return
    const ours = webhookUrl.split('?')[0]
    const existing = await bbApi<{ data?: { id: number; url: string }[] }>('GET', '/api/v1/webhook')
    let found = false
    for (const w of existing.data ?? []) {
      if (w.url.split('?')[0] !== ours) continue
      if (w.url === webhookUrl && !found) { found = true; continue }
      await bbApi('DELETE', `/api/v1/webhook/${w.id}`).catch(() => undefined)
    }
    if (!found) await bbApi('POST', '/api/v1/webhook', { url: webhookUrl, events: ['new-message', 'updated-message'] })
  }

  /**
   * Webhooks are lost while Jarvis restarts (updates, crashes) and occasionally in flight. Ask BlueBubbles for
   * anything newer than the last message handled, up to six hours back, at startup and then every CATCH_UP_MS.
   */
  async function catchUpBlueBubbles(): Promise<void> {
    // A scan left over from before a restart must neither block this connection's scan nor report on its health.
    const gen = generation
    if (!server || catchingUp === gen) return
    catchingUp = gen
    const live = () => !!server && gen === generation
    try {
      const cursor = kvGet<number>(CURSOR)
      if (!cursor) {
        kvSet(CURSOR, Date.now())
        return
      }
      // Include the boundary timestamp (several messages can share a millisecond). Use the full 5-minute
      // overlap on startup, after any failure/outage, after sleep/timer drift, on cursor anomalies (regress,
      // future timestamp, or >5m gap), and periodically every WEBHOOK_CHECK_TICKS (5 minutes) so late-delivered
      // texts with lost webhooks are still caught up; steady-state 15s ticks use a conservative 60s overlap.
      const now = Date.now()
      const cursorAnomaly = cursor > now + 60_000 || cursor < lastObservedBbCursor
      const effectiveCursor = cursor > now + 60_000 ? now : cursor
      const wide = needWideCatchUp || cursorAnomaly || catchUpFailures > 0 || (lastCatchUpAt > 0 && now - lastCatchUpAt > CATCH_UP_MS * 3) || (catchUpTicks > 0 && catchUpTicks % WEBHOOK_CHECK_TICKS === 0)
      const overlap = wide ? CATCH_UP_OVERLAP : CATCH_UP_STEADY_OVERLAP
      const after = Math.max(effectiveCursor - overlap, now - CATCH_UP_MAX_AGE) - 1
      let newest = 0
      let prevTs = 0
      let sawOrderAnomaly = false
      let pages = 0
      for (let offset = 0; ; offset += CATCH_UP_PAGE_LIMIT) {
        const res = await bbApi<{ data?: Record<string, unknown>[] }>('POST', '/api/v1/message/query', { limit: CATCH_UP_PAGE_LIMIT, offset, sort: 'ASC', after, with: ['chat', 'handle', 'attachment'] })
        if (!live()) return
        pages++
        const records = res.data ?? []
        for (const rec of records) {
          handleRecord(rec, 'catch-up')
          if (typeof rec?.dateCreated === 'number') {
            if (prevTs > 0 && rec.dateCreated < prevTs) sawOrderAnomaly = true
            prevTs = rec.dateCreated
            newest = Math.max(newest, rec.dateCreated)
          }
        }
        if (records.length < CATCH_UP_PAGE_LIMIT) break
      }
      // Advance past every examined message, not only answered ones: otherwise messages from
      // other senders (or our own) pin the window and newer messages are never caught up.
      const nextCursor = newest > effectiveCursor ? Math.max(kvGet<number>(CURSOR) ?? 0, newest) : effectiveCursor
      if (cursor > now + 60_000 || newest > effectiveCursor) kvSet(CURSOR, nextCursor)
      lastObservedBbCursor = nextCursor
      needWideCatchUp = sawOrderAnomaly
      lastCatchUpAt = Date.now()
      if (catchUpFailures > 0) privateApiSupported = null
      // Re-register right after an outage (BlueBubbles may have restarted without our webhook), else every few minutes.
      if (catchUpFailures >= 3 || ++catchUpTicks % WEBHOOK_CHECK_TICKS === 0) await ensureWebhook()
      if (!live()) return
      void flushOutbox().catch(err => console.error('[imessage] outbox flush failed', err))
      reportReceipts()
      if (catchUpFailures >= 3) {
        gw.status = { ...gw.status, state: 'running', detail: gw.status.detail.replace(/^BlueBubbles unreachable.*$/, 'BlueBubbles reconnected') }
        onChange()
      }
      catchUpFailures = 0
    } catch (err) {
      if (!live()) return
      needWideCatchUp = true
      console.error('[jarvis] iMessage catch-up failed:', (err as Error).message)
      // A BlueBubbles that stays down silently drops webhooks. Report it so the gateway watchdog restarts us
      // (re-registering the webhook) once it is back.
      if (++catchUpFailures === 3) {
        gw.status = { ...gw.status, state: 'error', detail: `BlueBubbles unreachable: ${(err as Error).message}` }
        onChange()
      }
    } finally {
      if (catchingUp === gen) catchingUp = 0
    }
  }

  async function startBlueBubbles(): Promise<void> {
    const conf = cfg().gateways.imessage
    cachedBbConfig = null
    privateApiSupported = null
    const { url, password } = bbConfig()
    if (!password) throw new Error('Set BLUEBUBBLES_PASSWORD (and BLUEBUBBLES_SERVER_URL if not http://localhost:1234) in Environment.')
    await bbApi('GET', '/api/v1/ping')
    generation++
    server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://localhost')
      if (req.method !== 'POST' || u.pathname !== conf.webhookPath) return void res.writeHead(404).end()
      if (!sameSecret(u.searchParams.get('password'), bbConfig().password)) return void res.writeHead(401).end()
      const parts: Buffer[] = []
      let size = 0
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > 1_048_576) return void req.destroy()
        parts.push(c)
      })
      req.on('end', () => {
        // Decode once at the end: per-chunk decoding splits multi-byte characters (emoji) across chunks.
        const body = Buffer.concat(parts).toString('utf8')
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
        let payload: Record<string, unknown>
        try {
          payload = JSON.parse(body)
        } catch {
          const form = new URLSearchParams(body)
          try {
            payload = JSON.parse(form.get('payload') ?? form.get('data') ?? '{}')
          } catch {
            return
          }
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
        const type = String(payload.type ?? payload.event ?? '')
        if (type && !MESSAGE_EVENTS.has(type)) return
        const data = payload.data
        const rec = (Array.isArray(data) ? data[0] : data && typeof data === 'object' ? data : payload) as Record<string, unknown>
        handleRecord(rec, type)
      })
    })
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject)
      server!.listen(conf.webhookPort, conf.webhookHost, () => { server!.off('error', reject); resolve() })
    })
    // A later socket error must not become an uncaught exception in the main process; the watchdog restarts us.
    server.on('error', (err) => {
      gw.status = { ...gw.status, state: 'error', detail: `Webhook server error: ${err.message}` }
      onChange()
    })
    const host = conf.webhookHost === '0.0.0.0' || conf.webhookHost === '::' ? '127.0.0.1' : conf.webhookHost
    webhookUrl = `http://${host.includes(':') ? `[${host}]` : host}:${conf.webhookPort}${conf.webhookPath}?password=${encodeURIComponent(password)}`
    await ensureWebhook()
    catchUpFailures = 0
    needWideCatchUp = true
    lastCatchUpAt = 0
    void catchUpBlueBubbles()
    catchUpTimer = setInterval(() => void catchUpBlueBubbles(), CATCH_UP_MS)
    catchUpTimer.unref()
    const info = await bbApi<{ data?: { os_version?: string; server_version?: string; private_api?: boolean; helper_connected?: boolean } }>('GET', '/api/v1/server/info').catch(() => ({ data: undefined }))
    cacheServerInfo(info.data)
    gw.status = {
      ...gw.status,
      state: 'running',
      detail: `BlueBubbles ${info.data?.server_version ?? ''} at ${url} · ${ownerPhone() ? `owner only (${ownerPhone()})` : 'owner phone not set'}`
    }
  }

  async function pollChatDb(): Promise<void> {
    if (!db || busy) return
    busy = true
    try {
      const last = kvGet<number>('imessage:lastRowid') ?? 0
      maxRowidStmt ??= db.prepare('SELECT MAX(ROWID) m FROM message')
      const max = (maxRowidStmt.get() as { m: number | null } | undefined)?.m ?? 0
      const regressed = max < last
      if (max === last) {
        if (!pollRecheckOverlap && ++pollIdleTicks % POLL_OVERLAP_TICKS !== 0) return
        pollRecheckOverlap = false
      } else {
        pollIdleTicks = 0
      }
      // Keep a conservative ROWID overlap window (deduped by GUID) so late-committed or out-of-order
      // rows are never skipped, and fall back to scanning from max - overlap if the cursor regressed.
      // Never scan at or below POLL_FLOOR so pre-install/pre-upgrade rows (whose GUIDs were never
      // persisted in SEEN) are never re-delivered.
      const rawFloor = kvGet<number>(POLL_FLOOR) ?? 0
      const base = regressed ? max : last
      const overlapStart = Math.max(0, base - POLL_OVERLAP_ROWS)
      const floor = regressed ? Math.min(rawFloor, overlapStart) : rawFloor
      if (regressed && floor !== rawFloor) kvSet(POLL_FLOOR, floor)
      const scanFrom = Math.max(floor, overlapStart)
      const queryLimit = POLL_LIMIT + POLL_OVERLAP_ROWS
      pollStmt ??= db.prepare(
          `SELECT m.ROWID rowid, m.guid guid, m.thread_originator_guid replyTo, m.reply_to_guid replyToGuid, m.text text, m.attributedBody body, m.service service, h.id handle, c.guid chatGuid
           FROM message m
           LEFT JOIN handle h ON h.ROWID = m.handle_id
           LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
           LEFT JOIN chat c ON c.ROWID = cmj.chat_id
           WHERE m.ROWID > ? AND m.ROWID <= ? AND m.is_from_me = 0 AND m.item_type = 0 AND COALESCE(m.associated_message_type, 0) = 0
           ORDER BY m.ROWID LIMIT ${queryLimit}`
        )
      const rows = pollStmt.all(scanFrom, max) as { rowid: number; guid: string; replyTo: string | null; replyToGuid: string | null; text: string | null; body: Buffer | null; service: string | null; handle: string | null; chatGuid: string | null }[]
      let lastProcessed = base
      let sawIncomplete = false
      try {
        for (const r of rows) {
          const dedupeKey = r.guid || `rowid:${r.rowid}`
          if (seenGuids().has(dedupeKey) || pendingGuids.has(dedupeKey)) {
            if (r.rowid > lastProcessed) lastProcessed = r.rowid
            continue
          }
          const text = (r.text ?? decodeAttributedBody(r.body) ?? '').replace(/￼/g, '').trim()
          if (!r.chatGuid || !r.handle || !text) {
            sawIncomplete = true
            if (r.rowid > lastProcessed) lastProcessed = r.rowid
            continue
          }
          if (!authorizedChat(r.chatGuid, r.handle)) {
            if (r.rowid > lastProcessed) lastProcessed = r.rowid
            continue
          }
          pendingGuids.add(dedupeKey)
          dispatch(r.handle, r.chatGuid, text, r.guid || String(r.rowid), [], dedupeKey, 0, replyGuid(r.replyTo) ?? replyGuid(r.replyToGuid), r.service)
          if (r.rowid > lastProcessed) lastProcessed = r.rowid
        }
        if (sawIncomplete) pollRecheckOverlap = true
        const nextLast = rows.length < queryLimit ? Math.max(lastProcessed, max) : lastProcessed
        if (regressed || nextLast > last) kvSet('imessage:lastRowid', nextLast)
      } catch (err) {
        if (lastProcessed > last) kvSet('imessage:lastRowid', lastProcessed)
        throw err
      }
    } catch (err) {
      gw.status = { ...gw.status, state: 'error', detail: (err as Error).message }
      onChange()
    } finally {
      busy = false
    }
  }

  async function startMessagesApp(): Promise<void> {
    try {
      db = new Database(CHAT_DB, { readonly: true, fileMustExist: true })
    } catch (err) {
      db = null
      throw new Error(`Cannot read ${CHAT_DB}. Grant Jarvis Full Disk Access. (${(err as Error).message})`)
    }
    const max = (db.prepare('SELECT MAX(ROWID) m FROM message').get() as { m: number | null }).m ?? 0
    if (kvGet<number>('imessage:lastRowid') === null) kvSet('imessage:lastRowid', max)
    if (kvGet<number>(POLL_FLOOR) === null) kvSet(POLL_FLOOR, kvGet<number>('imessage:lastRowid') ?? max)
    timer = setInterval(() => void pollChatDb(), Math.max(1000, cfg().gateways.imessage.pollMs))
    gw.status = { ...gw.status, state: 'running', detail: 'Reading Messages directly' }
  }

  const gw: Gateway = {
    name: 'imessage',
    status: { name: 'imessage', enabled: false, state: 'stopped', detail: '', lastMessageAt: null },

    async start() {
      gw.status = { ...gw.status, enabled: true, state: 'starting', detail: 'Connecting…' }
      onChange()
      try {
        if (backend() === 'bluebubbles') await startBlueBubbles()
        else await startMessagesApp()
      } catch (err) {
        await gw.stop()
        gw.status = { ...gw.status, enabled: true, state: 'error', detail: (err as Error).message }
      }
      onChange()
    },

    async stop() {
      flushSeen()
      if (timer) clearInterval(timer)
      timer = null
      if (catchUpTimer) clearInterval(catchUpTimer)
      catchUpTimer = null
      db?.close()
      db = null
      pollStmt = null
      maxRowidStmt = null
      privateApiSupported = null
      if (server) {
        const url = webhookUrl
        server.close()
        // Keep-alive sockets would otherwise keep feeding the closed server for a while.
        server.closeIdleConnections()
        server = null
        if (url) {
          // Short timeouts: a stopped BlueBubbles must not stall shutdown or a gateway restart.
          const existing = await bbApi<{ data?: { id: number; url: string }[] }>('GET', '/api/v1/webhook', undefined, 5000).catch(() => ({ data: [] }))
          for (const w of existing.data?.filter((x) => x.url === url) ?? []) await bbApi('DELETE', `/api/v1/webhook/${w.id}`, undefined, 5000).catch(() => undefined)
        }
      }
      webhookUrl = null
      gw.status = { ...gw.status, enabled: cfg().gateways.imessage.enabled, state: 'stopped', detail: '' }
      onChange()
    },

    replies,
    send: (target, text, literal) => sendText(target, text, undefined, literal)
  }
  return gw
}
