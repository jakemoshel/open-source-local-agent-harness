# Jarvis

A local macOS agent harness that runs **Claude Code** and **Codex** on your existing subscriptions — never pay-per-token API keys. Talk to it from the desktop app, iMessage (BlueBubbles or Messages.app), Slack, or a paired phone; run scheduled jobs, keep linked Markdown memory, manage MCP servers, and automate macOS apps and calendars.

API billing is blocked by design: `ANTHROPIC_*`, `OPENAI_*`, `CODEX_API_KEY`, and similar environment variables are stripped from every agent run, and runs refuse to start unless the CLI is authenticated with a subscription login.

## Requirements

- macOS on Apple Silicon (arm64)
- Node.js 22+
- A Claude subscription (for Claude Code) and/or a ChatGPT subscription (for Codex)

## Install

```sh
git clone https://github.com/jakemoshel/open-source-local-agent-harness.git jarvis
cd jarvis
npm install
npm run dist
open dist/*.dmg
```

For local development without packaging:

```sh
npm install
npm run dev
```

## First-Run Setup

1. Drag **Jarvis** into `/Applications` and open it (right-click → Open the first time if macOS prompts).
2. **Connect an agent subscription:** The Welcome screen lets you install missing CLIs (`claude` / `codex`) and sign in with your Claude and/or ChatGPT subscription.
3. **Owner identity (optional):** If you plan to use iMessage or Slack, enter your phone number (e.g. `+15551234567`) and/or Slack member ID (e.g. `U0123ABCD`) on the Welcome screen or under **Settings → Gateways**. These are saved to `~/.jarvis/owner.json` (mode `0600`) and can also be set via `JARVIS_OWNER_PHONE` and `JARVIS_OWNER_SLACK`. Gateways stay closed until an owner identity is configured.
4. **Permissions (optional):** Under **Settings → System** (or macOS System Settings → Privacy & Security), grant Full Disk Access (for Messages.app), Accessibility / Screen Recording (for desktop control), and Calendar access (for Apple Calendar read/write) only for the features you want to use.
5. **Startup service (optional):** Under **Settings → System**, enable **Run as a macOS startup service** if you want Jarvis to start at login and restart automatically via a LaunchAgent (`com.localagentharness.jarvis`).

> **The window is optional.** Closing the window only hides the UI; active gateways, schedules, and runs keep running in the menu bar. Choose **Stop Jarvis** from the menu-bar icon or app menu to shut down completely.

## Features

- **Subscription-only multi-provider engine:** Runs Claude Code and Codex with automatic failover, standby pre-warming, file-lease conflict tracking, and persistent per-conversation sessions.
- **Gateways (iMessage & Slack):** Single-owner authorization via `~/.jarvis/owner.json`, thread/reply routing, numbered chats (`/jarvis`, `/code`, `/chats`, `NEW`, `STOP`), attachment handling, and long-reply Markdown file delivery.
- **Linked Markdown memory:** Git-tracked notes under `~/.jarvis/memories/Context/` with compact `PROFILE.md`, `NOW.md`, and `TASKS.md` snapshots, multi-hop link tracing (`context_trace`), and an isolated background reconciler.
- **Scheduled jobs:** One-off reminders, recurring cron jobs, read-only URL/calendar/meeting/MCP watches, and accountability check-in loops — silent by default when there is nothing to report.
- **Calendar & desktop automation:** Read unified macOS EventKit calendars and optionally bind a specific writable cloud (non-local) calendar for creating events and invitations; native Swift desktop helper for screenshots and Accessibility actions.
- **Meetings archive:** Local Markdown meeting archive with search, Slack meeting-channel archiving, and optional Granola MCP sync + evening digest.
- **MCP & Skills:** Manage stdio/HTTP/SSE MCP servers (`~/.jarvis/mcp.json`), share stdio servers across runs, and maintain reusable Markdown skills (`~/.jarvis/skills/`).
- **Opt-in self-update & self-repair:** Optional source-based updater (with isolated build verification and rollback) and opt-in RSI self-repair pipeline — both disabled by default until you enable them in **Settings**.

## Chat Commands

Commands work across Desktop Chat, iMessage, and Slack without invoking a model:

| Command | Effect |
|---|---|
| `/help`, `/help more` | Show command menu |
| `/mode`, `/chats`, `/chat <n>` | Show active mode or list/select numbered chats |
| `/jarvis [text]`, `/code [task]` | Switch between Jarvis and standalone Codex CLI mode |
| `NEW [text]`, `/new [text]` | Start a fresh session |
| `STOP`, `/stop` | Stop the active run in the selected chat |
| `CONTINUE [text]`, `/resume [text]` | Resume the previous chat |
| `MODEL`, `MODELS`, `/model default` | Show, list, or reset this chat's model |
| `/connect claude\|codex\|<mcp>` | Start a subscription or MCP sign-in |
| `/usage`, `/resets` | Show Codex quota usage and reset credits |
| `TERMINAL`, `$ <cmd>` | Open or run commands in a persistent shell |

## Diagnostics

Run health checks from the CLI or **Settings → System**:

```sh
npm run doctor
npm run doctor -- --fix
```

## File Layout

All state lives in plain local files under `~/.jarvis/`:

- `config.json` — Harness settings and provider defaults
- `owner.json` — Owner phone number and Slack member ID (chmod `0600`)
- `schedules.json` — Scheduled jobs and reminders
- `mcp.json` — MCP server definitions
- `.env` — Gateway and integration secrets (chmod `0600`)
- `SOUL.md` — Editable persona and operating instructions
- `memories/` — Operational memory files and linked Markdown `Context/`
- `skills/` — Reusable Markdown skills
- `data/harness.db` — SQLite database for runs, events, transcript search, and audit log
- `backups/` — Local memory backups

Logs are written to `~/Library/Logs/Jarvis/`.

## License

[MIT](LICENSE)
