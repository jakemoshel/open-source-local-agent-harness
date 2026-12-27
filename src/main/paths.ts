import { execFileSync, spawn } from 'node:child_process'
import { accessSync, chmodSync, constants, mkdirSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export const HOME = process.env.JARVIS_HOME ?? join(homedir(), '.jarvis')

export const paths = {
  home: HOME,
  config: join(HOME, 'config.json'),
  schedules: join(HOME, 'schedules.json'),
  mcp: join(HOME, 'mcp.json'),
  env: join(HOME, '.env'),
  soul: join(HOME, 'SOUL.md'),
  memories: join(HOME, 'memories'),
  skills: join(HOME, 'skills'),
  data: join(HOME, 'data'),
  db: join(HOME, 'data', 'harness.db'),
  logs: join(HOME, 'logs'),
  backups: join(HOME, 'backups'),
  socket: Buffer.byteLength(join(HOME, 'control.sock')) < 100 ? join(HOME, 'control.sock') : join(tmpdir(), `jarvis-${createHash('sha1').update(HOME).digest('hex').slice(0, 10)}.sock`)
}

export function ensureDirs(): void {
  for (const d of [paths.home, paths.memories, paths.skills, paths.data, paths.logs, paths.backups]) {
    mkdirSync(d, { recursive: true })
  }
  // Holds .env, the control socket and transcripts: owner only.
  chmodSync(paths.home, 0o700)
}

export function expandHome(p: string): string {
  return p.startsWith('~/') || p === '~' ? join(homedir(), p.slice(1)) : p
}

let loginEnvCache: Record<string, string> | null = null
let loginPath: string | null = null
/** Whether the login shell has reported, failed or neither yet. Only 'answered' makes loginEnvCache its own report. */
let loginShellState: 'waiting' | 'failed' | 'answered' = 'waiting'
let loginEnvLoad: Promise<void> | null = null

const LOGIN_ENV_ARGS = ['-ilc', 'printf "__ENV_START__"; env -0']
// Interactive shells ignore SIGTERM, so the default signal would let a stalled rc file outlive the timeout.
const LOGIN_ENV_OPTS = { encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 } as const
const loginShell = () => process.env.SHELL || '/bin/zsh'

function parseLoginEnv(out: string): Record<string, string> {
  const body = out.split('__ENV_START__').pop() ?? ''
  const env: Record<string, string> = {}
  for (const pair of body.split('\0')) {
    const i = pair.indexOf('=')
    if (i > 0) env[pair.slice(0, i)] = pair.slice(i + 1)
  }
  for (const k of ['PWD', 'OLDPWD', 'SHLVL', '_']) delete env[k]
  return env
}

/** Encrypts what is kept on disk. Both reject when the system offers no real encryption. */
export interface LoginEnvVault {
  encrypt: (text: string) => Promise<Buffer>
  decrypt: (data: Buffer) => Promise<string>
}

const lastGoodFile = join(paths.data, 'login-env.enc')
/** How long a run waits for a Keychain that is asking the owner. An answer that comes later is still used. */
const VAULT_TIMEOUT = 2000
let lastGoodLoad: Promise<void> = Promise.resolve()

/**
 * Keeps the environment the login shell last reported, encrypted, for the next start. It can hold secrets the rc files
 * export, so without a working vault nothing is kept and every start waits for the shell.
 */
export function keepLoginEnv(vault: LoginEnvVault): void {
  let saved = ''
  const read = (async () => {
    const text = await vault.decrypt(await readFile(lastGoodFile))
    const last = JSON.parse(text) as { shell: string; env: Record<string, string>; inherited: string[] }
    if (last.shell !== loginShell() || !last.env.PATH) return
    saved = text
    if (loginShellState === 'answered') return
    // What the shell only passed through (SSH_AUTH_SOCK, TMPDIR) belongs to the session it was read in: this one's wins.
    for (const k of last.inherited) last.env[k] = process.env[k] ?? last.env[k]
    setLoginEnv(last.env)
  })().catch(() => { /* never saved, damaged or locked: wait for the shell */ })
  let timer: NodeJS.Timeout
  lastGoodLoad = Promise.race([read, new Promise<void>((resolve) => { timer = setTimeout(resolve, VAULT_TIMEOUT) })])
    .finally(() => clearTimeout(timer))
  void Promise.all([read, loadLoginEnv()]).then(async () => {
    if (loginShellState !== 'answered') return
    await new Promise((resolve) => setImmediate(resolve))
    const env = loginEnv()
    const inherited = Object.keys(env).filter((k) => k !== 'PATH' && env[k] === process.env[k])
    const text = JSON.stringify({ shell: loginShell(), env, inherited })
    if (text === saved) return
    const tmp = `${lastGoodFile}.tmp`, data = await vault.encrypt(text)
    await mkdir(paths.data, { recursive: true })
    await rm(tmp, { force: true })
    await writeFile(tmp, data, { mode: 0o600, flag: 'wx' })
    await rename(tmp, lastGoodFile)
  }).catch(() => { /* the next start waits for the shell instead */ })
}

/** Environment and PATH change together, so no caller sees a mix. */
function setLoginEnv(env: Record<string, string>): void {
  loginEnvCache = env
  loginPath = null
}

/** Takes the shell's answer, null when it failed. A failure says nothing about the environment, so the last good one stays. */
function settleLoginEnv(out: string | null): void {
  if (loginShellState !== 'waiting') return
  const env = parseLoginEnv(out ?? '')
  loginShellState = out?.includes('__ENV_START__') && env.PATH ? 'answered' : 'failed'
  if (!loginEnvCache || (loginShellState === 'answered' && !isDeepStrictEqual(env, loginEnvCache))) setLoginEnv(env)
}

/** Reads the login shell's environment without blocking. Await it before loginEnv(), which(), agentEnv() or a CLI lookup; never rejects. */
export function loadLoginEnv(): Promise<void> {
  if (loginShellState === 'answered') return Promise.resolve()
  loginEnvLoad ??= new Promise<void>((resolve) => {
    let timer: NodeJS.Timeout | undefined
    const done = (out: string | null) => { clearTimeout(timer); settleLoginEnv(out); loginPath = null; loginPathSource = null; whichCache.clear(); resolve() }
    try {
      // Its own process group, so a timeout also ends the command a stalled rc file is waiting for.
      const child = spawn(loginShell(), LOGIN_ENV_ARGS, { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
      const stop = () => {
        // A shell that already exited left only processes it meant to keep running.
        if (child.pid && child.exitCode === null && child.signalCode === null) try { process.kill(-child.pid, LOGIN_ENV_OPTS.killSignal) } catch { /* it just exited */ }
        child.stdout.destroy()
        done(null)
      }
      timer = setTimeout(stop, LOGIN_ENV_OPTS.timeout)
      let out = ''
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { if ((out += chunk).length > LOGIN_ENV_OPTS.maxBuffer) stop() })
      child.on('error', () => done(null))
      child.on('close', (code) => done(code === 0 ? out : null))
    } catch {
      done(null)
    }
  })
  return loginEnvLoad.then(() => loginShellState === 'answered' ? undefined : lastGoodLoad)
}

/**
 * For work the owner is waiting on: resolves as soon as the last good environment is read, while loadLoginEnv() refreshes it.
 * Waits for the shell when there is none. Never rejects.
 */
export function lastGoodLoginEnv(): Promise<void> {
  const loading = loadLoginEnv()
  return loginEnvCache && loginShellState !== 'failed' ? Promise.resolve() : Promise.race([loading, lastGoodLoad.then(() => loginEnvCache ? undefined : loading)])
}

/** Blocks on the login shell when nothing is known yet, so a caller that cannot wait still gets the right environment. */
export function loginEnv(): Record<string, string> {
  if (!loginEnvCache) {
    try {
      settleLoginEnv(execFileSync(loginShell(), LOGIN_ENV_ARGS, LOGIN_ENV_OPTS))
    } catch {
      settleLoginEnv(null)
    }
    loginPath = null
    loginPathSource = null
    whichCache.clear()
  }
  return loginEnvCache!
}

let loginPathSource: string | null = null
export function resolveLoginPath(): string {
  const found = loginEnv().PATH || process.env.PATH || ''
  if (loginPath !== null && loginPathSource === found) return loginPath
  const fallback = [
    join(HOME, 'cli/bin'),
    join(homedir(), '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ]
  loginPathSource = found
  loginPath = Array.from(new Set([...found.split(':'), ...fallback])).filter(Boolean).join(':')
  return loginPath
}

const WHICH_POSITIVE_TTL_MS = 60_000
const WHICH_NEGATIVE_TTL_MS = 2_000
const WHICH_CACHE_MAX = 256
const whichCache = new Map<string, { path: string | null; expiresAt: number }>()

/** Clears cached PATH lookups (call after installing/updating CLIs or changing PATH). */
export function clearWhichCache(bin?: string): void {
  if (bin === undefined) { whichCache.clear(); return }
  const prefix = `${bin}\0`
  for (const key of whichCache.keys()) if (key.startsWith(prefix)) whichCache.delete(key)
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Same answer as /usr/bin/which, without a process: every run start resolves the CLIs. */
export function which(bin: string, opts?: string | { verify?: boolean; path?: string }): string | null {
  const verify = typeof opts === 'object' ? !!opts?.verify : false
  const explicitPath = typeof opts === 'string' ? opts : opts?.path
  const searchPath = bin.includes('/') ? '' : (explicitPath ?? resolveLoginPath())
  const key = `${bin}\0${searchPath}`
  const now = Date.now()
  const hit = whichCache.get(key)
  if (hit && now < hit.expiresAt) {
    if (!verify || hit.path === null || isExecutableFile(hit.path)) return hit.path
    whichCache.delete(key)
  }
  const candidates = bin.includes('/') ? [bin] : searchPath.split(':').map((dir) => `${dir}/${bin}`)
  let found: string | null = null
  for (const path of candidates) {
    if (isExecutableFile(path)) { found = path; break }
  }
  if (whichCache.size >= WHICH_CACHE_MAX && !whichCache.has(key)) whichCache.clear()
  whichCache.set(key, { path: found, expiresAt: now + (found ? WHICH_POSITIVE_TTL_MS : WHICH_NEGATIVE_TTL_MS) })
  return found
}
