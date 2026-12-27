import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import './index.css'
import { App } from './App'
import { ToastProvider } from './components/toast'

const QuickPanel = lazy(() => import('./pages/QuickPanel').then((m) => ({ default: m.QuickPanel })))

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <HashRouter>
      <ToastProvider>
        {location.hash === '#/quick' ? <Suspense fallback={null}><QuickPanel /></Suspense> : <App />}
      </ToastProvider>
    </HashRouter>
  </StrictMode>
)
