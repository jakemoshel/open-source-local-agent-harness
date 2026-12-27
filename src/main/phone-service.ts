import { createServer, type IncomingMessage, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { digest, read, write } from './phone-storage'

const gzipAsync = promisify(gzip)
const GZIP_MIN_BYTES = 1024

function acceptsGzip(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header.join(',') : header
  if (!raw) return false
  for (const part of raw.split(',')) {
    const [enc, ...params] = part.trim().toLowerCase().split(';')
    if (enc.trim() !== 'gzip') continue
    const q = params.map(p => p.trim()).find(p => p.startsWith('q='))
    if (!q) return true
    const val = Number(q.slice(2))
    return Number.isFinite(val) && val > 0
  }
  return false
}
interface PhoneDependencies {
  home: string; legacy?: string
  webhook?: { secret: () => string | undefined; accept: (id: string, body: unknown) => unknown }
  remote: (method: string, url: URL, body: () => Promise<Record<string, unknown>>, signal: AbortSignal) => Promise<unknown>
}
const OWNER_TOKEN = 'owner'
class HttpError extends Error { constructor(public status: number, message: string) { super(message) } }
const fail = (status: number, message: string): never => { throw new HttpError(status, message) }
export class PhoneService {
  server?: Server; error: string | null = null; requests = 0
  constructor(public d: PhoneDependencies) {}
  migrate(): void {
    const file = join(this.d.home, 'tokens.json')
    if (!existsSync(file)) write(file, this.d.legacy ? read(join(this.d.legacy, 'tokens.json'), {}) : {})
  }
  pair(): string { const token = randomBytes(32).toString('hex'); write(join(this.d.home, 'tokens.json'), { [OWNER_TOKEN]: digest(token) }); return token }
  async start(port = 8765): Promise<void> {
    // Bind before importing: an old service still using 8765 must block cutover.
    this.server = createServer((req, res) => {
      if (this.requests >= 8) { res.writeHead(503, { 'Connection': 'close' }); res.end(JSON.stringify({ detail: 'Phone service busy; retry shortly.' })); return }
      // Aborts when the response ends or the client goes away, so a long poll never outlives its phone.
      const closed = new AbortController()
      this.requests++; res.once('close', () => { this.requests--; closed.abort() })
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Type', 'application/json'); res.setHeader('Vary', 'Accept-Encoding')
      void this.route(req, closed.signal).then(async result => {
        if (closed.signal.aborted || res.destroyed || res.writableEnded) return
        const payload = Buffer.from(JSON.stringify(result))
        if (payload.length >= GZIP_MIN_BYTES && acceptsGzip(req.headers['accept-encoding'])) {
          const compressed = await gzipAsync(payload)
          if (closed.signal.aborted || res.destroyed || res.writableEnded) return
          res.setHeader('Content-Encoding', 'gzip')
          res.end(compressed)
        } else {
          res.end(payload)
        }
      }).catch(e => {
        if (closed.signal.aborted || res.destroyed || res.writableEnded) return
        res.statusCode = e instanceof HttpError ? e.status : 503
        res.end(JSON.stringify({ detail: e instanceof HttpError ? e.message : 'Phone service unavailable. Check the Mac diagnostics.' }))
      })
    })
    this.server.on('error', () => { this.error = 'Phone listener failed' })
    this.server.requestTimeout = 120_000; this.server.headersTimeout = 15_000
    await new Promise<void>((resolve, reject) => { this.server!.once('error', reject); this.server!.listen(port, '127.0.0.1', resolve) })
    try { this.migrate() } catch (e) { this.stop(); throw e }
  }
  stop(): void { this.server?.close(); this.server?.closeAllConnections() }
  async body(req: IncomingMessage, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = []; let size = 0
    for await (const chunk of req) { size += chunk.length; if (size > limit) fail(413, 'Request too large'); chunks.push(chunk) }
    return Buffer.concat(chunks)
  }
  async route(req: IncomingMessage, signal = new AbortController().signal): Promise<unknown> {
    const origin = req.headers.origin
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) fail(403, 'Cross-origin request denied')
    const url = new URL(req.url ?? '/', 'http://localhost'); const method = req.method
    if (url.pathname === '/v1/jarvis/webhook' && this.d.webhook) {
      if (method !== 'POST') fail(405, 'Use POST')
      const secret = this.d.webhook.secret()
      const header = req.headers.authorization
      if (!secret || secret.length < 32 || !header?.startsWith('Bearer ') ||
          !timingSafeEqual(Buffer.from(digest(header.slice(7))), Buffer.from(digest(secret)))) fail(401, 'Invalid webhook credentials')
      const id = req.headers['x-jarvis-event-id']
      if (typeof id !== 'string' || !/^[A-Za-z0-9:_./-]{1,160}$/.test(id)) return fail(422, 'Set a stable X-Jarvis-Event-Id')
      return this.d.webhook.accept(id, await this.json(req, 64 * 1024))
    }
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '')
    const hash = Buffer.from(digest(token)), stored = read<Record<string, unknown>>(join(this.d.home, 'tokens.json'), {})[OWNER_TOKEN]
    if (token.length < 32 || typeof stored !== 'string' || stored.length !== hash.length || !timingSafeEqual(Buffer.from(stored), hash)) fail(401, 'Pair with your Mac to continue.')
    if (url.pathname.startsWith('/v1/jarvis/')) {
      try { return await this.d.remote(method ?? 'GET', url, () => this.json(req), signal) } catch (e) {
        if (e instanceof HttpError) throw e
        const status = (e as { status?: unknown }).status
        if (typeof status === 'number' && status >= 400 && status < 500) fail(status, String((e as Error).message).slice(0, 500))
        return fail(503, 'Jarvis could not complete that request. Check the Mac.')
      }
    }
    return fail(404, 'Not found')
  }
  async json(req: IncomingMessage, limit = 1_000_000): Promise<any> { try { const value = JSON.parse((await this.body(req, limit)).toString()); if (!value || typeof value !== 'object' || Array.isArray(value)) fail(422, 'Invalid JSON'); return value } catch (e) { if (e instanceof HttpError) throw e; return fail(422, 'Invalid JSON') } }
}
