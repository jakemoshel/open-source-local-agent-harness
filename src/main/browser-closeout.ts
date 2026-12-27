import type { McpServerEntry } from '@shared/types'

let browserMcpSdkPromise: Promise<[typeof import('@modelcontextprotocol/sdk/client/index.js'), typeof import('@modelcontextprotocol/sdk/client/streamableHttp.js')]> | null = null
function loadBrowserMcpSdk() {
  return (browserMcpSdkPromise ??= Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js')
  ]).catch((err) => {
    browserMcpSdkPromise = null
    throw err
  }))
}

type Tab = { page: number; close: (stillIdle: () => boolean) => Promise<boolean>; disconnect: () => Promise<void> }
const leases = new Map<string, { tab: Promise<Tab>; keep: boolean }>()
const timeout = 4000

async function open(entry: McpServerEntry | undefined, url: string): Promise<Tab> {
  if (!entry?.url || entry.enabled === false || (entry.type && entry.type !== 'http')) {
    throw new Error('Task tabs require the enabled BrowserOS HTTP connector.')
  }
  const [{ Client }, { StreamableHTTPClientTransport }] = await loadBrowserMcpSdk()
  const client = new Client({ name: 'jarvis-closeout', version: '1' })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }), { timeout })
    let session: string | undefined
    async function tabs(args: Record<string, unknown>) {
      const result = await client.callTool({ name: 'tabs', arguments: { ...args, ...(session ? { session } : {}) } }, undefined, { timeout })
      if (result.isError || !Array.isArray(result.content)) throw new Error('BrowserOS tab operation failed.')
      const handle = result._meta?.['com.browseros.neo/session']
      if (typeof handle === 'string') session = handle
      const first = result.content[0]
      return first?.type === 'text' && typeof first.text === 'string' ? first.text : ''
    }
    // Parse only the connector's first status block, never a page snapshot.
    const match = /^opened page ([1-9]\d*)(?:\r?\n|$)/.exec(await tabs({ action: 'new', url }))
    const page = Number(match?.[1])
    if (!Number.isSafeInteger(page)) throw new Error('BrowserOS did not confirm a task tab ID.')
    return {
      page,
      async close(stillIdle) {
        // A tab moved to the user's ownership or absent from this connection is not ours to close.
        const listed = (list: string) => list.split(/\r?\n/).some(line => line.startsWith(`[${page}] `))
        const list = await tabs({ action: 'list' })
        const own = /^Your tabs:\r?\n([\s\S]*?)(?=\r?\n\r?\n|$)/.exec(list)?.[1]
        if (!stillIdle()) return false
        if (!own || !listed(own)) return true
        const result = await tabs({ action: 'close', page })
        if (!result.split(/\r?\n/).includes(`closed page ${page}`) || listed(await tabs({ action: 'list' }))) throw new Error('BrowserOS did not confirm task tab closure.')
        return true
      },
      disconnect: () => client.close()
    }
  } catch (err) {
    await client.close().catch(() => undefined)
    throw err
  }
}

export async function openTaskTab(runId: string, entry: McpServerEntry | undefined, url: string): Promise<number> {
  if (leases.has(runId)) throw new Error('This run already has a task tab. Reuse it.')
  const lease = { tab: open(entry, url), keep: true }
  leases.set(runId, lease)
  try { return (await lease.tab).page }
  catch (err) {
    if (leases.get(runId) === lease) leases.delete(runId)
    throw err
  }
}

export function setTaskTabDisposable(runId: string, disposable: boolean): boolean {
  const lease = leases.get(runId)
  if (!lease) return false
  lease.keep = !disposable
  return true
}

export function hasDisposableTaskTab(runId: string): boolean {
  return leases.get(runId)?.keep === false
}

export async function closeTaskBrowser(runId: string, stillIdle = () => true): Promise<void> {
  const lease = leases.get(runId)
  if (!lease) return
  const tab = await lease.tab.catch(() => null)
  let done = true
  try {
    if (tab && !lease.keep) done = await tab.close(() => stillIdle() && !lease.keep)
  } finally {
    if (done) {
      leases.delete(runId)
      await tab?.disconnect()
    }
  }
}
