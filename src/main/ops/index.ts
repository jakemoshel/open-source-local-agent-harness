import { actionContext, recordAction } from '../action-log'
import type { OpInfo } from '@shared/types'
import type { z } from 'zod'
import { recordFault } from '../faults'
import { harnessOpAllowed } from '../run-kinds'
import { riskyAfterUntrusted } from '../provenance'
import { audit } from '../db'
import { runKind } from '../runs'
import { UsageError } from '../errors'
import type { Op, OpContext } from './define'
import { runOps } from './run-ops'
import { scheduleOps } from './schedule-ops'
import { settingsOps } from './settings-ops'
import { knowledgeOps } from './knowledge-ops'
import { systemOps } from './system-ops'
import { improvementOps } from './improvement-ops'
import { desktopOps } from './desktop-ops'

/** Every harness operation: the app's UI, agents (harness_call), the phone and the Codex socket all go through invoke(). */
export const ops = { ...runOps, ...scheduleOps, ...settingsOps, ...knowledgeOps, ...systemOps, ...improvementOps, ...desktopOps }

const contextWrites = new Set(['context_upsert', 'context_snapshot', 'context_commit'])

export async function invoke(name: string, args: unknown, ctx: OpContext): Promise<unknown> {
  // Own keys only: "constructor" or "toString" must not resolve to an Object.prototype member.
  const o = Object.hasOwn(ops, name) ? (ops as Record<string, Op<z.ZodType>>)[name] : undefined
  const refuse = (message: string): never => {
    recordAction('refusal', name, 'refused', message, ctx.runId)
    throw new Error(message)
  }
  if (!o) throw new Error(`Unknown op: ${name}. Use harness_ops to find the operation name.`)
  if (ctx.actor === 'agent' && !o.agent) refuse(`${name} is not available to agents. Use harness_ops to find an agent operation, or ask the owner to take the action in Jarvis.`)
  if (ctx.actor === 'agent' && ctx.runId && !harnessOpAllowed(runKind(ctx.runId), name)) refuse('This operation is outside the background run’s allowed operations. Use harness_ops to find an available operation.')
  if (ctx.actor === 'agent' && contextWrites.has(name) && (!ctx.runId || runKind(ctx.runId) !== 'memory')) refuse('Durable memory is maintained by the background reconciler; answering runs cannot write it. Use context_read to inspect existing records.')
  const untrusted = ctx.actor === 'agent' ? riskyAfterUntrusted(ctx.runId, name) : []
  if (untrusted.length) {
    audit('agent', 'outbound', `Blocked ${name} after untrusted input`, undefined, { runId: ctx.runId, sources: untrusted })
    throw new UsageError('This action needs a fresh, explicit owner request because this run read untrusted inputs.')
  }
  const parsed = o.input.parse(args ?? {})
  try {
    const result = await actionContext.run(ctx.runId ?? actionContext.getStore() ?? '', () => o.handler(parsed, ctx))
    recordAction('tool_call', name, 'succeeded', null, ctx.runId)
    return result
  } catch (err) {
    recordAction('tool_call', name, 'failed', (err as Error)?.name ?? 'Error', ctx.runId)
    // Argument errors were rejected above, and a UsageError is the caller's mistake. Anything else a handler throws is a harness fault.
    if (!(err instanceof UsageError)) recordFault({ source: `op:${name}`, error: err, context: `actor ${ctx.actor}${ctx.runId ? `, run ${ctx.runId}` : ''}` })
    throw err
  }
}

export function opInfos(): OpInfo[] {
  return Object.entries(ops).map(([name, o]) => ({ name, description: o.description, agent: o.agent }))
}
