import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './quick.css'
import { QuickPanel } from './pages/QuickPanel'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QuickPanel />
  </StrictMode>
)
