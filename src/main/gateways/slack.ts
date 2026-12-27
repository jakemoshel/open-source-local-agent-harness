import { actionContext, recordSend } from '../action-log'
import { rememberReply, replyConversation } from './reply-routing'
import type { App as SlackApp } from '@slack/bolt'
import { createReadStream } from 'node:fs'
import { cfg } from '../config'
import { readEnvFile } from '../env'
import { handleInbound } from './commands'
import { authorizedSender } from './sender-auth'
import { chunk, DeliveryUncertain, slackIncoming, slackText, replyHash, withRetry, type Gateway, type ReplyTransport } from './types'
import { saveAttachments, type IncomingFile } from './attachments'
import { audit, replyPayload } from '../db'
import { archiveMeeting, readMeetingNotes } from '../meetings'
import { meetingIdFor, slackNoteToMeeting, unwrapSlackEvent, type SlackNoteMessage } from './slack-meetings'

type SlackFile = { name?: string; mimetype?: string; size?: number; url_private_download?: string; url_private?: string }
type SlackMessage = { user?: string; text?: string; channel: string; ts: string; thread_ts?: string; channel_type?: string; bot_id?: string; subtype?: string; files?: SlackFile[] }

/** Subtypes that are still a person writing to Jarvis: a message with a file attached, a thread reply also sent to the channel. */
const USER_SUBTYPES = new Set(['file_share', 'thread_broadcast'])
const START_TIMEOUT_MS = 45_000
const WEB_API_TIMEOUT_MS = 20_000

/**
 * Conservative allow-list of Slack `chat.postMessage` platform errors that cannot succeed on retry
 * without channel, payload, or credential changes. Unknown errors keep retrying.
 */
const PERMANENT_PLATFORM_ERRORS = new Set([
  'channel_not_found',
  'not_in_channel',
  'is_archived',
  'cant_post_to_channel',
  'cannot_reply_message',
  'cannot_find_service',
  'restricted_action',
  'restricted_action_read_only_channel',
  'restricted_action_thread_only_channel',
  'restricted_action_non_threadable_channel',
  'restricted_action_thread_locked',
  'msg_too_long',
  'no_text',
  'too_many_attachments',
  'too_many_contact_cards',
  'invalid_blocks',
  'invalid_blocks_format',
  'blocks_limit_exceeded',
  'markdown_text_conflicts_with_blocks',
  'invalid_arguments',
  'invalid_arg_name',
  'invalid_array_arg',
  'invalid_charset',
  'invalid_form_data',
  'invalid_metadata_format',
  'invalid_metadata_schema',
  'metadata_too_large',
  'metadata_must_be_sent_from_app',
  'not_authed',
  'invalid_auth',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'missing_scope',
  'not_allowed_token_type',
  'ekm_access_denied',
  'access_denied',
  'no_permission',
  'two_factor_setup_required',
  'team_access_not_granted',
  'enterprise_is_restricted',
  'method_deprecated',
  'deprecated_endpoint',
  'not_allowed_for_grid_workspace'
])

/** Conservative allow-list of permanent HTTP 4xx statuses (excludes 408 Request Timeout and 429 Too Many Requests). */
const PERMANENT_HTTP_STATUS = new Set([400, 401, 403, 404, 405, 410, 413, 414, 415, 422])

let slackBoltPromise: Promise<typeof import('@slack/bolt')> | null = null
function loadSlackBolt(): Promise<typeof import('@slack/bolt')> {
  return (slackBoltPromise ??= import('@slack/bolt').catch((err) => {
    slackBoltPromise = null
    throw err
  }))
}

export function createSlack(onChange: () => void): Gateway {
  let app: SlackApp | null = null
  let uploadClient: SlackApp['client'] | null = null
  let startGen = 0
  let botUserId: string | null = null
  // Socket Mode redelivers events after a reconnect; never answer the same message twice.
  const seen = new Set<string>()
  /** True the first time an event key is seen; the set stays bounded. */
  const firstSight = (key: string): boolean => {
    if (seen.has(key)) return false
    seen.add(key)
    if (seen.size > 2000) seen.delete(seen.values().next().value!)
    return true
  }

  const clientWaiters = new Set<() => void>()
  const notifyClientWaiters = (): void => {
    if (!clientWaiters.size) return
    const waiters = [...clientWaiters]
    clientWaiters.clear()
    for (const wake of waiters) wake()
  }

  /** The client of the current connection; a restart mid-run replaces the app, so never hold on to an old one. */
  async function liveClient(timeoutMs = 120_000, forUpload = false): Promise<SlackApp['client']> {
    if (app && gw.status.state === 'running') return forUpload ? (uploadClient ?? app.client) : app.client
    if (!cfg().gateways.slack.enabled && !app) throw new Error('Slack gateway is not connected')
    const until = Date.now() + timeoutMs
    while (!app || gw.status.state !== 'running') {
      const remaining = until - Date.now()
      if (remaining <= 0 || (!cfg().gateways.slack.enabled && !app)) throw new Error('Slack gateway is not connected')
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer)
          clientWaiters.delete(wake)
          resolve()
        }
        const timer = setTimeout(wake, remaining)
        timer.unref?.()
        clientWaiters.add(wake)
      })
    }
    return forUpload ? (uploadClient ?? app.client) : app.client
  }

  /** Retry only the current chunk; acknowledged chunks must never be replayed by deliver(). */
  function sendText(channel: string, thread: string | undefined, text: string, proactive = false, conversationKey?: string, literal = false): Promise<void> {
    return recordSend(`slack:${[channel, thread].filter(Boolean).join(':')}`, text, () => sendTextRaw(channel, thread, text, proactive, conversationKey, literal))
  }

  async function sendTextRaw(channel: string, thread: string | undefined, text: string, proactive = false, conversationKey?: string, literal = false): Promise<void> {
    let sent = 0
    for (const part of (literal ? [text] : chunk(slackText(text), 3500))) {
      try {
        await withRetry(async () => {
          // A reconnect can replace the client between attempts, including mid-message.
          const client = await liveClient(proactive ? 10_000 : 120_000)
          try {
            const sent = await client.chat.postMessage({ channel, thread_ts: thread, text: part, ...(literal ? { mrkdwn: false, link_names: false, unfurl_links: false, unfurl_media: false } : {}) })
            rememberReply(conversationKey, sent?.ts)
          } catch (err) {
            const e = err as {
              code?: string; statusCode?: number; retryAfter?: number
              original?: { code?: string; cause?: { code?: string } }
              data?: { error?: string; response_metadata?: { retryAfter?: number } }
            }
            const code = e?.original?.cause?.code ?? e?.original?.code ?? ''
            const neverConnected = e?.code === 'slack_webapi_request_error' && /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/.test(code)
            // Slack documents possible partial success for internal_error/fatal_error.
            // https://docs.slack.dev/reference/methods/chat.postMessage/#errors
            const rejected = e?.code === 'slack_webapi_rate_limited_error'
              || (e?.code === 'slack_webapi_platform_error' && !!e.data?.error && !/^(internal_error|fatal_error|service_unavailable)$/.test(e.data.error))
              || (e?.code === 'slack_webapi_http_error' && e.statusCode! >= 400 && e.statusCode! < 500)
            if (!neverConnected && !rejected) throw new DeliveryUncertain(`Slack delivery unconfirmed: ${(err as Error)?.message ?? String(err)}`)
            const permanent = (e?.code === 'slack_webapi_platform_error' && !!e.data?.error && PERMANENT_PLATFORM_ERRORS.has(e.data.error))
              || (e?.code === 'slack_webapi_http_error' && typeof e.statusCode === 'number' && PERMANENT_HTTP_STATUS.has(e.statusCode))
            if (permanent) {
              if (err && typeof err === 'object' && Object.isExtensible(err)) (err as { permanent?: boolean }).permanent = true
              else throw Object.assign(new Error((err as Error)?.message ?? String(err), { cause: err }), { permanent: true })
              throw err
            }
            const retryAfter = e.retryAfter ?? e.data?.response_metadata?.retryAfter
            if (retryAfter && Number.isFinite(retryAfter) && retryAfter > 0) {
              const retryAfterMs = retryAfter * 1000
              if (err && typeof err === 'object' && Object.isExtensible(err)) (err as { retryAfterMs?: number }).retryAfterMs = retryAfterMs
              else throw Object.assign(new Error((err as Error)?.message ?? String(err), { cause: err }), { retryAfterMs })
            }
            throw err
          }
        // Before the first acknowledgement, deliver() owns proactive retries. After it,
        // retry here so its whole-message retry cannot duplicate earlier chunks.
        }, proactive ? (sent === 0 ? [] : [5000, 15_000, 30_000, 60_000, 120_000]) : undefined)
      } catch (err) {
        if (sent > 0 && !(err as { noRetry?: boolean })?.noRetry) throw new DeliveryUncertain(`Slack delivery incomplete after ${sent} chunk(s): ${(err as Error)?.message ?? String(err)}`)
        throw err
      }
      sent++
    }
  }

  /** A long reply as a Markdown file upload. Needs the files:write scope on the Slack app. */
  function sendFile(channel: string, thread: string | undefined, path: string, name: string, conversationKey?: string): Promise<void> {
    return recordSend(`slack:${[channel, thread].filter(Boolean).join(':')}`, name, () => sendFileRaw(channel, thread, path, name, conversationKey))
  }

  async function sendFileRaw(channel: string, thread: string | undefined, path: string, name: string, conversationKey?: string): Promise<void> {
    const uploader = await liveClient(30_000, true)
    const result = await uploader.files.uploadV2({ ...(thread ? { channel_id: channel, thread_ts: thread } : { channel_id: channel }), filename: name, title: name, file: createReadStream(path) }) as { files?: { files?: { id?: string; shares?: Record<string, Record<string, { ts?: string }[]>> }[] }[] }
    if (!conversationKey) return
    for (const completion of result.files ?? []) for (const file of completion.files ?? []) {
      // Failure to read routing metadata must never retry an accepted upload.
      const details = file.shares ? file : file.id ? (await liveClient(30_000).then((c) => c.files.info({ file: file.id! })).catch(() => undefined))?.file : undefined
      for (const shares of Object.values(details?.shares ?? {})) for (const post of shares[channel] ?? []) rememberReply(conversationKey, post.ts)
    }
  }

  function replies(target: string): ReplyTransport {
    const [channel, thread] = target.split(':')
    return {
      async reply(text, key, literal, accepted, runId) {
        if (runId) {
          const parts = literal ? [text] : chunk(slackText(text), 3500)
          replyPayload(runId, replyHash(parts), parts.length)
        }
        await actionContext.run(runId ?? actionContext.getStore() ?? '', () => sendText(channel, thread, text, false, key, literal))
        accepted?.()
      },
      async replyFile(path, name, key, accepted) {
        try { await sendFile(channel, thread, path, name, key) }
        catch (err) {
          const e = err as { code?: string; data?: { error?: string } }
          if (e.code !== 'slack_webapi_platform_error' || !e.data?.error ||
              /^(internal_error|fatal_error|service_unavailable)$/.test(e.data.error)) {
            throw new DeliveryUncertain('Slack file upload unconfirmed')
          }
          throw err
        }
        accepted?.()
      }
    }
  }

  const gw: Gateway = {
    replies,
    name: 'slack',
    status: { name: 'slack', enabled: false, state: 'stopped', detail: '', lastMessageAt: null },

    async start() {
      const gen = ++startGen
      const env = readEnvFile()
      const token = env.SLACK_BOT_TOKEN
      const appToken = env.SLACK_APP_TOKEN
      gw.status = { ...gw.status, enabled: true, state: 'starting', detail: 'Connecting…' }
      onChange()
      if (!token || !appToken) {
        gw.status = { ...gw.status, state: 'error', detail: 'Set SLACK_BOT_TOKEN (xoxb-) and SLACK_APP_TOKEN (xapp-) in Env.' }
        notifyClientWaiters()
        onChange()
        return
      }
      let bolt: typeof import('@slack/bolt')
      try {
        bolt = await loadSlackBolt()
      } catch (err) {
        if (gen !== startGen) return
        gw.status = { ...gw.status, state: 'error', detail: err instanceof Error ? err.message : String(err) }
        notifyClientWaiters()
        onChange()
        return
      }
      if (gen !== startGen) return
      const { App, LogLevel, webApi } = bolt
      // The SDK otherwise retries even ambiguous POST failures before we can classify them,
      // and leaves timeout=0 (up to 300s undici headersTimeout) on stalled connections.
      const baseClientOptions = { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true }
      const current = new App({ token, appToken, socketMode: true, ignoreSelf: false, logLevel: LogLevel.ERROR, clientOptions: { ...baseClientOptions, timeout: WEB_API_TIMEOUT_MS } })
      app = current
      // Exempt large files.uploadV2 transfers from the 20s small-call timeout so slow uplinks still succeed.
      uploadClient = webApi?.WebClient
        ? new webApi.WebClient(token, { ...baseClientOptions, logLevel: LogLevel.ERROR, timeout: 0 })
        : current.client

      const handle = async (m: SlackMessage, isMention: boolean) => {
        if (!m || typeof m !== 'object' || typeof m.user !== 'string' || !authorizedSender('slack', m.user)) return
        const files: IncomingFile[] = (Array.isArray(m.files) ? m.files : []).flatMap((f) => {
          const url = f?.url_private_download ?? f?.url_private
          // Files are private to the workspace: the bot token authorizes the download, and only from Slack itself.
          if (typeof url !== 'string' || !/^https:\/\/files\.slack\.com\//.test(url)) return []
          return [{ name: f.name ?? 'file', mime: f.mimetype, bytes: f.size, download: (signal: AbortSignal) => fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal }) }]
        })
        if (m.bot_id || (m.subtype && !USER_SUBTYPES.has(m.subtype)) || (typeof m.text !== 'string' && !files.length) || (!m.text && !files.length) || typeof m.channel !== 'string' || !m.channel || typeof m.ts !== 'string' || !m.ts) return
        const conf = cfg().gateways.slack
        const isDm = m.channel_type === 'im'
        if (!isDm && !isMention && !replyConversation(`slack:${m.channel}`, m.thread_ts)) return
        const raw = m.text ?? ''
        const text = slackIncoming(botUserId ? raw.replaceAll(`<@${botUserId}>`, '') : raw).trim()
        if ((!text && !files.length) || !firstSight(`${m.channel}:${m.ts}`)) return
        const threadTs = conf.replyInThread || m.thread_ts ? (m.thread_ts ?? m.ts) : undefined
        const key = isDm && !m.thread_ts ? `slack:${m.channel}` : `slack:${m.channel}:${m.thread_ts ?? m.ts}`
        gw.status = { ...gw.status, lastMessageAt: Date.now() }
        onChange()
        const replyThread = isDm && !m.thread_ts ? undefined : threadTs
        // Handed over at once with the download in flight: the chat keeps arrival order and STOP is not held behind a file.
        const body = files.length
          ? saveAttachments('slack', files).then((note) => `${text || '(sent a file)'}${note}`, (err) => `${text || '(sent a file)'}\n\n(A file could not be saved: ${(err as Error).message})`)
          : text
        void handleInbound({
          key,
          text: body,
          // STOP/NEW as a file caption must not wait on the file download.
          immediateText: text,
          trigger: 'slack',
          triggerRef: `${m.channel}:${m.ts}`,
          messageId: m.ts,
          replyTo: m.thread_ts,
          provider: conf.provider,
          cwd: conf.cwd,
          ownedReplyTarget: replyThread ? `${m.channel}:${replyThread}` : m.channel,
          ...replies(replyThread ? `${m.channel}:${replyThread}` : m.channel),
          onStart: () => liveClient(5000).then((c) => c.reactions.add({ channel: m.channel, timestamp: m.ts, name: 'eyes' })).then(() => undefined),
          onDone: () => liveClient(5000).then((c) => c.reactions.remove({ channel: m.channel, timestamp: m.ts, name: 'eyes' })).then(() => undefined)
        }).catch((err) => {
          gw.status = { ...gw.status, detail: `Reply failed: ${(err as Error).message}` }
          onChange()
        })
      }

      /** Owner-approved meeting channels archive every post as data, never as commands. */
      const archiveNote = (raw: SlackNoteMessage): void => {
        if (!raw || typeof raw !== 'object' || !cfg().gateways.slack.meetingChannels.includes(raw.channel)) return
        const m = unwrapSlackEvent(raw)
        if (!m) return
        if (!firstSight(`note:${m.channel}:${m.ts}:${raw.subtype === 'message_changed' ? raw.ts : ''}`)) return
        try {
          let existing: { title: string; date: string; summary: string } | null = null
          try { existing = readMeetingNotes(meetingIdFor(m)) } catch { /* first post of this thread */ }
          const input = slackNoteToMeeting(m, existing)
          if (!input) return
          const saved = archiveMeeting(input)
          audit('system', 'meetings', `Archived Slack meeting note ${saved.title} (${saved.day})`, undefined, { id: saved.id, channel: m.channel, ts: m.ts })
          gw.status = { ...gw.status, lastMessageAt: Date.now() }
        } catch (err) {
          gw.status = { ...gw.status, detail: `Meeting note archive failed: ${(err as Error).message}` }
        }
        onChange()
      }

      current.event('app_mention', async ({ event }: { event: unknown }) => {
        if (!event || typeof event !== 'object') return
        if (cfg().gateways.slack.meetingChannels.includes((event as SlackMessage).channel)) return
        await handle(event as unknown as SlackMessage, true)
      })
      current.message(async ({ message }: { message: unknown }) => {
        if (!message || typeof message !== 'object') return
        const m = message as unknown as SlackMessage
        if (cfg().gateways.slack.meetingChannels.includes(m.channel)) return archiveNote(message as SlackNoteMessage)
        await handle(m, false)
      })

      // Socket Mode retries apps.connections.open indefinitely while offline, so start() may never settle. Give up
      // after a while (the watchdog retries) and close a connection that only opens after it was replaced.
      const started = current.start()
      started.then(() => { if (app !== current) void current.stop().catch(() => undefined) }, () => undefined)
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([started, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out connecting to Slack')), START_TIMEOUT_MS) })])
        const auth = await current.client.auth.test()
        if (app !== current) return
        botUserId = (auth.user_id as string) ?? null
        gw.status = { ...gw.status, state: 'running', detail: `Connected as @${auth.user} in ${auth.team}` }
      } catch (err) {
        if (app !== current) return
        gw.status = { ...gw.status, state: 'error', detail: (err as Error).message }
      } finally {
        clearTimeout(timer)
      }
      notifyClientWaiters()
      onChange()
    },

    async stop() {
      startGen++
      const old = app
      app = null
      uploadClient = null
      // A socket that never answers the close must not stall shutdown or the restart.
      if (old) await Promise.race([old.stop().catch(() => undefined), new Promise((r) => setTimeout(r, 10_000).unref())])
      gw.status = { ...gw.status, enabled: cfg().gateways.slack.enabled, state: 'stopped', detail: '' }
      notifyClientWaiters()
      onChange()
    },

    async send(target, text, literal) {
      const [channel, thread] = target.split(':')
      await sendText(channel, thread, text, true, undefined, literal)
    }
  }
  return gw
}
