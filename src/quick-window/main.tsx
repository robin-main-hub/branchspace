import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource/ibm-plex-sans/400.css'
import '@fontsource/ibm-plex-sans/500.css'
import '@fontsource/ibm-plex-sans/600.css'
import { QuickWindowApp } from './QuickWindowApp'
import '../styles/tokens.css'
import '../styles/canvas.css'

const root = document.querySelector('#root')
if (!(root instanceof HTMLElement)) {
  throw new Error('Missing #root')
}

createRoot(root).render(
  <StrictMode>
    <QuickWindowApp />
  </StrictMode>,
)
