import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTick } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { AuthStatus } from '@shared/types'
import { bus } from './bus'
import { cfg } from './config'
import { kvGet, kvSet } from './db'
import { agentEnv } from './env'
import { clearWhichCache, expandHome, lastGoodLoginEnv, loadLoginEnv, loginEnv, which } from './paths'

const run = promisify(execFile)
/** Generous: a status check can refresh the OAuth token, and a kill between rotation and save leaves a dead token behind. */
const STATUS_TIMEOUT_MS = 60_000

type BinaryOpts = string | { verify?: boolean; path?: string }

function binary(configured: string | undefined, fallback: string, opts?: BinaryOpts): string | null {
  if (!configured) return which(fallback, opts)
  if (!configured.includes('/') && !configured.startsWith('~')) return which(configured, opts) ?? which(fallback, opts)
  const path = expandHome(configured)
  try {
    accessSync(path, constants.X_OK)
    return path
  } catch {
    return which(fallback, opts)
  }
}

/** A run passes its own PATH, so the CLI and the environment it starts with match even if the login shell answers in between. */
export function claudeBinary(opts?: BinaryOpts): string | null {
  return binary(cfg().providers.claude.executable, 'claude', opts)
}

export function codexBinary(opts?: BinaryOpts): string | null {
  return binary(cfg().providers.codex.executable, 'codex', opts)
}

const CACHE_TTL_MS = 10 * 60_000
const AUTH_FAILED_TTL_MS = 30_000
const AUTH_KV_KEY = 'auth:last'

let displayCache: { at: number; ttl: number; value: AuthStatus } | null = null

function statToken(path: string): string {
  try {
    const st = statSync(path)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return 'missing'
  }
}

export function authFileFingerprint(): string {
  const env = agentEnv()
  const codexHome = env.CODEX_HOME || join(homedir(), '.codex')
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  return [
    statToken(join(codexHome, 'auth.json')),
    statToken(join(claudeDir, '.credentials.json')),
    statToken(join(homedir(), '.claude.json'))
  ].join('|')
}

type ProviderKey = 'claude' | 'codex'
type ProviderStatus<P extends ProviderKey> = AuthStatus[P]

// An answer holds only for the login environment and auth files it was read with.
const cached: { [P in ProviderKey]?: { at: number; env: object; fingerprint: string; value: ProviderStatus<P> } } = {}
const inFlight: { [P in ProviderKey]?: { env: object; status: Promise<ProviderStatus<P>> } } = {}

async function fetchProvider<P extends ProviderKey>(provider: P): Promise<ProviderStatus<P>> {
  await nextTick()
  const env = agentEnv()
  await nextTick()
  return (provider === 'claude' ? claudeAuth(env) : codexAuth(env)) as Promise<ProviderStatus<P>>
}

function readProviderStatus<P extends ProviderKey>(provider: P, force = false): Promise<ProviderStatus<P>> {
  const env = loginEnv()
  const entry = cached[provider] as { at: number; env: object; fingerprint: string; value: ProviderStatus<P> } | undefined
  if (!force && entry?.env === env && Date.now() - entry.at < CACHE_TTL_MS && entry.fingerprint === authFileFingerprint()) return Promise.resolve(entry.value)
  // Many runs starting at once share one check instead of spawning a CLI each.
  const existing = inFlight[provider] as { env: object; status: Promise<ProviderStatus<P>> } | undefined
  if (existing?.env === env) return existing.status
  const check = {
    env,
    status: fetchProvider(provider)
      .then((value) => {
        if (loginEnv() === env) cached[provider] = { at: Date.now(), env, fingerprint: authFileFingerprint(), value } as typeof cached[P]
        return value
      })
      .finally(() => {
        if (inFlight[provider] === check) delete inFlight[provider]
      })
  }
  inFlight[provider] = check as typeof inFlight[P]
  return check.status
}

export async function providerAuthStatus<P extends ProviderKey>(provider: P, force = false): Promise<ProviderStatus<P>> {
  await loadLoginEnv()
  return readProviderStatus(provider, force)
}

function readPersistedAuth(): { at: number; ttl: number; value: AuthStatus } | null {
  try {
    const raw = kvGet<{ at?: unknown; value?: unknown }>(AUTH_KV_KEY)
    if (!raw || typeof raw.at !== 'number' || !raw.value || typeof raw.value !== 'object') return null
    const v = raw.value as Partial<AuthStatus>
    if (!v.claude || !v.codex || typeof v.claude.ok !== 'boolean' || typeof v.codex.ok !== 'boolean') return null
    return { at: raw.at, ttl: CACHE_TTL_MS, value: v as AuthStatus }
  } catch {
    return null
  }
}

function authDefiniteChanged(prev: AuthStatus, next: AuthStatus): boolean {
  const cChanged = !next.claude.unknown && (prev.claude.ok !== next.claude.ok || prev.claude.detail !== next.claude.detail)
  const xChanged = !next.codex.unknown && (prev.codex.ok !== next.codex.ok || prev.codex.detail !== next.codex.detail)
  return cChanged || xChanged
}

export async function authStatus(force = false): Promise<AuthStatus> {
  await loadLoginEnv()
  const [claude, codex] = await Promise.all([
    readProviderStatus('claude', force),
    readProviderStatus('codex', force)
  ])
  const value: AuthStatus = { claude, codex }
  const prev = displayCache?.value ?? readPersistedAuth()?.value ?? null
  const now = Date.now()
  const definite = !claude.unknown && !codex.unknown
  const nextCached: AuthStatus = {
    claude: claude.unknown && prev && !prev.claude.unknown ? prev.claude : claude,
    codex: codex.unknown && prev && !prev.codex.unknown ? prev.codex : codex
  }
  displayCache = { at: now, ttl: definite ? CACHE_TTL_MS : AUTH_FAILED_TTL_MS, value: nextCached }
  if (definite) {
    try { kvSet(AUTH_KV_KEY, { at: now, value }) } catch { /* db may not be open in bare CLI/tests */ }
  }
  if (prev && authDefiniteChanged(prev, value)) bus.emit('auth:updated', nextCached)
  return value
}

/** Display snapshots are advisory and never authorize a run. */
export async function displayAuthStatus(force = false): Promise<AuthStatus> {
  if (force) return authStatus(true)
  displayCache ??= readPersistedAuth()
  if (!displayCache) return authStatus()
  if (Date.now() - displayCache.at >= displayCache.ttl) void authStatus().catch(() => undefined)
  return displayCache.value
}

function parseClaudeStatus(stdout: string, nonzero = false): AuthStatus['claude'] | null {
  let raw: unknown
  try { raw = JSON.parse(stdout) } catch { return null }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const s = raw as Record<string, unknown>
  if (s.loggedIn === false) return { ok: false, installed: true, method: null, plan: null, detail: 'Not logged in. Send /connect claude to reconnect your subscription.' }
  // Missing/malformed output is not proof of a logout. A nonzero exit cannot establish a healthy login either.
  if (nonzero || s.loggedIn !== true || typeof s.authMethod !== 'string' || !s.authMethod) return null
  if (s.apiProvider !== undefined && typeof s.apiProvider !== 'string') return null
  const subscription = s.authMethod === 'claude.ai' && (s.apiProvider ?? 'firstParty') === 'firstParty'
  const plan = typeof s.subscriptionType === 'string' ? s.subscriptionType : null
  const email = typeof s.email === 'string' ? s.email : null
  return {
    ok: subscription,
    installed: true,
    method: s.authMethod,
    plan,
    detail: subscription
      ? `Claude ${plan ?? ''} subscription${email ? ` · ${email}` : ''}`.trim()
      : `Logged in via ${s.authMethod} — API billing is not allowed. Send /connect claude and choose your Claude subscription.`
  }
}

async function claudeAuth(env: Record<string, string>, retried = false): Promise<AuthStatus['claude']> {
  const bin = claudeBinary({ path: env.PATH, verify: retried })
  if (!bin) return { ok: false, installed: false, method: null, plan: null, detail: 'Claude Code CLI not installed' }
  try {
    const { stdout } = await run(bin, ['auth', 'status'], { env, timeout: STATUS_TIMEOUT_MS })
    const status = parseClaudeStatus(stdout)
    if (status) return status
    throw new Error('Claude auth status returned an unrecognized response')
  } catch (err) {
    const e = err as Error & { stderr?: string; stdout?: string; killed?: boolean; code?: unknown; signal?: string }
    if (!retried && e.code === 'ENOENT') {
      clearWhichCache()
      return claudeAuth(env, true)
    }
    // npm left only the placeholder (its install script didn't run); the installer can repair it.
    if (/native binary not installed/i.test(`${e.message}${e.stderr ?? ''}${e.stdout ?? ''}`)) {
      return { ok: false, installed: false, method: null, plan: null, detail: 'Claude Code install is incomplete. Click Install missing CLIs.' }
    }
    // Claude exits 1 with valid loggedIn:false JSON. Treat only that completed check as a definite logout;
    // timeouts, spawn failures and malformed output remain unknown, as with Codex below.
    if (!e.killed && !e.signal && typeof e.code === 'number' && e.code !== 0) {
      const status = parseClaudeStatus(e.stdout ?? '', true)
      if (status) return status
    }
    return { ok: false, installed: true, unknown: true, method: null, plan: null, detail: `Could not read Claude auth status: ${e.message.split('\n')[0]}` }
  }
}

async function codexAuth(env: Record<string, string>, retried = false): Promise<AuthStatus['codex']> {
  const bin = codexBinary({ path: env.PATH, verify: retried })
  if (!bin) return { ok: false, installed: false, method: null, detail: 'Codex CLI not installed' }
  const authFile = join(env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json')
  let mode: string | null = null
  if (existsSync(authFile)) {
    try {
      const a = JSON.parse(readFileSync(authFile, 'utf8')) as { auth_mode?: string; OPENAI_API_KEY?: string | null }
      mode = a.auth_mode ?? (a.OPENAI_API_KEY ? 'apikey' : null)
    } catch {
      mode = null
    }
  }
  try {
    const { stdout, stderr } = await run(bin, ['login', 'status'], { env, timeout: STATUS_TIMEOUT_MS })
    const text = `${stdout}${stderr}`.trim()
    const chatgpt = /chatgpt/i.test(text) && mode !== 'apikey'
    return {
      ok: chatgpt,
      installed: true,
      method: chatgpt ? 'chatgpt' : mode,
      detail: chatgpt ? 'ChatGPT subscription' : `${text || 'Not logged in'} — API billing is not allowed. Run \`codex login\` and sign in with ChatGPT.`
    }
  } catch (err) {
    const e = err as Error & { killed?: boolean; code?: unknown; stderr?: string; stdout?: string }
    if (!retried && e.code === 'ENOENT') {
      clearWhichCache()
      return codexAuth(env, true)
    }
    const text = `${e.stdout ?? ''}${e.stderr ?? ''}`
    // `codex login status` exits non-zero when logged out; a timeout or spawn failure says nothing about the login.
    if (e.killed || typeof e.code === 'string' || !/not logged in|log ?in/i.test(text)) {
      return { ok: false, installed: true, unknown: true, method: mode, detail: `Could not read Codex login status: ${e.message.split('\n')[0]}` }
    }
    return { ok: false, installed: true, method: mode, detail: `Not logged in: ${text.trim().split('\n')[0] || e.message.split('\n')[0]}. Run \`codex login\`.` }
  }
}

export class BillingGuardError extends Error {}

/**
 * Blocks runs only on a definite answer (logged out, API-key login). If the status check itself failed, the run goes
 * ahead: both providers verify subscription billing again at startup (Claude's apiKeySource, Codex's account type).
 * Checks only the requested provider and serves a stale `ok` while revalidating in the background; a known-bad
 * status always re-checks synchronously and blocks immediately.
 */
export async function assertSubscription(provider: ProviderKey): Promise<void> {
  await lastGoodLoginEnv()
  const env = loginEnv()
  const entry = cached[provider]
  if (entry?.env === env && entry.value.ok && entry.fingerprint === authFileFingerprint()) {
    if (Date.now() - entry.at >= CACHE_TTL_MS) {
      void readProviderStatus(provider, true).catch(() => undefined)
    }
    return
  }
  if (!entry || entry.env !== env) {
    const p = await readProviderStatus(provider)
    if (p.ok && loginEnv() === env) return
  }
  // The last good environment may start a run, never refuse one: anything else is checked with the shell's own answer.
  const fresh = await providerAuthStatus(provider, true)
  if (!fresh.ok && !fresh.unknown) throw new BillingGuardError(fresh.detail)
}
