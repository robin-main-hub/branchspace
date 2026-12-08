# BranchSpace Design System (`DESIGN.md`)

> Single-file design token and UI craft specification grounded in `src/styles/tokens.css`.
> Inspired by the `awesome-design-md` convention so contributors and AI coding agents can produce visually consistent UI without external design files.

---

## 1. Visual Philosophy

- **Light-first, warm paper canvas**: Low-glare warm stone surface (`#F9F9F8`) with crisp white elevated cards (`#FFFFFF`) and subtle hairline borders (`rgba(24, 24, 27, 0.08)`).
- **Explicit dark mode**: Opt-in via `[data-theme="dark"]` on `:root`, using deep neutral charcoal (`#141413` canvas, `#1C1C1F` cards) so long AI research sessions stay comfortable.
- **Single disciplined accent**: Tailwind v4 orange (`#EA580C` light / `#FB923C` dark) reserved for active branches, streaming state, and primary highlights — never rainbow gradients.
- **Spatial clarity over chrome**: Borderless single-line chat composer, floating frosted dock, and half-moon connection handles that stay quiet at rest (`44px`) and expand smoothly on hover (`56px`).

---

## 2. Color Tokens

| Token | Light (`:root`) | Dark (`[data-theme="dark"]`) | Usage |
| --- | --- | --- | --- |
| `--bs-canvas` | `#F9F9F8` | `#141413` | Infinite canvas background |
| `--bs-dot` | `#D6D3D1` | `#292524` | Canvas dot grid |
| `--bs-card` | `#FFFFFF` | `#1C1C1F` | Node cards, modals, drawers |
| `--bs-well` | `#F4F4F5` | `#242428` | Inset wells, code blocks, metric tiles |
| `--bs-border` | `rgba(24, 24, 27, 0.08)` | `rgba(255, 255, 255, 0.09)` | Hairline borders and dividers |
| `--bs-ink` | `#18181B` | `#FAFAFA` | Primary text |
| `--bs-secondary` | `#52525B` | `#A1A1AA` | Secondary prose and metadata |
| `--bs-muted` | `#71717A` | `#71717A` | Captions, timestamps, placeholders |
| `--bs-cta` | `#18181B` | `#FAFAFA` | Primary CTA fill |
| `--bs-cta-text` | `#FFFFFF` | `#18181B` | Primary CTA label |
| `--bs-accent-hex` | `#EA580C` | `#FB923C` | Active edge, bar fills, highlight |
| `--bs-running-hex` | `#C2410C` | `#F97316` | Running/streaming indicator |
| `--bs-approval` | `#1D4ED8` | `#1D4ED8` | Tool approval & security callouts |

---

## 3. Typography

- **UI & Prose**: `"IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Inter", "SF Pro Text", sans-serif` (`--bs-font-ui`, weights 400 / 500 / 600 bundled via `@fontsource/ibm-plex-sans`).
- **Monospace**: `"SF Mono", ui-monospace, Menlo, Monaco, monospace` (`--bs-font-mono`).
- **Scale**:
  - Prose body: `15px` / `25px` line-height (`--bs-prose-size` / `--bs-prose-leading`)
  - UI controls: `13px` (`--bs-ui-size`)
  - Card headers: `12px` (`--bs-header-size`)
  - Code / numeric readouts: `13px` (`--bs-mono-size`)

---

## 4. Geometry, Elevation & Motion

- **Radii**: `--bs-radius-node: 16px`, `--bs-radius-dock: 16px`, `--bs-radius-quick: 18px`.
- **Node Shadow**: `0 1px 2px rgba(24, 24, 27, 0.04), 0 8px 24px rgba(24, 24, 27, 0.06)`.
- **Dock**: `48px` height, `backdrop-filter: blur(16px)` over `--bs-dock-bg`.
- **Easing**:
  - Spring: `cubic-bezier(0.22, 1, 0.36, 1)` (`--bs-spring`)
  - Drawer: `cubic-bezier(0.32, 0.72, 0, 1)` (`--bs-stack-ease-drawer`)

---

## 5. Component & Contribution Rules

1. **Always consume `--bs-*` CSS variables** — never hardcode raw light-only hex colors inside components.
2. **Keep inline Generative UI (`genui` / `openui` blocks) calm and token-native** — use `--bs-card`, `--bs-well`, `--bs-border`, and `--bs-accent` so streamed widgets blend seamlessly into chat cards.
3. **Preserve keyboard & accessibility ergonomics** — `Cmd/Ctrl+K` command palette, visible focus rings, semantic `<button type="button">` controls, and `role="status"` live feedback.
