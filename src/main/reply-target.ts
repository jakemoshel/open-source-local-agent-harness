import type { Run } from '@shared/types'
import { normalizedPhone } from './gateways/sender-auth'

export function replyTarget(run: Pick<Run, 'trigger' | 'conversationKey'>): { gateway: 'slack' | 'imessage'; target: string } | null {
  // A thread started with NEW ("imessage:<chat>#<id>") replies to the same chat.
  const key = (run.conversationKey ?? '').replace(/#[a-z0-9]+$/, '')
  if (run.trigger === 'slack' && key.startsWith('slack:')) {
    const [, channel, maybeThread] = key.split(':')
    const thread = /^\d+\.\d+$/.test(maybeThread ?? '') ? maybeThread : undefined
    return channel ? { gateway: 'slack', target: thread ? `${channel}:${thread}` : channel } : null
  }
  if (run.trigger === 'imessage' && key.startsWith('imessage:')) {
    const chatId = key.slice('imessage:'.length).split(':')[0]
    return chatId ? { gateway: 'imessage', target: chatId } : null
  }
  return null
}

/** True when an agent's manual iMessage would duplicate the final reply to this turn. */
export function isCurrentAutoReplyTarget(run: Pick<Run, 'trigger' | 'conversationKey'>, gateway: 'slack' | 'imessage', target: string): boolean {
  if (gateway !== 'imessage' || run.trigger !== 'imessage') return false
  const reply = replyTarget(run)
  if (!reply || reply.gateway !== 'imessage') return false
  if (reply.target === target) return true
  const identity = (value: string): string | null => {
    const direct = /^(?:any|iMessage|SMS|RCS);-;([^;]+)$/.exec(value)?.[1] ?? value
    return normalizedPhone(direct) ?? (/^[^\s@]+@[^\s@]+$/.test(direct) ? direct.toLowerCase() : null)
  }
  const expected = identity(reply.target)
  return expected !== null && expected === identity(target)
}
