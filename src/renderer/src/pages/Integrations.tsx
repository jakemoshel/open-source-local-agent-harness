import { useEffect, useState } from 'react'
import { Blocks, KeyRound, Pencil, Plus, Trash2, Zap } from 'lucide-react'
import type { McpServerEntry } from '@shared/types'
import { call, useOp } from '@/lib/api'
import { Badge, Button, Card, CardHeader, Empty, ErrorNote, Field, Input, Modal, PageHeader, Switch, Textarea } from '@/components/ui'
import { useAction } from '@/components/toast'

const cleanName = (n: string) => n.trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')

function Editor({ name: initialName, server, onClose }: { name: string; server: McpServerEntry; onClose: () => void }) {
  const [name, setName] = useState(initialName)
  const [json, setJson] = useState(JSON.stringify(server, null, 2))
  const [error, setError] = useState<string | null>(null)
  const save = async () => {
    try {
      const parsed = JSON.parse(json) as McpServerEntry & { mcpServers?: Record<string, McpServerEntry> }
      if (parsed.mcpServers) {
        for (const [n, s] of Object.entries(parsed.mcpServers)) await call('mcp_upsert', { name: n, server: s })
      } else {
        await call('mcp_upsert', { name, server: parsed })
        // Saved under the same cleaned name the harness uses ("Google Calendar" → "Google-Calendar"), so a rename that
        // only changes spacing must not delete what was just saved.
        if (initialName && initialName !== cleanName(name)) await call('mcp_delete', { name: initialName })
      }
      onClose()
    } catch (err) {
      setError((err as Error).message)
    }
  }
  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={initialName ? `Edit ${initialName}` : 'Add MCP server'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={save}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <ErrorNote error={error} />
        <Field label="Name">
          <Input mono value={name} onChange={(e) => setName(e.target.value)} placeholder="github" />
        </Field>
        <Field
          label="Config (JSON)"
          hint={
            <>
              stdio: <code>{'{"command":"npx","args":["-y","pkg"],"env":{}}'}</code> · remote: <code>{'{"type":"http","url":"https://…","headers":{}}'}</code> · You can also paste a whole{' '}
              <code>{'{"mcpServers":{…}}'}</code> block from Claude Code or Cursor. Optional <code>"providers":["claude"]</code>.
            </>
          }
        >
          <Textarea mono rows={12} value={json} onChange={(e) => setJson(e.target.value)} />
        </Field>
      </div>
    </Modal>
  )
}

interface McpLogin { server: string; provider: 'claude' | 'codex'; state: string; url: string | null; detail: string }

/** OAuth for a remote server: one link per CLI that uses it, and a box for the redirect address when approved elsewhere. */
function Connect({ name, onClose }: { name: string; onClose: () => void }) {
  const [logins, setLogins] = useState<McpLogin[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [callback, setCallback] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    call<{ logins: McpLogin[] }>('mcp_connect', { name }).then((r) => live && setLogins(r.logins), (err) => live && setError((err as Error).message))
    return () => { live = false }
  }, [name])
  // Approval on this Mac completes by itself; keep the list current.
  useEffect(() => {
    if (!logins?.some((l) => l.state === 'waiting')) return
    const t = window.setInterval(() => void call<McpLogin[]>('mcp_logins').then((all) => setLogins((cur) => cur?.map((l) => all.find((a) => a.server === l.server && a.provider === l.provider) ?? l) ?? cur), () => undefined), 3000)
    return () => window.clearInterval(t)
  }, [logins])
  const submit = async () => {
    setBusy(true)
    try {
      const done = await call<McpLogin>('mcp_connect_callback', { url: callback.trim() })
      setLogins((cur) => cur?.map((l) => (l.provider === done.provider ? done : l)) ?? cur)
      setCallback('')
      setError(null)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open onClose={onClose} title={`Connect ${name}`} footer={<Button onClick={onClose}>Done</Button>}>
      <div className="space-y-4 text-sm">
        <ErrorNote error={error} />
        {!logins && !error && <div className="text-fg-3">Starting sign-in…</div>}
        {logins?.map((l) => (
          <div key={l.provider} className="space-y-1">
            <div className="flex items-center gap-2 font-medium">
              {l.provider === 'claude' ? 'Claude' : 'Codex'}
              <Badge tone={l.state === 'connected' ? 'green' : l.state === 'waiting' ? 'blue' : 'red'}>{l.state}</Badge>
            </div>
            {l.state === 'waiting' && l.url ? (
              <a href={l.url} target="_blank" rel="noreferrer" className="block truncate text-xs text-accent underline">Open the sign-in page</a>
            ) : (
              <div className="text-xs text-fg-3">{l.detail}</div>
            )}
          </div>
        ))}
        {logins?.some((l) => l.state === 'waiting') && (
          <Field label="Approved on another device?" hint="The last page fails to load there because it points at this Mac. Paste its full address.">
            <div className="flex gap-2">
              <Input mono value={callback} onChange={(e) => setCallback(e.target.value)} placeholder="http://localhost:…/callback?code=…" />
              <Button variant="primary" disabled={!callback.trim() || busy} onClick={submit}>Finish</Button>
            </div>
          </Field>
        )}
      </div>
    </Modal>
  )
}

export function Integrations() {
  const { data } = useOp<Record<string, McpServerEntry>>('mcp_list', {}, { refreshOn: ['config:changed'] })
  const [editing, setEditing] = useState<{ name: string; server: McpServerEntry } | null>(null)
  const [connecting, setConnecting] = useState<string | null>(null)
  const act = useAction()
  const entries = Object.entries(data ?? {})
  return (
    <>
      <PageHeader
        title="Integrations"
        description="MCP servers on every run."
        actions={
          <Button variant="primary" icon={<Plus className="size-3.5" />} onClick={() => setEditing({ name: '', server: { command: '', args: [] } })}>
            Add server
          </Button>
        }
      />
      <Card className="mb-6">
        <CardHeader
          title={
            <span className="flex items-center gap-2">
              <Zap className="size-4" /> harness <Badge>built-in</Badge>
            </span>
          }
          description="Lets Jarvis manage itself. Always on."
        />
      </Card>
      <Card>
        {entries.length ? (
          <div className="divide-y divide-line">
            {entries.map(([name, s]) => (
              <div key={name} className="flex items-center gap-4 px-4 py-3">
                <Blocks className="size-4 text-fg-3" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {name}
                    <Badge>{s.url ? (s.type ?? 'http') : 'stdio'}</Badge>
                    {s.providers?.map((p) => (
                      <Badge key={p} tone="blue">
                        {p} only
                      </Badge>
                    ))}
                  </div>
                  <div className="truncate font-mono text-xs text-fg-3">{s.url ?? `${s.command} ${(s.args ?? []).join(' ')}`}</div>
                </div>
                {s.url && s.enabled !== false && (
                  <Button size="sm" icon={<KeyRound className="size-3.5" />} title="Sign in with OAuth for each agent that uses it" onClick={() => setConnecting(name)}>
                    Connect
                  </Button>
                )}
                <Switch checked={s.enabled !== false} onChange={(v) => act(() => call('mcp_upsert', { name, server: { ...s, enabled: v } }))} />
                <Button variant="ghost" size="sm" onClick={() => setEditing({ name, server: s })}>
                  <Pencil className="size-3.5" />
                </Button>
                <Button variant="ghost" size="sm" onClick={() => confirm(`Remove ${name}?`) && act(() => call('mcp_delete', { name }), 'Removed')}>
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <Empty icon={<Blocks className="size-4" />} title="No MCP servers" description="Add one or import from Hermes." />
        )}
      </Card>
      {editing && <Editor name={editing.name} server={editing.server} onClose={() => setEditing(null)} />}
      {connecting && <Connect name={connecting} onClose={() => setConnecting(null)} />}
    </>
  )
}
