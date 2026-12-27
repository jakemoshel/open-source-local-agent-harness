import { lazy, useEffect } from 'react'
import type { AuthStatus, HarnessConfig } from '@shared/types'
import { Navigate, Route, Routes, useNavigate } from 'react-router-dom'
import { Shell } from './components/Shell'
import { ea, useOp } from './lib/api'
import { Chat } from './pages/Chat'
import { WELCOMED_KEY } from './pages/Welcome'

// Chat is the landing page; everything else loads on first visit to keep startup light.
const Overview = lazy(() => import('./pages/Overview').then((m) => ({ default: m.Overview })))
const Runs = lazy(() => import('./pages/Runs').then((m) => ({ default: m.Runs })))
const RunDetail = lazy(() => import('./pages/RunDetail').then((m) => ({ default: m.RunDetail })))
const Schedules = lazy(() => import('./pages/Schedules').then((m) => ({ default: m.Schedules })))
const Gateways = lazy(() => import('./pages/Gateways').then((m) => ({ default: m.Gateways })))
const Integrations = lazy(() => import('./pages/Integrations').then((m) => ({ default: m.Integrations })))
const Skills = lazy(() => import('./pages/Skills').then((m) => ({ default: m.Skills })))
const Meetings = lazy(() => import('./pages/Meetings').then((m) => ({ default: m.Meetings })))
const Memory = lazy(() => import('./pages/Memory').then((m) => ({ default: m.Memory })))
const Env = lazy(() => import('./pages/Env').then((m) => ({ default: m.Env })))
const Settings = lazy(() => import('./pages/Settings').then((m) => ({ default: m.Settings })))
const Import = lazy(() => import('./pages/Import').then((m) => ({ default: m.Import })))
const SystemPage = lazy(() => import('./pages/System').then((m) => ({ default: m.SystemPage })))
const Terminal = lazy(() => import('./pages/Terminal').then((m) => ({ default: m.Terminal })))
const Activity = lazy(() => import('./pages/Activity').then((m) => ({ default: m.Activity })))
const Calendar = lazy(() => import('./pages/Calendar').then((m) => ({ default: m.Calendar })))
const Welcome = lazy(() => import('./pages/Welcome').then((m) => ({ default: m.Welcome })))

function Landing() {
  const welcomed = (() => { try { return localStorage.getItem(WELCOMED_KEY) === '1' } catch { return false } })()
  const { data: auth } = useOp<AuthStatus>('auth_status', {}, {})
  if (welcomed) return <Navigate to="/chat" replace />
  if (!auth) return null
  if (auth.claude.ok || auth.codex.ok) {
    try { localStorage.setItem(WELCOMED_KEY, '1') } catch { /* ignore */ }
    return <Navigate to="/chat" replace />
  }
  return <Navigate to="/welcome" replace />
}

function useTheme() {
  const { data } = useOp<HarnessConfig>('config_get', {}, { refreshOn: ['config:changed'] })
  const theme = data?.ui.theme ?? 'light'
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => (document.documentElement.dataset.theme = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme)
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme])
}

export function App() {
  const navigate = useNavigate()
  useEffect(() => ea.onNavigate((p) => navigate(p)), [navigate])
  useTheme()
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route index element={<Landing />} />
        <Route path="welcome" element={<Welcome />} />
        <Route path="chat" element={<Chat />} />
        <Route path="chat/:key" element={<Chat />} />
        <Route path="overview" element={<Overview />} />
        <Route path="runs" element={<Runs />} />
        <Route path="runs/:id" element={<RunDetail />} />
        <Route path="schedules" element={<Schedules />} />
        <Route path="calendar" element={<Calendar />} />
        <Route path="gateways" element={<Gateways />} />
        <Route path="integrations" element={<Integrations />} />
        <Route path="skills" element={<Skills />} />
        <Route path="meetings" element={<Meetings />} />
        <Route path="memory" element={<Memory />} />
        <Route path="env" element={<Env />} />
        <Route path="settings" element={<Settings />} />
        <Route path="system" element={<SystemPage />} />
        <Route path="import" element={<Import />} />
        <Route path="activity" element={<Activity />} />
        <Route path="terminal" element={<Terminal />} />
        <Route path="*" element={<Navigate to="/" />} />
      </Route>
    </Routes>
  )
}
