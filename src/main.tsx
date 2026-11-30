import '@xyflow/react/dist/style.css'
import 'katex/dist/katex.min.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles/tokens.css'
import './styles/canvas.css'

const root = document.querySelector('#root')
if (!(root instanceof HTMLElement)) {
  throw new Error('Missing #root')
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
