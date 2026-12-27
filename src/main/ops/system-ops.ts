import { z } from 'zod'
import { authStatus, displayAuthStatus } from '../auth'
import { loadLoginEnv } from '../paths'
import { readCodexUsage } from '../codex-resets'
import { installMissingClis } from '../cli-install'
import { audit, listAudit } from '../db'
import { applyMigration, detectHermes, planMigration } from '../migrate/hermes'
import { curate } from '../learning'
import { cliUpdates } from '../late-bound'
import { hermesCutover, listServices, permissionStatus, restartApp, scheduleSelfRestart, serviceAction, SETTINGS_PANES } from '../system'
import { shell } from 'electron'
import { applyUpdate, checkForUpdates, getUpdateStatus } from '../updater'
import { UsageError } from '../errors'
import { none, op, type Ops } from './define'

/** macOS services, terminals, diagnostics, updates, CLIs and the Hermes migration. */
export const systemOps = {
  services_list: op({
    description: 'macOS LaunchAgents related to the harness (Hermes gateway, BlueBubbles, Jarvis). all=true lists every user agent.',
    agent: true,
    input: z.object({ all: z.boolean().optional() }),
    handler: ({ all }) => listServices(!!all)
  }),

  services_restart: op({
    description: 'Restart a LaunchAgent by label (launchctl kickstart -k).',
    agent: true,
    input: z.object({ label: z.string() }),
    handler: async ({ label }, ctx) => {
      const s = await serviceAction(label, 'restart')
      audit(ctx.actor, 'system', `Restarted service ${label}`)
      return s
    }
  }),

  services_start: op({
    description: 'Load and start a LaunchAgent by label.',
    agent: true,
    input: z.object({ label: z.string() }),
    handler: async ({ label }, ctx) => {
      const s = await serviceAction(label, 'start')
      audit(ctx.actor, 'system', `Started service ${label}`)
      return s
    }
  }),

  services_stop: op({
    description: 'Unload a LaunchAgent by label until next login.',
    agent: true,
    input: z.object({ label: z.string() }),
    handler: async ({ label }, ctx) => {
      const s = await serviceAction(label, 'stop')
      audit(ctx.actor, 'system', `Stopped service ${label}`)
      return s
    }
  }),

  services_disable: op({
    description: 'Stop a LaunchAgent and keep it from starting at login.',
    agent: true,
    input: z.object({ label: z.string() }),
    handler: async ({ label }, ctx) => {
      const s = await serviceAction(label, 'disable')
      audit(ctx.actor, 'system', `Disabled service ${label}`)
      return s
    }
  }),

  services_enable: op({
    description: 'Re-enable and load a disabled LaunchAgent.',
    agent: true,
    input: z.object({ label: z.string() }),
    handler: async ({ label }, ctx) => {
      const s = await serviceAction(label, 'enable')
      audit(ctx.actor, 'system', `Enabled service ${label}`)
      return s
    }
  }),

  terminal_open: op({
    description: 'Open a persistent terminal (a real login shell with a TTY) that stays open across runs. Use it for long-running processes (servers, watchers, builds), interactive programs (ssh, REPLs, prompts) or anything you want to check on later. Optionally runs a first command. Returns the terminal id, a cursor and the first output.',
    agent: true,
    input: z.object({ name: z.string().max(40).optional(), cwd: z.string().optional(), command: z.string().optional(), waitMs: z.number().int().min(0).max(120_000).optional() }),
    handler: async (a, ctx) => {
      const { openTerminal } = await import('../terminal')
      const t = await openTerminal(a)
      audit(ctx.actor, 'terminal', `Opened terminal ${t.name}${a.command ? `: ${a.command.slice(0, 200)}` : ''}`)
      return t
    }
  }),

  terminal_send: op({
    description: 'Type into a terminal (by id or name) and return the new output. input is followed by Enter unless enter=false; keys sends special keys in order (ctrl-c, ctrl-d, ctrl-z, enter, tab, esc, up, down, left, right, backspace). Waits up to waitMs (default 2000, max 120000) or until the output matches the regex `until`, or stops early once output goes quiet.',
    agent: true,
    input: z.object({ id: z.string(), input: z.string().optional(), keys: z.array(z.string()).optional(), enter: z.boolean().optional(), waitMs: z.number().int().min(0).max(120_000).optional(), until: z.string().max(512).optional() }),
    handler: async ({ id, ...a }, ctx) => {
      const { sendToTerminal } = await import('../terminal')
      if (a.input) audit(ctx.actor, 'terminal', `Terminal ${id}: ${a.input.slice(0, 200)}`)
      return sendToTerminal(id, a)
    }
  }),

  terminal_read: op({
    description: 'Read a terminal\'s output. Pass since=<cursor from a previous call> to get only what is new; waitMs waits for new output. Output has escape codes removed unless raw=true.',
    agent: true,
    input: z.object({ id: z.string(), since: z.number().int().min(0).optional(), maxChars: z.number().int().min(100).max(100_000).optional(), waitMs: z.number().int().min(0).max(120_000).optional(), raw: z.boolean().optional() }),
    handler: async ({ id, ...a }) => (await import('../terminal')).readTerminal(id, a)
  }),

  terminal_list: op({
    description: 'List persistent terminals: id, name, cwd, whether still running, exit code and output cursor.',
    agent: true,
    input: none,
    handler: async () => (await import('../terminal')).listTerminals()
  }),

  terminal_close: op({
    description: 'Close a terminal (hangs up its shell and everything started in it). Closing an exited terminal removes it from the list.',
    agent: true,
    input: z.object({ id: z.string() }),
    handler: async ({ id }, ctx) => {
      const { closeTerminal } = await import('../terminal')
      const t = closeTerminal(id)
      audit(ctx.actor, 'terminal', `Closed terminal ${t.name}`)
      return t
    }
  }),

  app_restart: op({
    description: 'Quit and reopen a macOS app by name, e.g. "BlueBubbles".',
    agent: true,
    input: z.object({ name: z.string() }),
    handler: async ({ name }, ctx) => {
      const r = await restartApp(name)
      audit(ctx.actor, 'system', `Restarted app ${name}`)
      return r
    }
  }),

  harness_restart: op({
    description: 'Restart Jarvis itself (reloads gateways, schedules and code). Active runs, including this one, are stopped; the gateway reconnects in a few seconds.',
    agent: true,
    input: z.object({ reason: z.string().default('requested') }),
    handler: ({ reason }, ctx) => scheduleSelfRestart(reason, ctx.actor)
  }),

  phone_pair: op({
    description: 'Create or rotate the iPhone pairing token for the Jarvis app; the previous token stops working. Call only when the owner asks, then send them the exact token in this conversation (or where they say) together with this Mac’s Tailscale address.', agent: true,
    input: none,
    handler: async (_args, ctx) => {
      const token = (await import('../phone')).phone.pair()
      audit(ctx.actor, 'system', 'Rotated the iPhone pairing token')
      return { token }
    }
  }),

  doctor: op({
    description: 'Run Jarvis diagnostics: auth, gateways, startup service, power/auto-login resilience, database, disk, schedules, memory, MCP and updates. fix=true first retries failed gateways, reinstalls the LaunchAgent and runs missed schedules.',
    agent: true,
    input: z.object({ fix: z.boolean().optional() }),
    handler: async ({ fix }, ctx) => {
      const { runDoctor } = await import('../doctor')
      const report = await runDoctor({ fix })
      if (fix) audit(ctx.actor, 'system', `Doctor repair: ${report.summary}`)
      return report
    }
  }),

  update_status: op({
    description: 'Jarvis self-update status: installed commit, commits waiting on origin, and build progress.',
    agent: true,
    input: none,
    handler: () => getUpdateStatus()
  }),

  update_check: op({
    description: 'Fetch the source repo and report whether a newer Jarvis is available.',
    agent: true,
    input: none,
    handler: () => checkForUpdates()
  }),

  update_apply: op({
    description: 'Queue an independent, durable update job and return its job ID. Finish your reply normally; do not wait or poll for installation in this run. The worker builds while Jarvis stays available, then installs only after all runs and replies finish.',
    agent: true,
    input: none,
    handler: (_args, ctx) => applyUpdate({ actor: ctx.actor, callerRunId: ctx.runId })
  }),

  permissions_status: op({
    description: 'Main Jarvis app macOS permissions: Full Disk Access, Accessibility, Screen Recording and login-shell environment. Child helpers may differ: desktop_status checks the native driver. permissions_request triggers actual requests.',
    agent: true,
    input: none,
    handler: async () => { await loadLoginEnv(); return permissionStatus() }
  }),

  open_settings_pane: op({
    description: 'Open a System Settings privacy pane.',
    agent: false,
    input: z.object({ pane: z.enum(['fullDiskAccess', 'automation', 'accessibility', 'screenRecording', 'loginItems']) }),
    handler: async ({ pane }) => {
      await shell.openExternal(SETTINGS_PANES[pane])
      return { opened: pane }
    }
  }),

  hermes_cutover: op({
    description: 'Stop and disable Hermes LaunchAgents, then enable imported gateways and schedules.',
    agent: false,
    input: none,
    handler: () => hermesCutover()
  }),

  learning_curate_now: op({
    description: 'Run the memory & skills curation pass now.',
    agent: false,
    input: none,
    handler: () => ({ runId: curate() })
  }),

  codex_usage: op({
    description: 'Read live Codex ChatGPT subscription quota, usage limits, reset times and banked reset credits. Read-only; never redeems credits. Windows report usedPercent (remaining percent is 100 minus usedPercent), windowDurationMins and resetsAt (Unix seconds). Null fields mean unavailable, not zero. Returns available=false with a reason if the CLI, subscription login or provider method is unavailable. Claude live usage is not supported.',
    agent: true,
    input: none,
    handler: () => readCodexUsage()
  }),

  auth_status: op({
    description: 'Subscription login status for Claude Code and Codex. API-key billing is never allowed.',
    agent: true,
    input: z.object({ refresh: z.boolean().optional() }),
    handler: ({ refresh }, ctx) => ctx.actor === 'user' ? displayAuthStatus(!!refresh) : authStatus(!!refresh)
  }),

  clis_update: op({
    description: 'Update the Claude Code and Codex CLIs now (each the way it was installed) and report versions before and after. Runs only while no runs or sign-ins are active. Without force, it returns the last daily result.',
    agent: true,
    input: z.object({ force: z.boolean().default(true) }),
    handler: async ({ force }) => {
      const service = cliUpdates()
      try {
        const results = await service.update(force)
        return { results, ...service.status() }
      } catch (err) {
        throw new UsageError((err as Error).message)
      }
    }
  }),

  auth_install_missing: op({
    description: 'Install any missing Claude Code and Codex CLIs for this Mac.',
    agent: false,
    input: none,
    handler: async (_args, ctx) => {
      if (ctx.actor !== 'user') throw new UsageError('CLIs are installed from Settings')
      const installed = await installMissingClis()
      return { installed, auth: await authStatus(true) }
    }
  }),

  audit_list: op({
    description: 'Audit log of changes to schedules, gateways, MCP, env, memory, skills and config.',
    agent: true,
    input: z.object({ kind: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }),
    handler: ({ kind, limit }) => listAudit(kind, limit)
  }),

  hermes_detect: op({
    description: 'Find Hermes installations on this Mac.',
    agent: false,
    input: none,
    handler: () => detectHermes()
  }),

  hermes_plan: op({
    description: 'Build a dry-run migration plan from a Hermes home.',
    agent: false,
    input: z.object({ home: z.string() }),
    handler: ({ home }) => planMigration(home)
  }),

  hermes_apply: op({
    description: 'Apply selected migration items.',
    agent: false,
    input: z.object({ home: z.string(), itemIds: z.array(z.string()) }),
    handler: ({ home, itemIds }, ctx) => applyMigration(home, itemIds, ctx.actor)
  })
} satisfies Ops
