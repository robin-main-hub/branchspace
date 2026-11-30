# BranchSpace

Local-first infinite canvas desktop workspace for branching multi-model AI conversations, documents, tables/kanban, and self-hosted cross-device sync (TypeScript + React + Rust / Tauri v2).

## Key Capabilities

- **Infinite Canvas & DAG Branching**: Connect notes, PDFs/spreadsheets, web pages, media transcripts, images, and sketches to chat cards. Upstream connected cards automatically feed AI context along highlighted edges.
- **Multi-Provider Support**: Anthropic, OpenAI, Google Gemini, xAI, OpenRouter, DeepSeek, Groq, Perplexity, Fal AI, Ollama, Custom OpenAI-compatible (`/v1/chat/completions` and `/v1/responses`), plus MCP tools and local CLI agents.
- **Modular Workspace Extensions (`branchspace-vellote`)**:
  - Versioned markdown pages with 50-revision bounded history, time-slider restore, and derived backlinks.
  - Typed tables with Table <-> Kanban switching and CSV export.
  - Command palette (`Cmd/Ctrl+K`) with Korean choseong search, per-board Pending Queue with auto-drain, and Advisor/Committee presets.
- **1-Click Sharing & Markdown Export**: Export boards to standalone HTML, `.branchspace` bundles, or clean Markdown (with optional AI summary).
- **Self-Hosted Multi-Device Sync (`branchspace-relay`)**: Revision-checked board sync with tombstones, conflict preservation, immutable per-revision payloads, and SSE notifications.

## Workspace Layout

- `crates/branchspace-core` — Board storage, DAG context builder, provider/SSE streaming, MCP client, sync engine, and share redaction.
- `crates/branchspace-vellote` — Versioned pages, typed tables/kanban, derived backlinks, and integer amount parser.
- `crates/branchspace-relay` — Standalone self-hosted sync & share relay server.
- `src-tauri` — Tauri v2 desktop runtime, ACL-checked IPC commands, and OS secret storage.
- `src` — React + TypeScript frontend.

## Development & Verification

```bash
npm ci
npx tsc --noEmit
npx vitest run
npm run build

cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace -- --test-threads=4
```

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
