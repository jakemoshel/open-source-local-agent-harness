import { accountabilityCheckin, accountabilityLoop, closeAccountabilityLoop, configureAccountabilityLoop } from '../accountability'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { cfg, DIRECT_OPS, files, scheduleSchema, validTimezone } from '../config'
import { audit, getRun, kvSet } from '../db'
import type { Schedule } from '@shared/types'
import { authorizedChat, ownerPhone } from '../gateways/sender-auth'
import { fireSchedule, lastFired, scheduleError, upcoming, writesMemory } from '../scheduler'
import { listModels } from '../models'
import { nightlyStatus } from '../nightly-status'
import { ownerDestination } from '../outbound-authority'
import { UsageError } from '../errors'
import { effort, none, op, provider, type Ops } from './define'

function requireOwnerDelivery(schedule: Schedule, runId?: string): void {
  const fallback = cfg().notifications?.imessageTarget
  const target = schedule.deliver ?? (fallback ? { gateway: 'imessage' as const, target: fallback } : undefined)
  if (target && !ownerDestination(target.gateway, target.target)) {
    audit('agent', 'outbound', 'Rejected scheduled delivery to a non-owner target', undefined, { runId, scheduleId: schedule.id })
    throw new UsageError('Agent-configured schedules can deliver automatically only to the owner.')
  }
}

/** Scheduled jobs. */
export const scheduleOps = {
  nightly_status: op({
    description: 'Report this morning’s scheduled memory and backup results from the run database.',
    agent: true,
    input: none,
    handler: (_, ctx) => {
      const run = ctx.runId && getRun(ctx.runId)
      if (!run || run.trigger !== 'schedule' || run.triggerRef !== 'nightly-summary') throw new UsageError('Only the nightly summary schedule can request this status')
      return nightlyStatus(run.createdAt, ctx.signal)
    }
  }),
  scheduled_message: op({
    description: 'Execute a registered reminder or accountability tick without a model. Used by the scheduler.',
    agent: true,
    input: z.object({ id: z.string(), error: z.string().optional() }),
    handler: ({ id, error }) => {
      if (error) throw new UsageError(error)
      const s = files.schedules.value.schedules.find(s => s.id === id)
      if (!s) return 'NO_DIGEST'
      if (s.kind === 'reminder') return s.prompt
      if (s.kind === 'loop') return accountabilityCheckin(s)
      throw new UsageError('This job is not a reminder or accountability loop')
    }
  }),
  schedules_list: op({
    description: 'List jobs with their outcome, expiry and next fire times. Disabled jobs are retained as history.',
    agent: true,
    input: none,
    handler: () => files.schedules.value.schedules.map((s) => ({ ...s, outcomeNote: s.outcomeNote ?? `${s.name}; ${s.loop ? `ends ${s.loop.endsAt}` : s.expiresAt ? `expires ${s.expiresAt}` : s.runAt ? `once at ${s.runAt}` : 'until stopped'}`, ...(s.kind === 'loop' && accountabilityLoop()?.id === s.id ? { loopState: accountabilityLoop() } : {}), next: s.enabled ? upcoming(s) : [], lastFiredAt: lastFired(s.id), cronError: scheduleError(s) }))
  }),

  schedules_upsert: op({
    description: 'Create or update a scheduled job. Pass id and changed fields to edit. Use cron for recurring jobs or runAt (ISO 8601 with offset) for one-offs. A reminder sends prompt as-is. See schedules_list.',
    agent: true,
    input: scheduleSchema.partial().extend({
      // Zod applies defaults even inside partial schemas; updates must not inject them.
      cron: scheduleSchema.shape.cron.removeDefault().optional(), prompt: scheduleSchema.shape.prompt.removeDefault().optional(),
      enabled: scheduleSchema.shape.enabled.removeDefault().optional(),
      provider: provider.nullable().optional(), model: z.string().trim().min(1).nullable().optional(), effort: effort.nullable().optional(),
      timezone: z.string().nullable().optional(), cwd: z.string().nullable().optional(), deliver: scheduleSchema.shape.deliver.nullable(), runAt: z.string().nullable().optional()
    }),
    handler: async (input, ctx) => {
      const s = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as typeof input
      const cleared = Object.keys(s).filter((k) => s[k as keyof typeof s] === null)
      const list = files.schedules.value.schedules
      const id = s.id ?? randomUUID().slice(0, 8)
      const snapshot = JSON.stringify(list)
      const prev = list.find((x) => x.id === id)
      const merged: Record<string, unknown> = { ...prev, ...s, id }
      for (const k of cleared) delete merged[k]
      if (!prev && merged.kind === 'reminder' && s.deliver === undefined && ctx.actor === 'agent' && ctx.runId) {
        const run = getRun(ctx.runId)
        const target = run?.triggerRef?.split(':')[0]
        const phone = ownerPhone()
        if (run?.trigger === 'imessage' && target && phone && authorizedChat(target, phone)) {
          merged.deliver = { gateway: 'imessage', target }
        }
      }
      // A one-off disarms itself after firing; moving it to a new time ("remind me again at 5") re-arms it.
      // Imported jobs waiting for the Hermes cutover stay off.
      if (s.runAt && prev && prev.runAt !== s.runAt && s.enabled === undefined && !prev.pendingEnable) merged.enabled = true
      // A model from the other provider would fail at run time; drop it when the agent changes.
      if (s.provider !== undefined && prev?.provider !== merged.provider && s.model === undefined) { delete merged.model; if (s.effort === undefined) delete merged.effort }
      // Model IDs and effort vocabularies belong to a provider, not a future global default.
      if (!merged.provider && (merged.model || merged.effort)) merged.provider = cfg().defaultProvider
      if (merged.kind === 'watch' && !merged.cron && !merged.runAt) merged.cron = '0 * * * *'
      const next = scheduleSchema.parse(merged)
      if (ctx.actor === 'agent' && next.enabled) requireOwnerDelivery(next, ctx.runId)
      // An enabled job with an empty prompt is refused by startRun at every fire; catch it here instead.
      if (next.enabled && !next.op && next.kind !== 'loop' && !next.prompt.trim()) throw new UsageError('Set a prompt (or op) for the schedule to run')
      const err = scheduleError(next)
      if (err) throw new UsageError(next.runAt ? err : `Invalid cron: ${err}`)
      // Only a new time must be in the future: pausing or renaming a fired one-off resends its old runAt unchanged.
      if (s.runAt && s.runAt !== prev?.runAt && Date.parse(s.runAt) < Date.now() - 60_000) throw new UsageError(`runAt ${s.runAt} is in the past`)
      if (next.timezone && !validTimezone(next.timezone)) throw new UsageError(`Unknown timezone "${next.timezone}" — use an IANA name like America/New_York`)
      if (next.op && !DIRECT_OPS.has(next.op)) throw new UsageError(`op jobs may only run: ${[...DIRECT_OPS].join(', ')}. Use a prompt instead.`)
      if (next.kind === 'watch' && (!next.condition || next.runAt || next.op)) throw new UsageError('A watch needs condition and cron, without runAt or op')
      if (next.condition && next.kind !== 'watch') throw new UsageError('condition belongs to a watch')
      if (next.kind === 'reminder' && (!next.runAt || next.op)) throw new UsageError('A reminder needs runAt and literal prompt, without op')
      if (next.kind === 'loop' && (next.runAt || next.op || !next.loop)) throw new UsageError('A loop needs loop window/cadence, without runAt or op')
      if (next.expiresAt && s.expiresAt && Date.parse(next.expiresAt) <= Date.now()) throw new UsageError('expiresAt must be in the future')
      if (next.loop && next.kind !== 'loop') throw new UsageError('loop settings belong to kind:loop')
      if (next.effort && !next.op && !['reminder', 'loop'].includes(next.kind ?? '')) {
        const { models, live } = await listModels(next.provider ?? cfg().defaultProvider)
        const model = next.model ? models.find((m) => m.id === next.model) : undefined
        const supported = model ? model.efforts : [...new Set(models.flatMap((m) => m.efforts))]
        if (live && supported.length && !supported.includes(next.effort)) throw new UsageError(`${next.model ?? 'The default model'} does not support effort "${next.effort}". Supported: ${supported.join(', ')}`)
      }
      if (JSON.stringify(files.schedules.value.schedules) !== snapshot) throw new UsageError('Schedules changed while checking the model; reload and retry this edit')
      if (next.kind === 'loop' && next.enabled) configureAccountabilityLoop(next)
      if (next.kind === 'watch' && (JSON.stringify(prev?.condition) !== JSON.stringify(next.condition) || (prev?.enabled === false && next.enabled))) kvSet(`schedule:watch:${id}`, null)
      files.schedules.write({ schedules: prev ? list.map((x) => (x.id === id ? next : x)) : [...list, next] })
      audit(ctx.actor, 'schedules', `${prev ? 'Updated' : 'Created'} schedule "${next.name}"`, prev ?? null, next)
      if (prev?.kind === 'loop' && !next.enabled) closeAccountabilityLoop('disabled', id)
      return next
    }
  }),

  schedules_delete: op({
    description: 'Delete a scheduled job.',
    agent: true,
    input: z.object({ id: z.string() }),
    handler: ({ id }, ctx) => {
      const list = files.schedules.value.schedules
      const prev = list.find((x) => x.id === id)
      if (!prev) throw new UsageError('Schedule not found')
      files.schedules.write({ schedules: list.filter((x) => x.id !== id) })
      kvSet(`schedule:pending:${id}`, null)
      kvSet(`schedule:watch:${id}`, null)
      if (prev.kind === 'loop') closeAccountabilityLoop('deleted', id)
      audit(ctx.actor, 'schedules', `Deleted schedule "${prev.name}"`, prev, null)
      return { deleted: id }
    }
  }),

  schedules_run_now: op({
    description: 'Request a scheduled job now. Memory writers return queued:true and scheduleId without holding the chat; they start after the preceding writer. Other jobs return runId.',
    agent: true,
    input: z.object({ id: z.string() }),
    handler: async ({ id }, ctx) => {
      const s = files.schedules.value.schedules.find((x) => x.id === id)
      if (!s) throw new UsageError('Schedule not found')
      if (ctx.actor === 'agent') requireOwnerDelivery(s, ctx.runId)
      if (writesMemory(s)) {
        // The requesting foreground run may hold the only slot the earlier memory writer needs.
        void fireSchedule(s, { manual: true }).catch(err => audit(ctx.actor, 'schedule', `Requested schedule ${s.name} did not start: ${String(err)}`))
        return { queued: true, scheduleId: s.id }
      }
      return { runId: await fireSchedule(s, { manual: true }) }
    }
  })
} satisfies Ops
