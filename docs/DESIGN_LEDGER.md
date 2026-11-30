# BranchSpace — Design Research & Decision Ledger (Frozen v2)

## 1. Design Brief
- **Product**: BranchSpace, a native macOS (Tauri v2) infinite branching AI canvas desktop workspace.
- **Visual Direction**: Light-first studio paper workbench with crisp monochrome chrome and one disciplined warm-orange accent reserved strictly for connection handles, active data flow, running generation bars, and inline AI text selection.
- **References**:
  - Refero Style 1 (Primary): **Grida — artboards after hours** (`42f63346-6870-4cf3-bfbb-bc36d54c7696`) — `#fafafa` studio paper, `#181818` ink, hairline `#e5e5e5` borders, neutral chrome letting content carry color.
  - Refero Style 2 (Secondary): **Krea — sculpted creative workspaces** (`3ce50793-adf1-425b-866b-339f431f9645`) — `#ffffff` raised interactive panels (`16px` radius), frameless media framing, utility blue strictly for status/focus.
  - Refero Screens: `fal.ai` workflow whiteboard (dotted canvas, bottom floating dock), `Melius` creative node canvas (curved connectors), `Anthropic Console` settings (two-column API key panel), `OpenAI Playground` (searchable model selector).
  - User Visual Direction: Bright off-white dot-grid canvas, floating white cards, side orange half-moon handles, curved orange active edges, bottom pill creation dock, dog-eared PDF card, tilted stacked photo deck, rounded video thumbnail with play overlay, flush bottom chat composer with `@` mentions and inline tool activity rows, right slide-over rich Markdown editor with warm orange highlight and floating `Edit with AI...` (`Refine`, `Shorten`, `Polish`) popover.

---

## 2. Single Locked Color & Token System (Anti-AI-Slop Verified)

- **Single Committed Orange Accent** (Tailwind v4 `orange-600` / `orange-500` standard scale):
  - Light primary accent: `#EA580C` (`oklch(64.6% 0.222 41.116)`) — handles, active edges, AI selection highlight tint (`rgba(234, 88, 12, 0.22)`).
  - Light running bar: `#F97316` (`oklch(70.5% 0.213 47.604)`).
  - Dark primary accent: `#FB923C` (`oklch(75% 0.183 55.934)`).
- **Semantic Approval Focus Blue**: `#2563EB` (`oklch(62% 0.14 250)`) — strictly for pending tool approval ring & badge.
- **Neutrals**:
  - Light: Canvas `#FAFAFA`, Dot `#D4D4D8`, Card `#FFFFFF`, Composer Well `#F4F4F5`, Border `rgba(0,0,0,0.07)`, Primary Ink `#18181B`, Secondary `#52525B`, Muted `#71717A`, Primary CTA `#18181B` with `#FFFFFF` text.
  - Dark: Canvas `#141414`, Dot `#2A2A2E`, Card `#1C1C1F`, Composer Well `#242428`, Border `rgba(255,255,255,0.09)`, Primary Ink `#FAFAFA`, Secondary `#A1A1AA`, Muted `#71717A`, Primary CTA `#FAFAFA` with `#18181B` text.
- **Typography**:
  - UI & Prose: `"IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Inter", "SF Pro Text", sans-serif` (bundled offline via `@fontsource/ibm-plex-sans` to honor strict CSP `font-src 'self' data:`; `15px / 25px` chat & editor prose, `13px` UI chrome, `12px` card headers).
  - Code & Mono: `"SF Mono", ui-monospace, Menlo, Monaco, monospace` (`13px`).
- **Elevation & Radius**:
  - Node cards: `border-radius: 16px`, `box-shadow: 0 8px 28px rgba(0,0,0,0.055), 0 1px 2px rgba(0,0,0,0.04)`.
  - Chat message hierarchy: user prompts sit in a subtle rounded neutral pill bubble (`--bs-well`, `12px` radius); assistant prose renders directly on the clean card surface without a bubble container.
  - Bottom Dock Pill: `height: 48px`, `border-radius: 16px`, frosted `rgba(255,255,255,0.92)` + `backdrop-filter: blur(16px)`.
  - Quick Window: `664×231` frameless transparent rounded card (`border-radius: 20px`, `padding: 20px`), top-left `New canvas ∨`, center borderless prompt (`Ask anything, or jot a note`), bottom-left provider badge + `Auto ∨`, bottom-right `Save as note` + pill `Ask ↑`.
- **Icons**: `lucide-react` (`strokeWidth={1.75}`) + original minimalist SVG provider marks. Zero emojis anywhere in UI chrome.
- **Reject**: Indigo/violet defaults, dark-mode-by-default, decorative left stripes, heavy dark drop-shadows on light canvas, raw HTML in Markdown.

---

## 3. Decision Ledger

| Element | Source | Role Rule | Rationale |
|---|---|---|---|
| Light dot-grid canvas `#FAFAFA` | Grida + User target | Canvas level 0 only | Calm high-contrast background for dense branching graphs |
| Floating white card `#FFFFFF` (`16px`) | Krea + User target | Interactive canvas nodes only | Clean tactile paper hierarchy |
| Single orange scale `#EA580C` / `#F97316` | Tailwind v4 + User target | Handles, active `.bs-flow-pulse` edges, `.bs-active-bar`, AI selection highlight ONLY | Unmistakable live-flow visual cue without palette noise |
| Half-moon side handles (`8px` -> `16px` hover) | User target + Craft | Connection affordance only | Clean silhouette at rest, clear hit target on hover |
| Approval blue ring `.bs-approval-ring` | Krea utility blue | Pending approval cards & requesting node ONLY | Clearly separates security prompts from active streaming |
| Right Slide-Over Rich Editor (`460px`) + `Edit with AI...` popover | User target | Note editing surface | Focused long-form writing with instant inline AI refinement |
| Bottom Floating Creation Dock | fal.ai + User target | Primary node add + `⌘K` search | Preserves minimal top breadcrumb bar |
| Searchable Provider-Grouped Model Picker | OpenAI Playground + User target | Model selector inside flush composer | Scales cleanly across 10+ API/Local/CLI providers |
