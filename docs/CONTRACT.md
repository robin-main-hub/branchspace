# BranchSpace — Architecture & Security Contract (Frozen v2 — All Opus P0 Resolved)

> **Status**: **FROZEN FOR IMPLEMENTATION** (incorporates all 14 P0 blockers + P1 recommendations from Claude Opus 5.5 pre-implementation audit).
> **Workspace**: `/Users/robin/workspace/branchspace` (strictly isolated clean-room workspace).

---

## 1. Workspace Layout & Crate Pinning

```text
/Users/robin/workspace/branchspace/
├── Cargo.toml                         # Workspace: crates/branchspace-core, src-tauri
├── clippy.toml                        # allow-unwrap-in-tests = true, allow-expect-in-tests = true
├── package.json                       # React 19, TypeScript strict, Vite 6, @tauri-apps/cli (pinned devDep), @xyflow/react, elkjs, zustand, tailwindcss v4, react-markdown, remark-gfm, remark-math, rehype-katex, katex, mermaid, dompurify, @tiptap/react, @tiptap/starter-kit, pdfjs-dist (>=4.2.67), tesseract.js, lucide-react
├── crates/branchspace-core/
│   └── src/
│       ├── lib.rs                     # #![forbid(unsafe_code)], #![deny(clippy::unwrap_used, clippy::expect_used)], init_crypto()
│       ├── error.rs                   # CoreError (structured error codes, no secret leakage)
│       ├── models.rs                  # Canonical domain & IPC types (#[derive(TS)] -> src/lib/bindings.ts)
│       ├── security.rs                # ID validation, NFC component checks, cap_std Dir atomic 0o600 writes, SSRF DNS resolver + web_client, JCS RFC 8785 SHA-256, secret redaction
│       ├── secrets.rs                 # SecretStore trait + KeychainSecretStore (keyring =3.6.3 apple-native) + MemorySecretStore (tests)
│       ├── storage.rs                 # Per-board single-writer Tokio actor (base_revision CAS), ~/BranchSpaceData/, board.json, history.jsonl, board-context.md, files/, images/, trash deletion, FileGrantStore
│       ├── history.rs                 # v:1 baseline + diff computation, streaming filter, resilient JSONL parser (skips torn last line), local replay builder
│       ├── providers.rs               # Direct HTTP/SSE streaming (OpenAI, Anthropic, Google x-goog-api-key, xAI, OpenRouter, DeepSeek, Groq+Whisper, Perplexity, Fal, Ollama 127.0.0.1:11434, Custom OpenAI-compat) via config-only base URLs (redirects OFF)
│       ├── cli_agents.rs              # Claude Code (stream-json + --permission-prompt-tool) & Codex (codex app-server stdio JSON-RPC), process_group(0), killpg SIGTERM->3s->SIGKILL, env allowlist, stdin prompts, pidfile reaper
│       ├── mcp_client.rs              # External MCP client: stdio (LRU cap 16, killpg on evict), Streamable HTTP, legacy SSE; Keychain env/headers
│       ├── board_mcp.rs               # Axum 0.8 Streamable HTTP /mcp/board ONLY (Origin rejected, Host==127.0.0.1:<port>, Bearer SHA-256 lookup, 1 MiB cap, no batch arrays, mode allowlist, approval_prompt tool)
│       ├── approvals.rs               # Single-use JCS SHA-256 approval registry, (turn_id, server_id, tool_name) acceptForSession (forbidden on exec/outside-write/network), turn cancel -> decline before kill
│       ├── extractors.rs              # SSRF-safe web_client HTML->Markdown scraper, YouTube oEmbed+timedtext, thumbnail fetcher->images/, CSV/TSV helper, DOCX/EPUB text extractor
│       └── context.rs                 # Rust context materializer (UTF-8 char-boundary caps 64KiB/doc, 96KiB/call, CDATA-safe board-context.md)
├── src-tauri/
│   ├── Cargo.toml
│   ├── tauri.conf.json                # identifier: "ai.branchspace.desktop", Info.plist NSMicrophoneUsageDescription, exact CSP, asset scope $HOME/BranchSpaceData/** (no dotfiles)
│   ├── capabilities/
│   │   ├── default.json               # Main window capabilities
│   │   └── quick-window.json          # Minimal quick-window capabilities
│   └── src/
│       ├── main.rs
│       └── lib.rs                     # Tauri commands + Channel<StreamChunk> streaming (chat, edit_text_ai, generate_image, generate_title, transcribe), window navigation lock, macOS close->hide, bridge timeouts + BridgeUnavailable on reload, global shortcut registration
└── src/
    ├── lib/                           # bindings.ts (ts-rs), api.ts (Tauri invoke + Channel), context-plan.ts, delimited.worker.ts, document-extract.ts, layout.ts, sanitize.ts
    ├── store/                         # board-store.ts (Zustand + revision-checked inverse-patch Undo/Redo), settings-store.ts
    ├── components/                    # canvas/, nodes/ (9 renderers), chat/, editor/ (TipTap + EditWithAiPopover), approvals/, settings/
    └── quick-window/                  # quick-window.html + QuickWindowApp
```

### Mandatory Pinned Crate Invariants (P0-1, P0-2, P0-4, P0-14)
- `reqwest = { version = "0.13", default-features = false, features = ["rustls-no-provider", "http2", "json", "stream", "gzip", "brotli", "charset"] }`
- `rustls = { version = "0.23", default-features = false, features = ["ring", "std", "tls12"] }`
- `axum = "0.8"` (route params strictly `{param}`; `/mcp/board` uses header auth, zero `:param` syntax)
- `keyring = { version = "=3.6.3", features = ["apple-native"] }`
- `ts-rs = { version = "12", features = ["serde-json-impl"] }`
- `cap-std = "4"`, `trash = "5"`, `secrecy = "0.10"`, `nix = { version = "0.29", features = ["signal", "process"] }`, `unicode-normalization = "0.1"`, `subtle = "2"`
- **No `rmcp` `reqwest` feature**: Implement Streamable HTTP JSON-RPC 2.0 directly over `axum 0.8` + `reqwest 0.13 (rustls-no-provider)` so `cargo tree -i aws-lc-rs` and `cargo tree -i openssl-sys` are guaranteed **100% EMPTY**.
- `init_crypto()`: `static INIT: Once = Once::new(); INIT.call_once(|| { let _ = rustls::crypto::ring::default_provider().install_default(); });` (zero `.expect()`).

---

## 2. Frozen Security Invariants (All 14 P0 Enforced)

1. **Zero Unsafe & Zero Panics**: `#![forbid(unsafe_code)]`, `#![deny(clippy::unwrap_used, clippy::expect_used)]` on all library and binary targets. `clippy.toml` permits unwrap/expect inside `#[cfg(test)]` only. Main Tauri runner uses error logging + `std::process::exit(1)`, never `.expect()`.
2. **Zero Raw-Path IPC (P0-3)**:
   - Renderer NEVER passes filesystem paths to Rust.
   - All node-bound commands accept `(board_id, node_id)` validated against `^[A-Za-z0-9_-]{1,64}$`.
   - `pick_files`, `pick_directory`, and native file drop return opaque single-use `FileGrantId` tokens stored in Rust `FileGrantStore`; import/workspace commands accept only `FileGrantId`.
   - Rust generates storage filenames (`<uuid>.<sniffed_ext>`); renderer filenames are display labels only.
3. **Symlink-Safe Storage via `cap_std::fs::Dir` + Trash (P0-4)**:
   - Startup canonicalizes `~/BranchSpaceData` and `~/Library/Application Support/BranchSpace/config` once and opens `cap_std::fs::Dir` handles.
   - Temp files created via `create_new(true)` with mode `0o600` at creation time; directories `0o700`; renamed within the same `Dir`.
   - Folder/board names validated (non-empty, not `.`/`..`, no `/`, `:`, NUL, or control chars, `<= 255` UTF-8 bytes, NFC-normalized, case-insensitive uniqueness check).
   - Agent working directory NEVER lives inside `~/BranchSpaceData`; defaults to `~/BranchSpaceWorkspaces/<boardId>/` or an explicit `FileGrantId` directory chosen by the user.
   - `board_delete` and `folder_delete` move items to macOS Trash via `trash::delete`.
4. **Per-Board Single-Writer Actor & Revision CAS (P0-5)**:
   - Each open board owns one Tokio `mpsc` actor responsible for all reads/writes of `board.json`, `history.jsonl`, and `board-context.md`.
   - Every mutation carries `base_revision: u32`; actor increments `revision` monotonically and rejects stale full saves with `CoreError::RevisionConflict`.
   - 2-second streaming checkpoints execute inside the actor as `MessagePatch` (plain atomic rename); completion/abort performs `sync_all()` and appends a single `history.jsonl` event.
   - Every commit emits `board://changed { boardId, revision }` to all windows; app quit flushes all actors.
   - `history.jsonl` reader silently ignores a torn/incomplete final line on crash recovery.
5. **Bridge Timeouts & Reload Recovery (P0-6)**:
   - Every Rust → renderer bridge request (`board_write`, `note_edit` = 30s; `mode_switch` = 10s; `subagent` = 300s) has an explicit timeout.
   - Window reload/destroy fails all pending `request_id`s immediately with `CoreError::BridgeUnavailable` and aborts active turns.
   - Closing main macOS window hides it instead of destroying it.
   - `approvals_list_pending()` and `turns_list_active()` allow reloaded renderers to rehydrate live state.
6. **Tauri Channels for All Streaming APIs (P0-9)**:
   - `chat_stream`, `edit_text_ai`, `generate_image`, `generate_title`, and `transcribe_audio` are Tauri commands streaming via `tauri::ipc::Channel<StreamEvent>`.
   - Zero `/api/*` HTTP endpoints exposed on localhost; attachments pass by `(board_id, node_id)` reference and Rust reads bytes directly.
7. **Hardened Local Axum `/mcp/board` Only (P0-2, P0-8)**:
   - Bound strictly to `127.0.0.1:0` (ephemeral port).
   - Rejects ANY request carrying an `Origin` header (`403 Forbidden`).
   - Enforces `Host == 127.0.0.1:<port>` (`403 Forbidden`).
   - Authenticates per-turn session via `Authorization: Bearer <token>` looked up by `SHA-256(token)` with constant-time compare (`subtle`).
   - Each session binds `{ board_id, chat_node_id, turn_id, chat_mode, allowed_tools, subagent_depth }` and is revoked on completion/abort/cancel.
   - Body capped at `1 MiB`; JSON-RPC batch arrays rejected; `GET` returns `405`, `DELETE` revokes session; validates `MCP-Protocol-Version`.
8. **Real CLI Protocols & Safe Subprocesses (P0-7, P1)**:
   - **Claude Code**: `claude -p --input-format stream-json --output-format stream-json --verbose --mcp-config <0600 temp> --strict-mcp-config --permission-prompt-tool mcp__branchspace_board__approval_prompt` + `MCP_TOOL_TIMEOUT=900000`. Prompt piped via `stdin`. `--dangerously-skip-permissions` forbidden.
   - **Codex CLI**: `codex app-server` (stdio JSON-RPC) + `-c mcp_servers.branchspace_board.tool_timeout_sec=900`. Decisions: `accept`, `acceptForSession`, `decline`, `cancel`.
   - Model IDs validated against `^[A-Za-z0-9._:/-]+$` (never starting with `-`).
   - Cleared env with explicit allowlist (`HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_*`, resolved login `PATH`, `TERM=dumb`); strips `NODE_OPTIONS`, `DYLD_*`, `ELECTRON_RUN_AS_NODE`, `CLAUDECODE*`, and all BranchSpace secrets.
   - Every child runs in `process_group(0)`; cancel/quit/window-close resolves pending approvals to decline/cancel first, then sends `SIGTERM` to process group, waits 3s, then `SIGKILL` via `nix::sys::signal::killpg`. Pidfile reaps stale children on next launch.
9. **JCS RFC 8785 Hash-Locked Approvals (P0-13)**:
   - Rust computes `input_sha256 = SHA-256(JCS({ approval_id, turn_id, server_id, tool_name, input }))` and sends it to the renderer; renderer echoes it back verbatim; Rust executes using its stored input.
   - Each `approval_id` is single-use.
   - `acceptForSession` is keyed by `(turn_id, server_id, tool_name)`, NEVER inherited by subagents (each gets a new `turn_id`), and strictly forbidden for shell/exec, outside-workspace file writes, and network-egress tools.
   - UI renders plain text only with byte count, 8-char hash prefix, and escaped bidi/zero-width/control characters.
10. **Resolver-Level SSRF Guard (P0-10)**:
    - Dedicated `web_client` with custom `reqwest::dns::Resolve` permitting only globally routable unicast IPs (blocks `0.0.0.0/8`, `10/8`, `100.64/10` Tailscale CGNAT, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, `192.168/16`, `198.18/15`, `224/4`, `240/4`, IPv6 `::/128`, `::1`, unwrapped `::ffff:0:0/96`, unwrapped `64:ff9b::/96`, unwrapped `2002::/16`, `2001::/32`, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`).
    - `.no_proxy()`, max 5 redirects re-validated per hop (http/https only, no userinfo, strip auth headers), streamed 5 MiB cap, 10s connect / 30s total timeout.
    - Separate `provider_client` (redirects OFF, base URLs exclusively from config by `provider_id`, Ollama uses `127.0.0.1:11434`).
11. **Secrets in Keychain Only (P0-14)**:
    - `keyring =3.6.3` (`apple-native`) stores provider keys/headers AND MCP connector `mcp:<id>:env` / `mcp:<id>:headers` in `secrecy::SecretString`.
    - Gemini API key sent strictly via `x-goog-api-key` header (never query param).
    - Every `reqwest::Error` mapped through `.without_url()` and `redact_secret`.
    - No IPC command ever returns a secret; unit tests inject `MemorySecretStore` (real Keychain tests `#[ignore]`).
12. **CSP, XSS & Navigation Lock (P0-11, P0-12)**:
    - Exact CSP in `tauri.conf.json`:
      `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' asset: http://asset.localhost data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' ipc: http://ipc.localhost asset: http://asset.localhost; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`
    - `open_external_url` allows only `https`, `http`, `mailto`. Tauri `on_navigation` denies any navigation outside app origin.
    - `react-markdown` with zero raw HTML (`rehype-raw` forbidden), URL transform allows only `http`, `https`, `mailto`, `node://`. KaTeX `trust: false`. Mermaid `securityLevel: 'strict'`, `htmlLabels: false` + DOMPurify SVG profile (lazy-loaded). `pdfjs-dist >= 4.2.67` with `isEvalSupported: false` + bundled worker. Local bundled `tesseract.js` assets. Asset protocol scoped to `$HOME/BranchSpaceData/**` denying dotfiles.

---

## 3. `ts-rs 12` Type Contract Rules
- Every exported struct/enum in `crates/branchspace-core/src/models.rs` carries `#[derive(Debug, Clone, Serialize, Deserialize, TS)]`, `#[serde(rename_all = "camelCase")]`, `#[ts(export, export_to = "../../src/lib/bindings.ts")]`.
- Every `i64`/`u64`/`usize` field MUST be annotated `#[ts(type = "number")]` (zero `bigint` drift).
- Optional fields use `#[ts(optional)]` + `#[serde(skip_serializing_if = "Option::is_none")]`.
- Node `data` structs include `#[serde(flatten)] pub extra: serde_json::Map<String, serde_json::Value>` (annotated `#[ts(skip)]` or typed record) for forward-compatible round-trip.

---

## 4. Phase Gate Criteria
- **Phase A Gate**: `cargo tree -i aws-lc-rs` empty, `cargo tree -i openssl-sys` empty, `cargo clippy --all-targets -- -D warnings` 0 warnings, `cargo test` green (including `export_bindings` & axum router build test), `npx tsc --noEmit` 0 errors, `npm run build` green.
- **Phase B Gate**: All Rust core modules + Tauri commands + unit/integration tests (actor revision CAS, `cap_std` symlink rejection, SSRF Tailscale/IPv6 rejection, JCS SHA-256 approval TOCTOU, `/mcp/board` Origin rejection & session isolation, history replay & torn-line recovery, streaming channel mock test) 100% green + clippy 0 warnings.
- **Phase C Gate**: Complete React/TS frontend (all 9 node renderers, orange half-moon handles & active edges, TipTap right editor + `Edit with AI...`, ApprovalStackBar, LinearView, ReplayModal, all 10 Settings tabs, QuickWindow) compiles with `npx tsc --noEmit` 0 errors, `npm run build` green, and passes frontend unit tests.
- **Phase D Gate**: `npx tauri build --debug` builds runnable `BranchSpace.app`, live verification confirms real execution (board CRUD, persistence, real/local LLM streaming, UI screenshots verified against `DESIGN_LEDGER.md`), followed by **Final Claude Opus 5.5 Blind Audit** sign-off.
