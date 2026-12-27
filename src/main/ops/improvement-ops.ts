import { assessmentSchema } from '@shared/rsi'
import { assessScope } from '../rsi'
import { rsiStatistics } from '../rsi-metrics'
import { z } from 'zod'
import { audit } from '../db'
import { listFaults, recordFault, updateFault } from '../faults'
import { listImprovement, noteLesson, readImprovement } from '../improvement'
import { selfRepairStatus } from '../late-bound'
import { UsageError } from '../errors'
import { none, op, type Ops } from './define'

/** Self-improvement: measurements, the fault ledger and lessons. */
export const improvementOps = {
  rsi_statistics: op({
    description: 'Measured task, review, repair, build and retrieval outcomes grouped by installed commit. Compare samples, durations, tool errors and corrections to choose useful improvements.',
    agent: true, input: z.object({ days: z.number().int().positive().default(14) }),
    handler: ({ days }) => rsiStatistics(days)
  }),

  faults_list: op({
    description: 'Harness faults: crashes and errors in Jarvis itself, deduplicated by fingerprint, with class (code/env/unknown), counts and status.',
    agent: true,
    input: z.object({ status: z.enum(['open', 'repairing', 'shipped', 'failed', 'ignored']).optional(), cls: z.enum(['code', 'env', 'unknown']).optional(), limit: z.number().int().min(1).max(200).optional() }),
    handler: (args) => {
      return listFaults(args).map(({ sample, ...f }) => ({ ...f, sample: sample.slice(0, 800) }))
    }
  }),

  faults_set_status: op({
    description: 'Mark a harness fault ignored (not a bug, or accepted) or reopen it.',
    agent: true,
    input: z.object({ fingerprint: z.string().min(1), status: z.enum(['open', 'ignored']), note: z.string().max(500).optional() }),
    handler: ({ fingerprint, status, note }, ctx) => {
      // Reopening grants a fresh attempt budget; otherwise a fault that exhausted maxAttempts is open but never due.
      const fault = updateFault(fingerprint, { status, nextAttemptAt: 0, ...(status === 'open' ? { attempts: 0 } : {}), ...(note ? { note } : {}) })
      if (!fault) throw new UsageError(`No fault ${fingerprint}`)
      audit(ctx.actor, 'faults', `Marked fault ${fingerprint} ${status}`)
      return fault
    }
  }),

  self_repair_status: op({
    description: 'Whether self-repair is running and why not: enabled state, current job, repairs started today against the daily cap, the next due fault and the discovery schedule with its last outcome.',
    agent: true, input: none,
    handler: () => {
      return selfRepairStatus()
    }
  }),

  harness_report_defect: op({
    description: 'Report a defect in Jarvis itself (a harness operation that crashed, returned wrong data or forced a workaround) to the fault ledger. Classify implementation size with assessment: files, components, estimatedMinutes, reason, validation and priority. Local one-off fixes are small; multi-component changes are large. Not for agent mistakes or outside outages.',
    agent: true,
    input: z.object({ title: z.string().min(8).max(200), details: z.string().min(1).max(4000), runId: z.string().optional(), assessment: assessmentSchema }),
    handler: ({ title, details, runId, assessment }, ctx) => {
      const fault = recordFault({ source: 'reflection', error: { name: 'Defect', message: title }, assessment: assessScope(assessment), context: `${details}${runId ? `\nEvidence run: ${runId}` : ''}${ctx.runId ? `\nReported by run: ${ctx.runId}` : ''}` })
      if (!fault) throw new Error('Could not record the defect')
      audit(ctx.actor, 'faults', `Reported harness defect ${fault.fingerprint}: ${title}`)
      return { fingerprint: fault.fingerprint, count: fault.count, status: fault.status }
    }
  }),

  improvement_list: op({
    description: 'List self-improvement memory files. Area "harness": lessons and fault pages about Jarvis’s own code; area "skills": lessons behind skill changes.',
    agent: true,
    input: z.object({ area: z.enum(['harness', 'skills']) }),
    handler: ({ area }) => listImprovement(area)
  }),

  improvement_read: op({
    description: 'Read a self-improvement memory file (default LESSONS.md; fault pages are faults/<fingerprint>.md).',
    agent: true,
    input: z.object({ area: z.enum(['harness', 'skills']), file: z.string().max(100).optional() }),
    handler: ({ area, file }) => readImprovement(area, file) || '(empty)'
  }),

  improvement_note: op({
    description: 'Append a dated lesson to self-improvement memory: area "skills" for why a skill or procedure changed, "harness" for how Jarvis itself behaves or broke. Keep it to one or two sentences.',
    agent: true,
    input: z.object({ area: z.enum(['harness', 'skills']), title: z.string().min(4).max(120), text: z.string().min(1).max(2000) }),
    handler: ({ area, title, text }, ctx) => {
      const result = noteLesson(area, title, text)
      audit(ctx.actor, 'memory', `Self-improvement lesson (${area}): ${title}`)
      return result
    }
  })
} satisfies Ops
