import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowRight, Check, RefreshCw } from 'lucide-react'
import type { AuthStatus } from '@shared/types'
import { call, useOp } from '@/lib/api'
import { ClaudeMark, CodexMark } from '@/components/NewRun'
import { SubscriptionLogin } from '@/components/SubscriptionLogin'
import { useAction } from '@/components/toast'
import { Button, Card, CardHeader, Field, Input, Mark } from '@/components/ui'
import { cx } from '@/lib/cx'

export const WELCOMED_KEY = 'jarvis:welcomed'

export function Welcome() {
  const navigate = useNavigate()
  const act = useAction()
  const { data: auth, setData: setAuth } = useOp<AuthStatus>('auth_status', { refresh: true }, {})
  const { data: owner } = useOp<{ phone: string | null; slack: string | null }>('owner_get', {})
  const [installing, setInstalling] = useState(false)
  const [checking, setChecking] = useState(false)
  const [signIn, setSignIn] = useState<'claude' | 'codex' | null>(null)
  const [phone, setPhone] = useState('')
  const [slack, setSlack] = useState('')
  const [savedOwner, setSavedOwner] = useState(false)

  useEffect(() => {
    if (!owner) return
    setPhone(owner.phone ?? '')
    setSlack(owner.slack ?? '')
  }, [owner])

  const ready = !!(auth?.claude.ok || auth?.codex.ok)
  const missingClis = auth && (!auth.claude.installed || !auth.codex.installed)

  const finish = () => {
    try { localStorage.setItem(WELCOMED_KEY, '1') } catch { /* ignore storage errors */ }
    navigate('/chat', { replace: true })
  }

  const installClis = async () => {
    setInstalling(true)
    try {
      const result = await act(() => call<{ installed: string[]; auth: AuthStatus }>('auth_install_missing'), 'CLIs installed. Sign in below.')
      if (result) setAuth(result.auth)
    } finally {
      setInstalling(false)
    }
  }

  const saveOwner = () =>
    act(async () => {
      await call('owner_set', { phone, slack })
      setSavedOwner(true)
    }, 'Saved owner identity')

  return (
    <div className="mx-auto max-w-2xl space-y-6 py-6">
      <div className="flex items-center gap-3">
        <Mark className="size-9" />
        <div>
          <h1 className="text-xl font-semibold">Welcome to Jarvis</h1>
          <p className="text-sm text-fg-2">
            Local agent harness for your Claude Code and ChatGPT Codex subscriptions. Runs on your Mac with no API keys required.
          </p>
        </div>
      </div>

      <Card>
        <CardHeader
          title="1 · Connect an agent subscription"
          description="Sign in to at least one subscription to start running tasks. Pay-per-token API keys are never used."
          actions={
            <div className="flex items-center gap-2">
              {missingClis && (
                <Button size="sm" variant="primary" loading={installing} onClick={installClis}>
                  Install missing CLIs
                </Button>
              )}
              <Button
                size="sm"
                loading={checking}
                icon={<RefreshCw className="size-3.5" />}
                onClick={async () => {
                  setChecking(true)
                  setAuth(await call<AuthStatus>('auth_status', { refresh: true }))
                  setChecking(false)
                }}
              >
                Recheck
              </Button>
            </div>
          }
        />
        {signIn && (
          <div className="border-b border-line p-4">
            <SubscriptionLogin
              provider={signIn}
              onClose={() => setSignIn(null)}
              onDone={(info) => {
                if (info.state === 'connected') void call<AuthStatus>('auth_status', { refresh: true }).then(setAuth)
              }}
            />
          </div>
        )}
        <div className="divide-y divide-line">
          <div className="flex items-center justify-between gap-4 p-4">
            <div>
              <div className="flex items-center gap-2 text-sm font-medium">
                <ClaudeMark className="size-4" /> Claude Code
              </div>
              <div className="mt-1 flex items-center gap-1.5 text-xs">
                <span className={cx('size-1.5 rounded-full', auth?.claude.ok ? 'bg-green' : 'bg-fg-3')} />
                <span className="text-fg-2">{auth?.claude.detail ?? 'Checking…'}</span>
              </div>
            </div>
            {auth?.claude.ok ? (
              <span className="flex items-center gap-1 text-xs font-medium text-green">
                <Check className="size-3.5" /> Connected
              </span>
            ) : (
              <Button size="sm" disabled={!auth?.claude.installed} onClick={() => setSignIn('claude')}>
                Sign in with Claude
              </Button>
            )}
          </div>
          <div className="flex items-center justify-between gap-4 p-4">
            <div>
              <div className="flex items-center gap-2 text-sm font-medium">
                <CodexMark className="size-4" /> Codex (ChatGPT)
              </div>
              <div className="mt-1 flex items-center gap-1.5 text-xs">
                <span className={cx('size-1.5 rounded-full', auth?.codex.ok ? 'bg-green' : 'bg-fg-3')} />
                <span className="text-fg-2">{auth?.codex.detail ?? 'Checking…'}</span>
              </div>
            </div>
            {auth?.codex.ok ? (
              <span className="flex items-center gap-1 text-xs font-medium text-green">
                <Check className="size-3.5" /> Connected
              </span>
            ) : (
              <Button size="sm" disabled={!auth?.codex.installed} onClick={() => setSignIn('codex')}>
                Sign in with ChatGPT
              </Button>
            )}
          </div>
        </div>
      </Card>

      <Card>
        <CardHeader
          title="2 · Owner identity (optional)"
          description="Only needed if you plan to text Jarvis over iMessage or Slack. You can always set or change this later under Settings → Gateways."
          actions={
            <Button size="sm" onClick={saveOwner}>
              {savedOwner ? 'Saved' : 'Save'}
            </Button>
          }
        />
        <div className="grid grid-cols-2 gap-4 p-4">
          <Field label="Phone number (iMessage)" hint="With country code, e.g. +15551234567">
            <Input mono value={phone} onChange={(e) => { setPhone(e.target.value); setSavedOwner(false) }} placeholder="+15551234567" />
          </Field>
          <Field label="Slack member ID" hint="Profile → More → Copy member ID">
            <Input mono value={slack} onChange={(e) => { setSlack(e.target.value); setSavedOwner(false) }} placeholder="U0123ABCD" />
          </Field>
        </div>
      </Card>

      <div className="flex items-center justify-between pt-2">
        <button type="button" onClick={finish} className="text-sm text-fg-2 hover:text-fg">
          Skip for now
        </button>
        <Button variant="primary" onClick={finish} icon={<ArrowRight className="size-4" />}>
          {ready ? 'Start chatting' : 'Continue to Chat'}
        </Button>
      </div>
    </div>
  )
}
