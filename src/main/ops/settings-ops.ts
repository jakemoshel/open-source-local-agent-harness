import { mcpLoginText, mcpLogins, startMcpLogin, submitMcpCallback } from '../mcp-login'
import { cancelLogin, loginInstructions, loginResultText, loginStatus, startLogin, submitLoginCode } from '../provider-login'
import { z } from 'zod'
import type { ProviderLogin } from '@shared/types'
import { bus } from '../bus'
import { cfg, configSchema, deepMerge, ensureGranolaArchiveSchedule, files, mcpEntrySchema, validTimezone } from '../config'
import { audit, getRun } from '../db'
import { listEnv, mask, readEnvFile, writeEnvFile, billingReason } from '../env'
import { deliver, gatewayStatuses, restartGateway } from '../gateways'
import { ownerPhone, ownerSlack, setOwnerIds } from '../gateways/sender-auth'
import { UsageError } from '../errors'
import { gatewayName, none, op, provider, type Ops } from './define'
import { isCurrentAutoReplyTarget } from '../reply-target'
import { ownerDestination, stageThirdPartySend } from '../outbound-authority'

/** Sign-ins, gateways, MCP servers, environment and config. */
export const settingsOps = {
  owner_get: op({
    description: 'Configured owner phone number and Slack member ID (from owner.json or env).', agent: false,
    input: none,
    handler: () => ({ phone: ownerPhone(), slack: ownerSlack() })
  }),

  owner_set: op({
    description: 'Save owner phone number and Slack member ID to owner.json. UI-only.', agent: false,
    input: z.object({ phone: z.string().optional(), slack: z.string().optional() }),
    handler: (input, ctx) => {
      const next = setOwnerIds({
        phone: input.phone !== undefined ? input.phone : (ownerPhone() ?? undefined),
        slack: input.slack !== undefined ? input.slack : (ownerSlack() ?? undefined)
      })
      audit(ctx.actor, 'settings', 'Updated owner gateway identities')
      return next
    }
  }),

  login_start: op({
    description: 'Start a Claude or ChatGPT (Codex) subscription sign-in that the owner finishes in a browser on any device. Reuses a sign-in that is already waiting. Share the returned instructions verbatim. For Claude, the owner sends the code from the approval page back as its own message; never ask for passwords or tokens. notify also texts the instructions, and later the result, to the owner.',
    agent: true,
    input: z.object({ provider: provider.default('claude'), notify: z.boolean().default(false) }),
    handler: async ({ provider: selected, notify }, ctx) => {
      const phone = ownerPhone()
      if (notify && !phone) throw new UsageError('Owner phone number is not configured. Set it under Gateways → Owner first.')
      const listen = notify && phone ? { key: 'notify:imessage', fn: (info: ProviderLogin) => void deliver('imessage', phone, loginResultText(info)).catch(() => undefined) } : undefined
      const info = await startLogin(selected, listen)
      const instructions = loginInstructions(info)
      if (notify && phone) await deliver('imessage', phone, instructions)
      audit(ctx.actor, 'auth', `Started ${selected} sign-in${notify ? ' (texted)' : ''}`)
      return { ...info, instructions }
    }
  }),

  login_code: op({
    description: 'Finish a waiting Claude sign-in with the code from the approval page.', agent: false,
    input: z.object({ code: z.string().min(1).max(2000) }),
    handler: ({ code }) => submitLoginCode(code)
  }),

  login_status: op({
    description: 'State of the latest subscription sign-in.', agent: true,
    input: z.object({ provider: provider.default('claude') }),
    handler: ({ provider: selected }) => loginStatus(selected)
  }),

  login_cancel: op({
    description: 'Cancel a waiting subscription sign-in.', agent: true,
    input: z.object({ provider: provider.default('claude') }),
    handler: ({ provider: selected }) => cancelLogin(selected)
  }),

  gateways_status: op({
    description: 'Status of the Slack and iMessage gateways.',
    agent: true,
    input: none,
    handler: () => gatewayStatuses().map((g) => ({ ...g, config: cfg().gateways[g.name] }))
  }),

  gateways_configure: op({
    description: 'Change a gateway config (enabled, provider, cwd, replyInThread, pollMs, Slack meetingChannels: channel IDs whose posts, including bot posts like Granola notes, are archived straight into meetings memory without a model run).',
    agent: true,
    input: z.object({ name: gatewayName, patch: z.record(z.string(), z.unknown()) }),
    handler: ({ name, patch }, ctx) => {
      const before = cfg().gateways[name]
      const next = configSchema.parse(deepMerge(cfg(), { gateways: { [name]: patch } }))
      files.config.write(next as never)
      audit(ctx.actor, 'gateways', `Configured ${name}`, before, cfg().gateways[name])
      return cfg().gateways[name]
    }
  }),

  gateways_restart: op({
    description: 'Restart a gateway.',
    agent: true,
    input: z.object({ name: gatewayName }),
    handler: ({ name }) => restartGateway(name)
  }),

  gateways_send: op({
    description: 'Send a message through a gateway. Slack target: "CHANNEL" or "CHANNEL:THREAD_TS". iMessage target: chat GUID, phone or email. During an iMessage turn, the final reply delivers automatically. Agent sends to non-owner targets return an exact-message approval request.',
    agent: true,
    input: z.object({ gateway: gatewayName, target: z.string(), text: z.string() }),
    handler: async ({ gateway, target, text }, ctx) => {
      const run = ctx.actor === 'agent' && ctx.runId ? getRun(ctx.runId) : null
      if (run && isCurrentAutoReplyTarget(run, gateway, target)) {
        throw new UsageError('This iMessage turn will be delivered automatically as the final reply. Do not send to the same chat; put the response in your final reply instead.')
      }
      if (ctx.actor === 'agent' && !ownerDestination(gateway, target)) {
        if (!ctx.runId || !run) {
          audit('agent', 'outbound', 'Third-party send denied without an active run')
          throw new UsageError('An active run is required to prepare third-party delivery.')
        }
        return stageThirdPartySend({ gateway, target, text }, ctx.runId)
      }
      await deliver(gateway, target, text)
      return { sent: true }
    }
  }),

  mcp_list: op({
    description: 'Configured MCP servers (the built-in `harness` server is always attached).',
    agent: true,
    input: none,
    handler: () => files.mcp.value.mcpServers
  }),

  mcp_upsert: op({
    description: 'Add or update an MCP server. stdio: {command, args, env}; remote: {type:"http"|"sse", url, headers}. providers limits it to claude/codex. A remote server that needs OAuth (calendars, mail, most hosted connectors) is then signed in with mcp_connect.',
    agent: true,
    // Configs pasted from other clients name the same things differently ("streamable-http", serverUrl, "Google Calendar").
    input: z.object({
      name: z.string().trim().min(1).max(64).transform((n) => n.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')).pipe(z.string().regex(/^[A-Za-z0-9_-]+$/, 'Name needs letters or digits')),
      server: z.preprocess((raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
        const s = { ...(raw as Record<string, unknown>) }
        if (typeof s.serverUrl === 'string' && !s.url) s.url = s.serverUrl
        if (typeof s.type === 'string' && /^(streamable-?http|streamableHttp|https?)$/i.test(s.type)) s.type = 'http'
        if (typeof s.transport === 'string' && !s.type) s.type = /sse/i.test(s.transport) ? 'sse' : /stdio/i.test(s.transport) ? 'stdio' : 'http'
        if (typeof s.url === 'string' && !s.type && !s.command) s.type = 'http'
        if (typeof s.url === 'string') s.url = s.url.trim()
        if (typeof s.command === 'string' && !s.args) {
          // "npx -y @foo/server" typed as one command line.
          const parts = s.command.trim().split(/\s+/)
          if (parts.length > 1) { s.command = parts[0]; s.args = parts.slice(1) }
        }
        return s
      }, mcpEntrySchema)
    }),
    handler: ({ name, server }, ctx) => {
      if (!server.command && !server.url) throw new UsageError('Give the server a command (local) or a url (remote)')
      if (server.url && !URL.canParse(server.url)) throw new UsageError(`"${server.url}" is not a valid address`)
      if (name === 'harness') throw new UsageError('"harness" is reserved')
      const cur = files.mcp.value.mcpServers
      files.mcp.write({ mcpServers: { ...cur, [name]: server } })
      ensureGranolaArchiveSchedule()
      audit(ctx.actor, 'mcp', `${cur[name] ? 'Updated' : 'Added'} MCP server "${name}"`, cur[name] ?? null, server)
      return server
    }
  }),

  mcp_connect: op({
    description: 'Sign a remote MCP server (calendar, mail, Linear, Granola…) in with OAuth for each CLI that uses it. Returns links for the user to open on any device; reply with the instructions verbatim. Approval on the Mac completes by itself; from a phone the user sends back the redirect URL that failed to load. Same as /connect <name> in chat.',
    agent: true,
    input: z.object({ name: z.string().min(1) }),
    handler: async ({ name }, ctx) => {
      const logins = await startMcpLogin(name)
      audit(ctx.actor, 'mcp', `Started sign-in for MCP server "${name}"`)
      return { logins, instructions: mcpLoginText(logins) }
    }
  }),

  mcp_connect_callback: op({
    description: 'Finish an MCP connection sign-in with the redirect URL the browser showed.',
    agent: false,
    input: z.object({ url: z.string().min(1).max(8000) }),
    handler: ({ url }) => {
      return submitMcpCallback(url)
    }
  }),

  mcp_logins: op({
    description: 'State of recent MCP connection sign-ins.',
    agent: true, input: none,
    handler: () => mcpLogins()
  }),

  mcp_delete: op({
    description: 'Remove an MCP server.',
    agent: true,
    input: z.object({ name: z.string() }),
    handler: ({ name }, ctx) => {
      const cur = { ...files.mcp.value.mcpServers }
      // An unknown name must not rewrite the file (re-sharing servers) and log a removal that never happened.
      // Own keys only: "constructor" or "toString" would otherwise resolve to Object.prototype.
      const prev = Object.hasOwn(cur, name) ? cur[name] : undefined
      if (!prev) throw new UsageError(`No MCP server named "${name}"`)
      delete cur[name]
      files.mcp.write({ mcpServers: cur })
      ensureGranolaArchiveSchedule()
      audit(ctx.actor, 'mcp', `Removed MCP server "${name}"`, prev, null)
      return { deleted: name }
    }
  }),

  env_list: op({
    description: 'Variables in the harness .env that agents receive. Values are masked for the agent. Pay-per-token API keys are listed but never passed to agents.',
    agent: true,
    input: none,
    handler: (_a, ctx) => listEnv().map((e) => (ctx.actor === 'agent' ? { ...e, value: e.masked } : e))
  }),

  env_set: op({
    description: 'Set a variable in the harness .env.',
    agent: true,
    input: z.object({ key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), value: z.string() }),
    handler: ({ key, value }, ctx) => {
      if (ctx.actor === 'agent' && (key === 'JARVIS_WEBHOOK_SECRET' || key.startsWith('JARVIS_REMOTE_MCP_'))) {
        throw new UsageError('Set this value in the app Settings.')
      }
      const vars = readEnvFile()
      const existed = Object.hasOwn(vars, key)
      vars[key] = value
      writeEnvFile(vars)
      audit(ctx.actor, 'env', `${existed ? 'Updated' : 'Added'} ${key}`, existed ? { key } : null, { key, value: mask(value) })
      bus.emit('config:changed', 'env')
      const reason = billingReason(key)
      return { key, masked: mask(value), blocked: !!reason, note: reason ? `Stored, but never passed to agents: ${reason}` : undefined }
    }
  }),

  env_delete: op({
    description: 'Remove a variable from the harness .env.',
    agent: true,
    input: z.object({ key: z.string() }),
    handler: ({ key }, ctx) => {
      if (ctx.actor === 'agent' && (key === 'JARVIS_WEBHOOK_SECRET' || key.startsWith('JARVIS_REMOTE_MCP_'))) {
        throw new UsageError('Remove this value in the app Settings.')
      }
      const vars = readEnvFile()
      if (!Object.hasOwn(vars, key)) throw new UsageError(`${key} is not set`)
      delete vars[key]
      writeEnvFile(vars)
      audit(ctx.actor, 'env', `Removed ${key}`, { key }, null)
      bus.emit('config:changed', 'env')
      return { deleted: key }
    }
  }),

  config_get: op({
    description: 'Harness config: providers/models, default cwd, memory, skills dir, gateways, UI.',
    agent: true,
    input: none,
    handler: () => cfg()
  }),

  config_update: op({
    description: 'Deep-merge a patch into the harness config.',
    agent: true,
    input: z.object({ patch: z.record(z.string(), z.unknown()) }),
    handler: ({ patch }, ctx) => {
      const before = cfg()
      const next = configSchema.parse(deepMerge(before, patch))
      const target = next.notifications?.imessageTarget
      if (ctx.actor === 'agent' && target && target !== before.notifications?.imessageTarget && !ownerDestination('imessage', target)) {
        audit('agent', 'outbound', 'Rejected non-owner default notification target', undefined, { runId: ctx.runId })
        throw new UsageError('Agent-configured notifications can deliver automatically only to the owner.')
      }
      if (!validTimezone(next.timezone)) throw new UsageError(`Unknown timezone "${next.timezone}"`)
      files.config.write(next as never)
      audit(ctx.actor, 'config', 'Updated config', before, cfg())
      return cfg()
    }
  })
} satisfies Ops
