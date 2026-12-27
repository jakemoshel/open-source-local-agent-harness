import { chatDefault } from '../chat-defaults'
import { normalizeLoginCode } from '../provider-login'
import { z } from 'zod'
import type { Run } from '@shared/types'
import { cfg, configSchema, files } from '../config'
import { audit, deleteConversation, listActiveRunSummaries, listConversations, getEvent, getRun, listApprovals, listEvents, listEventsMany, listRecentRunSummaries, listRuns, runStats, runTimings, kvSet } from '../db'
import { interpretChat, selectGatewayThread } from '../gateways/commands'
import { paths } from '../paths'
import { activeRunIds, cancelRun, instantReply, sendMessage, stageUserReply, startRun, steerRun, waitForRun } from '../runs'
import { chatModel, parseModelCommand } from '../model-commands'
import { concurrencyTracker } from '../concurrency-tracker'
import { listModels, planModelChange } from '../models'
import { markExplicitReset } from '../context'
import { UsageError } from '../errors'
import { effort, none, op, provider, type Ops } from './define'

/** A sub-run's answer as its parent sees it: long results are cut so one worker cannot flood the parent's context. */
const SUBRUN_RESULT_CHARS = 6000
const BATCH_RESULT_CHARS = 16_000
type Done = Awaited<ReturnType<typeof waitForRun>>
function brief(d: Done, max: number) {
  const text = d.result ?? ''
  const cut = text.length > max
  return { id: d.id, status: d.status, result: cut ? `${text.slice(0, max)}\n… [${text.length - max} more chars: runs_get {id: "${d.id}", events: false}]` : d.result, error: d.error?.slice(0, 2000) ?? null, ...(cut ? { truncated: true } : {}) }
}
function briefAll(done: Done[]) {
  const each = Math.max(1500, Math.min(SUBRUN_RESULT_CHARS, Math.floor(BATCH_RESULT_CHARS / Math.max(1, done.length))))
  return done.map((d) => brief(d, each))
}

/** Waits for every run, rejecting after timeoutMs; the timer is always cleared so finished waits leave nothing behind. */
async function waitAll(ids: string[], timeoutMs: number | undefined, label: string, callerRunId?: string): Promise<Done[]> {
  // A run waiting on itself or an ancestor would only end at its own time limit.
  for (let id = callerRunId, depth = 0; id && depth < 10; depth++) {
    if (ids.includes(id)) throw new UsageError(`Run ${id} is this run or one of its parents; it cannot be waited on from here`)
    id = getRun(id)?.parentRunId ?? undefined
  }
  const all = Promise.all(ids.map((id) => waitForRun(id)))
  if (!timeoutMs) return all
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([all, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs) })])
  } finally { clearTimeout(timer) }
}

/** Runs, chats, models and approvals. */
export const runOps = {
  send_to_user: op({
    description: 'Stage one finished response for the current interactive Jarvis conversation. Delivery happens when the turn succeeds. Use optional choices for a numbered list. This tool cannot choose another recipient.',
    agent: true,
    input: z.strictObject({
      text: z.string().trim().min(1).max(50_000).refine(text => text !== 'NO_DIGEST'),
      choices: z.array(z.string().trim().min(1).max(100).regex(/^[^\r\n]+$/)).min(2).max(6).optional()
    }),
    handler: ({ text, choices }, ctx) => {
      const message = choices ? text + '\n\n' + choices.map((choice, index) => `${index + 1}. ${choice}`).join('\n') : text
      stageUserReply(ctx.runId, message)
      return { staged: true, deliverOn: 'successful completion' }
    }
  }),
  app_info: op({
    description: 'Harness paths, versions and currently active runs.',
    agent: true,
    input: none,
    handler: () => ({ home: paths.home, files: paths, activeRuns: activeRunIds(), node: process.versions.node, electron: process.versions.electron })
  }),

  runs_timings: op({
    description: 'Read the last seven days of run latency p50/p95 and sample counts by trigger, path and warm/cold state. Missing phases have no measurement.',
    agent: true,
    input: none,
    handler: () => runTimings()
  }),

  runs_list: op({
    description: 'List recent runs, newest first. Filter by status, trigger or text.',
    agent: true,
    input: z.object({
      status: z.enum(['queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled']).optional(),
      trigger: z.string().optional(),
      q: z.string().optional(),
      conversationKey: z.string().optional(),
      parentRunId: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional(),
      before: z.number().optional(),
      beforeId: z.string().optional()
    }),
    handler: (a) => listRuns(a)
  }),

  runs_active_summary: op({
    description: 'Compact summary of active runs (awaiting approval, running, queued) for the Quick Panel.',
    agent: false,
    input: z.object({ limit: z.number().int().min(1).max(200).optional() }),
    handler: ({ limit }) => listActiveRunSummaries(limit ?? 150)
  }),

  runs_recent_summary: op({
    description: 'Compact summary of recent runs for the Quick Panel Recent tab.',
    agent: false,
    input: z.object({ limit: z.number().int().min(1).max(200).optional() }),
    handler: ({ limit }) => listRecentRunSummaries(limit ?? 30)
  }),

  runs_get: op({
    description: 'Get one run with its event log.',
    agent: true,
    input: z.object({ id: z.string(), events: z.boolean().optional() }),
    handler: ({ id, events }) => {
      const run = getRun(id)
      if (!run) throw new UsageError('Run not found')
      return events === false ? run : { ...run, events: listEvents(id) }
    }
  }),

  conversations_list: op({
    description: 'Conversations (chat threads from the app, Slack, iMessage and persistent schedules), newest first.',
    agent: true,
    input: z.object({ limit: z.number().int().min(1).max(500).optional(), q: z.string().optional() }),
    handler: ({ limit, q }) => listConversations(limit, q)
  }),

  chat_model_get: op({
    description: 'Saved model choice for this chat, or the current default provider if no override is set.',
    agent: false,
    input: z.object({ key: z.string() }),
    handler: ({ key }) => chatModel(key) ?? chatDefault(cfg())
  }),

  conversation_reset: op({
    description: 'Forget the agent session behind a conversation so the next message starts fresh.',
    agent: true,
    input: z.object({ key: z.string() }),
    handler: ({ key }) => {
      deleteConversation(key)
      kvSet(`chat:model:${key}`, null)
      markExplicitReset(key)
      return { reset: key }
    }
  }),

  runs_events_many: op({
    description: 'Events for several runs.',
    agent: false,
    input: z.object({ ids: z.array(z.string()).max(500), compact: z.boolean().optional() }),
    handler: ({ ids, compact }) => (compact ? listEventsMany(ids, { compact: true }) : listEventsMany(ids))
  }),

  runs_event_get: op({
    description: 'Single event for a run by sequence number.',
    agent: false,
    input: z.object({ id: z.string(), seq: z.number().int().min(1) }),
    handler: ({ id, seq }) => getEvent(id, seq)
  }),

  runs_events: op({
    description: 'Events for a run after a sequence number.',
    agent: false,
    input: z.object({ id: z.string(), afterSeq: z.number().optional() }),
    handler: ({ id, afterSeq }) => listEvents(id, afterSeq ?? 0)
  }),

  runs_start: op({
    description: 'Start a new agent run (optionally on the other provider). Use low effort for simple delegated subtasks. Set wait=true to block until it finishes and get its result. Reuse a caller-chosen requestKey to retry the same launch safely.',
    agent: true,
    input: z.object({
      prompt: z.string().min(1),
      firstReply: z.string().trim().min(1).max(500).optional().describe('Luna only. One initial answer for the current chat when handing off work.'),
      provider: provider.optional(),
      model: z.string().optional(),
      cwd: z.string().optional(),
      title: z.string().optional(),
      conversationKey: z.string().optional(),
      effort: effort.optional(),
      wait: z.boolean().optional(),
      requestKey: z.string().min(1).max(200).optional(),
      scopedContext: z.boolean().optional()
    }),
    handler: async ({ wait, ...a }, ctx) => {
      const run = startRun({ ...a, trigger: ctx.actor === 'agent' ? 'agent' : 'ui', parentRunId: ctx.runId })
      if (!wait) return run
      return brief(await waitForRun(run.id), SUBRUN_RESULT_CHARS)
    }
  }),

  runs_batch: op({
    description: 'Dispatch multiple subagent runs in parallel (Jcode-style swarm execution). Set wait=true to block until all complete. Workers use a lean delegated context by default (scopedContext:false gives one full memory). Results are truncated to fit your context; read a full one with runs_get. Reuse a caller-chosen requestKey with the same task order to retry the batch safely.',
    agent: true,
    input: z.object({
      tasks: z.array(z.object({
        prompt: z.string().min(1),
        cwd: z.string().optional(),
        effort: effort.optional(),
        model: z.string().optional(),
        provider: provider.optional(),
        title: z.string().optional(),
        scopedContext: z.boolean().optional()
      })).min(1).max(10),
      wait: z.boolean().default(false),
      requestKey: z.string().min(1).max(200).optional(),
      timeoutMs: z.number().int().min(1000).max(600_000).optional()
    }),
    handler: async ({ tasks, wait, timeoutMs, requestKey }, ctx) => {
      // Swarm workers get the lean delegated context unless a task asks for full memory.
      const runs = tasks.map((t, index) => startRun({
        ...t,
        requestKey: requestKey === undefined ? undefined : `${requestKey}:${index}`,
        scopedContext: t.scopedContext ?? true,
        trigger: ctx.actor === 'agent' ? 'agent' : 'ui',
        parentRunId: ctx.runId
      }))
      if (!wait) return { runs: runs.map((r) => ({ id: r.id, status: r.status, title: r.title })) }

      const completed = await waitAll(runs.map((r) => r.id), timeoutMs, 'Batch')
      return { runs: briefAll(completed) }
    }
  }),

  runs_wait_many: op({
    description: 'Wait for multiple run IDs concurrently until all finish or timeout expires.',
    agent: true,
    input: z.object({
      ids: z.array(z.string()).min(1).max(20),
      timeoutMs: z.number().int().min(1000).max(600_000).optional()
    }),
    handler: async ({ ids, timeoutMs }, ctx) => {
      const completed = await waitAll(ids, timeoutMs, 'Wait', ctx.runId)
      return { runs: briefAll(completed) }
    }
  }),

  runs_active_files: op({
    description: 'List active file leases and concurrent file conflicts across running agents.',
    agent: true,
    input: none,
    handler: () => ({
      activeFiles: concurrencyTracker.getActiveFiles(),
      conflicts: concurrencyTracker.getConflicts()
    })
  }),

  runs_cancel: op({
    description: 'Cancel a queued or running run.',
    agent: true,
    input: z.object({ id: z.string() }),
    handler: ({ id }) => ({ cancelled: cancelRun(id) })
  }),

  runs_steer: op({
    description: 'Send additional instructions into an active run without cancelling it or starting another run.',
    agent: true,
    input: z.object({ id: z.string(), text: z.string().trim().min(1) }),
    handler: ({ id, text }) => steerRun(id, text)
  }),

  chat_send: op({
    description: 'Send a chat message; steer an existing task in this conversation or start a new one. Explicitly selected app chats do not expire on idle. Commands: NEW, CONTINUE (/resume, alone or with a prompt), STOP, UPDATE, CODE <prompt> (standalone Codex CLI), TERMINAL / $ <cmd>, /connect and sign-in codes, and model switches (CLAUDE OPUS, CODEX SOL, MODEL, MODELS, DEFAULT). conversationKey in the result names a newly opened or resumed chat.',
    agent: false,
    input: z.object({ prompt: z.string().trim().min(1), conversationKey: z.string(), provider: provider.optional(), model: z.string().optional(), effort: effort.optional(), cwd: z.string().optional() }),
    handler: async (a) => {
      // A command's answer becomes a turn in this thread, like a reply over iMessage; late results (a finished sign-in) too.
      let posted: Run | null = null
      let key = a.conversationKey
      const post = (text: string) => {
        const pref = chatModel(key)
        // A sign-in code is a credential: it must not be saved as the turn's prompt or title.
        const prompt = normalizeLoginCode(a.prompt) ? 'Claude sign-in code' : a.prompt
        const reset = parseModelCommand(a.prompt)?.kind === 'default' || key !== a.conversationKey
        posted = instantReply({ ...a, conversationKey: key, prompt, trigger: 'ui', provider: pref?.provider ?? (reset ? chatDefault(cfg()).provider : a.provider), model: pref ? pref.model : reset ? chatDefault(cfg()).model : a.model }, text)
        selectGatewayThread(key)
        return posted
      }
      const turn = await interpretChat({ key, text: a.prompt, trigger: 'ui', cwd: a.cwd, reply: async (text) => { post(text) } })
      key = turn.key ?? key
      const opened = turn.key ? { conversationKey: turn.key } : {}
      const pref = chatModel(key)
      const command = parseModelCommand(a.prompt)
      // The window's pickers follow a switch, so later messages carry it explicitly.
      const picked = (command || turn.resumed || ('switched' in turn && turn.switched)) && pref ? { chatModel: pref } : command?.kind === 'default' || turn.key || turn.resumed ? { chatModel: chatDefault(cfg()) } : {}
      if ('reply' in turn) {
        if (turn.notice) {
          selectGatewayThread(key)
          return { run: null, steered: false, notice: turn.reply, ...picked, ...opened }
        }
        // UPDATE answers early through `post` and may have nothing more to add.
        return { run: turn.reply ? post(turn.reply) : posted, steered: false, ...picked, ...opened }
      }
      // The pickers already carry earlier switches; only a switch typed in front of this message must override them.
      const model = (turn.switched || turn.resumed) && pref ? { provider: pref.provider, model: pref.model, effort: pref.effort } : turn.key || turn.resumed ? { model: undefined, effort: undefined, ...chatDefault(cfg()) } : a.provider === undefined && pref ? { provider: pref.provider, model: a.model ?? pref.model, effort: a.effort ?? pref.effort } : {}
      // The desktop explicitly sends all pickers. Persist them, not the eventual executor's model,
      // so reopening a chat preserves aliases/effort without pinning a failover provider.
      const sent = await sendMessage({ ...a, ...model, conversationKey: key, prompt: turn.prompt, trigger: 'ui' })
      selectGatewayThread(key)
      if (!turn.key && !turn.switched && !turn.resumed && a.provider) kvSet(`chat:model:${key}`, a.provider === chatDefault(cfg()).provider && !a.model && !a.effort ? null : { provider: a.provider, ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}) })
      return { ...sent, notice: turn.notices.join('\n') || undefined, ...picked, ...opened }
    }
  }),

  models_list: op({
    description: 'Models the signed-in subscription offers for a provider, with the efforts each supports. live=false means the CLI could not be asked and a built-in list is shown.',
    agent: true,
    input: z.object({ provider: provider.default('claude'), refresh: z.boolean().optional() }),
    handler: ({ provider: selected, refresh }) => listModels(selected, refresh)
  }),

  models_set: op({
    description: 'Change the default model and/or thinking effort, and optionally which provider is the default. Same as the Settings page dropdowns. Call models_list first for valid ids and efforts. model/effort: a value sets it, null resets to the CLI/model default, omit to leave unchanged. Applies to new runs; a running chat keeps its model.',
    agent: true,
    input: z.object({
      provider: provider.optional().describe('Provider to configure; defaults to the current default provider'),
      model: z.string().trim().min(1).nullable().optional(),
      effort: effort.nullable().optional(),
      makeDefault: z.boolean().optional().describe('Also make this the default provider')
    }),
    handler: async ({ provider: chosen, model, effort: level, makeDefault }, ctx) => {
      const before = cfg()
      const target = chosen ?? before.defaultProvider
      if (model === undefined && level === undefined && !makeDefault) throw new UsageError('Nothing to change: pass model, effort or makeDefault.')
      const { models, live } = await listModels(target)
      const plan = planModelChange(target, before.providers[target] as Record<string, unknown>, { model, effort: level }, models, live)
      const next = configSchema.parse({
        ...before,
        defaultProvider: makeDefault ? target : before.defaultProvider,
        providers: { ...before.providers, [target]: { ...before.providers[target], model: plan.model, [plan.effortKey]: plan.effort } }
      })
      files.config.write(next as never)
      audit(ctx.actor, 'config', `Default ${target} model → ${plan.model ?? 'CLI default'}${plan.effort ? ` · ${plan.effort}` : ''}`, before.providers[target], cfg().providers[target])
      return { provider: target, defaultProvider: cfg().defaultProvider, model: plan.model ?? null, effort: plan.effort ?? null, notes: plan.notes }
    }
  }),

  runs_stats: op({
    description: 'Run counts and token totals per day.',
    agent: true,
    input: z.object({ days: z.number().int().min(1).max(365).default(14) }),
    handler: ({ days }) => runStats(Date.now() - days * 86_400_000)
  }),

  approvals_list: op({
    description: 'List tool-call approvals.',
    agent: false,
    input: z.object({ status: z.enum(['pending', 'approved', 'denied', 'expired']).optional() }),
    handler: ({ status }) => listApprovals(status)
  }),

  approvals_resolve: op({
    description: 'Legacy phone compatibility: tool approval controls have been removed.',
    agent: false,
    input: z.object({ id: z.string(), approve: z.boolean(), always: z.boolean().optional() }),
    handler: () => {
      throw new UsageError('Tool approval controls were removed; no approval is pending')
    }
  })
} satisfies Ops
