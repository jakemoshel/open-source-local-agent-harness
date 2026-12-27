import { actionContext } from './action-log'
import { createHash } from 'node:crypto'
import { audit, getRun, kvGet, kvSet } from './db'
import { UsageError } from './errors'
import { authorizedChat, authorizedSender } from './gateways/sender-auth'

type Gateway = 'imessage' | 'slack'
interface Envelope { gateway: Gateway; target: string; text: string }
interface Request extends Envelope { reviewed?: boolean; expires: number; state: 'waiting' | 'sending' | 'sent' }
type Deliver = (gateway: Gateway, target: string, text: string) => Promise<void>

const ttl = 30 * 60_000
const keyFor = (id: string) => 'outbound:request:' + id
const token = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 24)

export function ownerDestination(gateway: Gateway, target: string): boolean {
  if (gateway === 'slack') return authorizedSender(gateway, target)
  const match = /^(?:iMessage|SMS|RCS|any);-;([^;]+)$/.exec(target)
  return match ? authorizedChat(target, match[1]) : authorizedSender(gateway, target)
}

function workflow(runId: string): string {
  const seen = new Set<string>()
  let id = runId
  while (!seen.has(id)) {
    seen.add(id)
    const parent = /^recovered:(.+)$/.exec(getRun(id)?.triggerRef ?? '')?.[1]
    if (!parent) return id
    id = parent
  }
  return runId
}

export function stageThirdPartySend(envelope: Envelope, runId: string) {
  if (!envelope.text.trim() || !envelope.target.trim() || envelope.text.length > 3500 || envelope.target.length > 256 || /[\r\n]/.test(envelope.target)) {
    audit('agent', 'outbound', 'Rejected unsupported third-party message size or target', undefined, { runId })
    throw new UsageError('Third-party approval requires a single target and a message of at most 3500 characters.')
  }
  const id = token(['draft', workflow(runId), envelope.gateway, envelope.target, envelope.text])
  const key = keyFor(id)
  const existing = kvGet<Request>(key)
  if (existing?.state === 'sent') return { approvalRequired: false, sent: true, requestId: id }
  if (existing?.state === 'sending') throw new UsageError('That delivery may already have succeeded. Check the conversation before sending again.')
  if (!existing || existing.expires <= Date.now()) kvSet(key, { ...envelope, expires: Date.now() + ttl, state: 'waiting' })
  audit('agent', 'outbound', 'Third-party send held for owner authorization', undefined, { requestId: id, runId })
  return { approvalRequired: true, sent: false, requestId: id, gateway: envelope.gateway, target: envelope.target, text: envelope.text,
    instruction: `Ask the owner to use /send-preview ${id} in their one-to-one iMessage to see the exact stored message and approval command.` }
}

async function sendOnce(id: string, pending: Request, deliver: Deliver) {
  const key = keyFor(id)
  // Record intent before entering the provider. An interrupted send is never retried automatically.
  kvSet(key, { ...pending, state: 'sending' })
  audit('user', 'outbound', 'Owner authorized a third-party send', undefined, { requestId: id, gateway: pending.gateway })
  try {
    await actionContext.run(id, () => deliver(pending.gateway, pending.target, pending.text))
  } catch {
    audit('system', 'outbound', 'Third-party delivery outcome uncertain', undefined, { requestId: id })
    return 'Delivery could not be confirmed. Check the recipient chat before sending again.'
  }
  kvSet(key, { ...pending, state: 'sent' })
  audit('system', 'outbound', 'Authorized third-party message delivered', undefined, { requestId: id })
  return 'Sent.'
}

export const isOwnerSendCommand = (text: string) => /^\/send(?:-confirm|-preview)?(?:\s|$)/i.test(text)

export async function handleOwnerSend(text: string, chat: string, messageId: string | undefined, deliver: Deliver): Promise<string | null> {
  if (!isOwnerSendCommand(text)) return null
  if (!chat.startsWith('imessage:') || !authorizedChat(chat.slice('imessage:'.length), chat.split(';').at(-1))) {
    audit('user', 'outbound', 'Send command denied outside the owner iMessage chat')
    return 'Use this command in your one-to-one iMessage with Jarvis.'
  }
  const preview = /^\/send-preview\s+([a-f0-9]{24})$/i.exec(text)
  const confirmation = /^\/send-confirm\s+([a-f0-9]{24})$/i.exec(text)
  const direct = /^\/send[ \t]+(imessage|slack)[ \t]+(\S+)[ \t]*\r?\n([\s\S]+)$/i.exec(text)
  if (!preview && !confirmation && !direct) return 'Use /send-preview <ID>, /send-confirm <ID>, or /send <imessage|slack> <address> followed by the exact message on the next line.'
  if (direct && (!messageId || direct[2].length > 256 || direct[3].length > 3500 || !direct[3].trim())) {
    audit('user', 'outbound', 'Rejected send command missing a delivery identifier or outside supported limits')
    return 'Use a new iMessage with one address and a message of at most 3500 characters.'
  }
  const id = (preview ?? confirmation)?.[1].toLowerCase() ?? token(['direct', chat, messageId])
  const previous = kvGet<Request>(keyFor(id))
  if (previous?.state === 'sent') return 'Already sent.'
  if (previous?.state === 'sending') return 'Delivery may already have succeeded. Check the recipient chat before sending again.'
  if ((preview || confirmation) && (!previous || previous.expires <= Date.now())) {
    audit('user', 'outbound', 'Rejected missing or expired third-party approval', undefined, { requestId: id })
    return 'Send request not found or expired. Ask Jarvis to prepare it again.'
  }
  if (preview && previous) {
    kvSet(keyFor(id), { ...previous, reviewed: true })
    return `Send to ${previous.target} via ${previous.gateway}:\n\n${previous.text}\n\nTo approve this exact message: /send-confirm ${id}`
  }
  if (confirmation && !previous?.reviewed) {
    audit('user', 'outbound', 'Rejected confirmation before owner preview', undefined, { requestId: id })
    return `Review the stored message first with /send-preview ${id}.`
  }
  const pending = previous ?? { gateway: direct![1].toLowerCase() as Gateway, target: direct![2], text: direct![3], expires: Date.now() + ttl, state: 'waiting' }
  return sendOnce(id, pending, deliver)
}
