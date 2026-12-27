import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { LineFramer } from '@shared/jsonl'
import { AsyncQueue } from './steering'

interface RpcNotification { method: string; params: Record<string, any> }

/** One local app-server per run; stdin/stdout never leave this machine. */
export class CodexRpc {
  readonly events = new AsyncQueue<RpcNotification>()
  private child: ChildProcessWithoutNullStreams
  private nextId = 0
  private closed = false
  private stderrTail = ''
  private pending = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>()
  /** Answers the app-server's own requests (approvals). Returning undefined refuses one Jarvis has no answer for. */
  onRequest?: (method: string, params: Record<string, any>) => Promise<unknown>
  /** Sees every notification as it is read, before any request that follows it is answered (the event queue lags behind). */
  onNotification?: (msg: RpcNotification) => void

  constructor(bin: string, env: Record<string, string>, cwd: string, overrides: string[] = []) {
    this.child = spawn(bin, ['app-server', '-c', 'forced_login_method="chatgpt"', ...overrides.flatMap(value => ['-c', value])], { env, cwd, stdio: 'pipe' })
    const onLine = (line: string) => {
      // The app-server speaks JSON-RPC on stdout; anything else (a stray log line) is not a protocol error.
      if (!line.trimStart().startsWith('{')) return
      let msg: any
      try {
        msg = JSON.parse(line)
      } catch {
        // V8's parse error can quote transcript or prompt text.
        this.fail(new Error(`Invalid Codex app-server message: SyntaxError: invalid JSON (frame length ${Buffer.byteLength(line)} bytes)`))
        return
      }
      try {
        if (!msg || typeof msg !== 'object') return
        // Readers index params directly; a notification without them must not crash the run.
        if (msg.method && (!msg.params || typeof msg.params !== 'object')) msg.params = {}
        if (msg.method && msg.id !== undefined) {
          void this.answer(msg.id, msg.method, msg.params)
        } else if (msg.id !== undefined) {
          const p = this.pending.get(msg.id)
          if (!p) return
          this.pending.delete(msg.id)
          clearTimeout(p.timer)
          if (msg.error) p.reject(new Error(`${msg.error.message} (${msg.error.code})`))
          else p.resolve(msg.result)
        } else if (msg.method && !this.closed) {
          this.onNotification?.(msg)
          this.events.push(msg)
        }
      } catch (err) {
        this.fail(new Error(`Codex app-server message handler failed: ${String(err)}`))
      }
    }
    // JSON Lines frames end at LF. Unicode separators are legal inside JSON strings.
    const framer = new LineFramer()
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => {
      for (const line of framer.push(chunk)) onLine(line.replace(/\r$/, ''))
    })
    this.child.stdout.on('end', () => { if (framer.pendingLength) onLine(framer.take()) })
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-2000) })
    this.child.stdin.on('error', (err) => this.fail(err))
    this.child.on('error', (err) => this.fail(new Error(`Could not start Codex app-server: ${err.message}`)))
    this.child.on('close', (code) => {
      if (!this.closed) this.fail(new Error(`Codex app-server exited (${code}) before the turn completed${this.stderrDetail()}`))
    })
  }

  private async answer(id: number | string, method: string, params: Record<string, any>): Promise<void> {
    let reply: unknown
    try {
      const result = await this.onRequest?.(method, params)
      reply = result === undefined ? { id, error: { code: -32601, message: `${method} is not supported by Jarvis` } } : { id, result }
    } catch (err) {
      reply = { id, error: { code: -32603, message: (err as Error).message } }
    }
    // The run may have ended while a person was deciding; there is nobody left to answer.
    if (!this.closed) try { this.write(reply) } catch { /* closed meanwhile */ }
  }

  private stderrDetail(): string {
    const tail = this.stderrTail.trim().split('\n').filter(Boolean).slice(-3).join(' | ')
    return tail ? `: ${tail.slice(-500)}` : ''
  }

  private write(msg: unknown): void {
    if (this.closed) throw new Error('Codex app-server is closed')
    this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Codex app-server is closed'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Codex ${method} timed out; delivery is unknown. Check the run before resending.`))
      }, 60_000)
      this.pending.set(id, { resolve, reject, timer })
      try { this.write({ id, method, params }) } catch (err) { this.fail(err as Error) }
    })
  }

  notify(method: string, params: unknown): void { this.write({ method, params }) }

  private fail(err: Error): void {
    if (this.closed) return
    this.close(err)
  }

  /** Without an error the event stream ends normally; with one, readers see why the server went away. */
  close(err?: Error): void {
    if (this.closed) return
    this.closed = true
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err ?? new Error('Codex app-server closed')) }
    this.pending.clear()
    this.events.end(err)
    try { this.child.stdin.end() } catch { /* already gone */ }
    // Codex rotates its refresh token and then writes auth.json; a kill in between logs the subscription out. A normal close
    // lets the app-server exit on end of input; it is signalled only if it lingers, or at once after a protocol failure.
    const running = () => this.child.exitCode === null && this.child.signalCode === null
    const term = setTimeout(() => { if (running()) this.child.kill('SIGTERM') }, err ? 0 : CodexRpc.EXIT_GRACE_MS)
    const kill = setTimeout(() => { if (running()) this.child.kill('SIGKILL') }, (err ? 0 : CodexRpc.EXIT_GRACE_MS) + 3000)
    term.unref()
    kill.unref()
    this.child.once('close', () => { clearTimeout(term); clearTimeout(kill) })
  }

  get isClosed(): boolean { return this.closed }

  static EXIT_GRACE_MS = Number(process.env.JARVIS_CODEX_EXIT_GRACE_MS ?? 10_000)
}
