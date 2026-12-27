import { kvGet, kvSet } from '../db'

type Route = { id: string; key: string; at: number }
const RETENTION_MS = 30 * 86400_000
const MAX_ROUTES = 2000
const scope = (key: string) => key.startsWith('slack:') ? key.split('#')[0].split(':').slice(0, 2).join(':') : key.replace(/#[a-z0-9]+$/, '')
const within = (chat: string, key: string) => key === chat || key.startsWith(`${chat}#`) || (chat.startsWith('slack:') && key.startsWith(`${chat}:`))
const messageId = (value: unknown): string | null => typeof value === 'string' && value.length > 0 && value.length <= 500 ? value.replace(/^p:\d+\//, '') : null

/** Keep identifiers and provenance, never message contents; the native chat scopes every lookup. */
export function rememberReply(key: string | undefined, value: unknown): void {
  const id = messageId(value)
  if (!key || !/^(?:imessage|slack):/.test(key) || !id) return
  const storage = `chat:reply-routes:${scope(key)}`
  const now = Date.now()
  try {
    const routes = kvGet<Route[]>(storage) ?? []
    kvSet(storage, [...routes.filter(r => r.id !== id && r.at > now - RETENTION_MS), { id, key, at: now }].slice(-MAX_ROUTES))
  } catch (error) { console.error('Could not save reply routing:', (error as Error).message) }
}

export function replyConversation(chat: string, value: unknown): string | undefined {
  const id = messageId(value)
  if (!id) return undefined
  const root = scope(chat)
  const route = kvGet<Route[]>(`chat:reply-routes:${root}`)?.find(r => r.id === id && r.at > Date.now() - RETENTION_MS)
  return route && within(root, route.key) ? route.key : undefined
}
