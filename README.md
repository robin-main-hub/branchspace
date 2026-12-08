# BranchSpace

<p align="left">
  <a href="https://github.com/robin-main-hub/branchspace/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/robin-main-hub/branchspace/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-green.svg" /></a>
  <img alt="Rust" src="https://img.shields.io/badge/Rust-Workspace-000000?logo=rust&logoColor=white" />
  <img alt="Tauri v2" src="https://img.shields.io/badge/Tauri-v2-24C8D8?logo=tauri&logoColor=white" />
  <img alt="React 19" src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=111111" />
  <img alt="TypeScript 5.7" src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white" />
  <img alt="Tailwind CSS v4" src="https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?logo=tailwindcss&logoColor=white" />
  <img alt="MCP Ready" src="https://img.shields.io/badge/MCP-Ready-4F46E5" />
</p>

**Local-first infinite canvas desktop workspace for branching multi-model AI conversations, versioned documents, typed tables/kanban, and self-hosted cross-device sync.**

BranchSpace breaks out of linear chat threads. Connect notes, PDFs, spreadsheets, web pages, media transcripts, images, and sketches directly to AI chat nodes on an infinite canvas — upstream edges automatically feed structured context into every branch while keeping credentials in OS secret storage.

---

## Key Capabilities

- **Infinite Canvas & DAG Context Branching**
  - Powered by `@xyflow/react` v12 with `elkjs` auto-layout, smooth panning, and isolated branch boundaries.
  - Connect notes, PDFs/spreadsheets, web pages, media transcripts, images, and sketches to chat cards; highlighted upstream edges automatically propagate context with branch deduplication.
- **Multi-Provider AI, MCP & Local CLI Agents**
  - Native support for **xAI (Grok)**, Anthropic, OpenAI, Google Gemini, OpenRouter, DeepSeek, Groq, Perplexity, Fal AI, Ollama, and custom OpenAI-compatible endpoints (`/v1/chat/completions` and `/v1/responses`).
  - Built-in **MCP** tool client and local CLI agent integration, with BYOK API keys stored in OS native secret storage.
- **Rich Documents, Generative UI & Built-in OCR**
  - TipTap v3 rich text editing, KaTeX math, Mermaid diagrams, OpenUI-inspired streaming **Generative UI** blocks (`genui` / `openui` fenced widgets for metrics, bar charts, tables, progress bars, and callouts), PDF viewing (`pdfjs-dist`), built-in OS OCR & `tesseract.js`, and an AI reader picker.
- **Modular Workspace Extensions (`branchspace-vellote`)**
  - Versioned Markdown pages with 50-revision bounded history, time-slider restore, and derived backlinks.
  - Typed tables with instant **Table <-> Kanban** switching and CSV export.
  - Command palette (`Cmd/Ctrl+K`) with Korean choseong search, per-board Pending Queue with auto-drain, and Advisor/Committee multi-agent presets.
- **1-Click Sharing & Open-Standard Export**
  - Export boards to standalone HTML, `.branchspace` bundles, **JSON Canvas Spec 1.0 (`.canvas`, Obsidian-compatible)**, or clean Markdown (with optional AI summary and automatic secret redaction).
- **Self-Hosted Multi-Device Sync (`branchspace-relay`)**
  - Revision-checked board sync with tombstones, conflict preservation, immutable per-revision payloads, and live SSE notifications.

---

## Architecture

```mermaid
flowchart LR
    UI["React 19 + TypeScript UI<br/>(@xyflow/react · TipTap · KaTeX · Mermaid)"]
    TAURI["Tauri v2 Desktop Host<br/>(ACL-checked IPC · OS Keyring)"]
    CORE["branchspace-core<br/>(DAG Context · Streaming · MCP · Sync)"]
    VELLOTE["branchspace-vellote<br/>(Versioned Pages · Tables/Kanban · Backlinks)"]
    PROVIDERS["AI Providers & Tools<br/>(xAI · Anthropic · OpenAI · Gemini · Ollama · MCP)"]
    RELAY["branchspace-relay<br/>(Self-Hosted Sync & Share SSE Server)"]

    UI <--> TAURI
    TAURI <--> CORE
    CORE <--> VELLOTE
    CORE <--> PROVIDERS
    CORE <--> RELAY
```

---

## Workspace Layout

| Path | Role |
| --- | --- |
| `crates/branchspace-core` | Board storage, DAG context builder, provider/SSE streaming, MCP client, JSON Canvas 1.0 import/export, sync engine, and share redaction |
| `crates/branchspace-vellote` | Versioned pages, typed tables/kanban, derived backlinks, and integer amount parser |
| `crates/branchspace-relay` | Standalone self-hosted sync & share relay server |
| `src-tauri` | Tauri v2 desktop runtime, ACL-checked IPC commands, and OS secret storage |
| `src` | React 19 + TypeScript frontend (`@xyflow/react`, TipTap, Zustand, Tailwind CSS v4) |
| `scripts` | Platform release build helpers (including `build-windows.ps1`) |

---

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Desktop & Core** | Rust Workspace, Tauri v2, OS Keyring, SSE Streaming, MCP |
| **Frontend** | React 19, TypeScript 5.7, Vite 6, Tailwind CSS v4, Zustand 5 |
| **Canvas & Docs** | `@xyflow/react` 12, `elkjs`, TipTap 3, `react-markdown`, KaTeX, Mermaid |
| **Media & OCR** | `pdfjs-dist`, `tesseract.js`, Built-in OS OCR |
| **Testing & Lint** | Vitest 3, `tsc --noEmit`, `cargo fmt`, `cargo clippy -D warnings`, `cargo test` |

---

## Quick Start & Verification

### Prerequisites

- Node.js 20+ and `npm`
- Rust stable toolchain (`rustup`, `cargo`)
- Platform prerequisites for [Tauri v2](https://v2.tauri.app/start/prerequisites/)

### Run in Development

```bash
npm ci
npm run tauri dev
```

### Full Typecheck, Lint & Test Suite

```bash
# Frontend
npm ci
npx tsc --noEmit
npx vitest run
npm run build

# Rust workspace
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace -- --test-threads=4
```

---

## Self-Hosted Relay Example (Masked)

```bash
cargo build --release -p branchspace-relay
./target/release/branchspace-relay \
  --bind 127.0.0.1:47840 \
  --data-dir /path/to/relay-data \
  --token-file /path/to/relay-token \
  --public-url https://relay.example.ts.net:8443
```

Expose `127.0.0.1:47840` over a private tailnet/VPN HTTPS proxy (for example `tailscale serve --bg --https=8443 http://127.0.0.1:47840` with Funnel disabled) and configure the URL and token in **Settings -> Sync & Share**.

---

## Documentation

- [xAI (Grok) Workflow Guide](docs/XAI_GROK_GUIDE.md)
- [Design System (`DESIGN.md`)](DESIGN.md)
- [Product & Architecture Spec](docs/SPEC.md)
- [IPC & Security Contract](docs/CONTRACT.md)
- [Design Ledger](docs/DESIGN_LEDGER.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)

## License

Released under the [MIT License](LICENSE).
