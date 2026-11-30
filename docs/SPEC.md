# BranchSpace — Product & Functional Specification (Clean-Room Frozen v2)

> **BranchSpace** (`ai.branchspace.desktop`) is a standalone, local-first macOS desktop application built in **Rust + TypeScript (Tauri v2)** for infinite branching AI conversations, visual document/media workflows, multi-provider streaming, local MCP connectors, and CLI coding-agent orchestration. Login, billing, cloud sync, and remote sharing are explicitly out of scope.

---

## 1. Core Capabilities

1. **Infinite Branching Canvas & Linear View**:
   - `@xyflow/react` visual board with `elkjs` layered auto-layout (`DOWN`/`RIGHT`/`UP`/`LEFT`, node spacing `120`, fixed port layout).
   - **Canvas** mode (spatial graph) and **Linear** mode (focused single node with left rail navigation).
   - Trackpad (`drag=select, scroll=pan`) and Mouse (`drag=pan, scroll=zoom`) gesture presets, configurable `pinchZoomSensitivity` (`1..20`, default `8`), configurable `edgeType` (`default|straight|step|smoothstep|simplebezier`), `zoom < 0.30` edge pulse pause, and `prefers-reduced-motion` compliance.
   - Multi-select toolbar (`Align top`, `Distribute horizontally`, `Distribute vertically`, `Group`, `Deck`, `Copy`), `Tidy up` (ELK), `Fit view`, `⌘K` board search, and 100-entry revision-checked Undo/Redo (`⌘Z` / `⇧⌘Z`).
   - Left collapsible sidebar: folders + boards tree, create/rename/duplicate/move/trash boards and folders.
   - Local **Replay Timeline Modal**: replays `history.jsonl` step-by-step locally (`Space` play/pause, `←/→` step, `H` hide node, fold long messages > 1,200 chars; no publishing/sharing).

2. **All 9 Active Node Renderers**:
   - **`chat`**: 4 modes (`agent` default, `chat`, `image`, `orchestrator`), automatic `board_switch_mode` turn continuation (`priorMode`, `modeSwitched`), flush bottom composer, searchable provider-grouped model picker, `reasoningEffort` (`low|medium|high|max`), `+` menu (Tools / Connectors / Personas / Slash commands), `@Node` mention autocomplete (`[@Name](node://id)`), agent workspace directory picker (via `FileGrantId`), voice dictation (Groq Whisper STT), `Summarized` vs `Isolated` context toggle, top animated orange progress bar during streaming, inline tool execution status chips, per-message actions (`Edit Message` dialog `⌘↩`, `Copy`, `Regenerate (R)`, `Edit in new branch (E)`, `Branch to right (⌘B)`, branch from highlighted passage), per-node/message error boundary (`Try again`), safe Markdown (`react-markdown`, no raw HTML) + KaTeX (`trust: false`) + sanitized Mermaid (`securityLevel: 'strict'`) + code blocks.
   - **`image`**: Drag/drop or file-grant import + multi-provider AI image generation (`1:1`, `4:3`, `3:4`, `3:2`, `2:3`, `16:9`, `9:16`), incoming reference-image edge collection, lightbox zoom/download/reveal in Finder.
   - **`document`**: Unified file node with file-type icon badges: dog-eared PDF viewer (`pdfjs-dist >= 4.2.67`, `isEvalSupported: false`, bundled worker), in-card editable CSV/TSV spreadsheet (`Enter`/`Tab`/`Esc`, row/column insert/delete, bottom fade), Markdown/TXT/JSON/XML/HTML/DOCX/EPUB reader, local bundled `tesseract.js` OCR trigger, saves extracted text to `files/<nodeId>.md`.
   - **`note`**: Paper-grain rich note card (`Portrait`/`Letter` size preset toggle, double-click `fitView`). Clicking/expanding opens the **Right Slide-Over Rich Markdown Editor** (TipTap/ProseMirror: `H1 H2 H3 | B I S <> | Bullet/Ordered List | Quote`). Selecting text locks the range with a warm orange highlight and opens a floating **`Edit with AI...`** popover (`Refine`, `Shorten`, `Polish`, or custom instruction) that streams the replacement as a single atomic undo step.
   - **`webpage`**: Paste URL → Rust SSRF-safe local web scraper (HTML → Markdown + title + excerpt), `Open link` (allowlisted `http/https/mailto`), feeds context to connected chats.
   - **`mediaPost`**: Unified social/video post card (`youtube`, `tiktok`, `instagram`, `facebook`, `x`, `linkedin`) with rounded thumbnail, centered play button overlay, local YouTube oEmbed + timedtext transcript extraction, feeds context to connected chats.
   - **`sketch`**: Freehand HTML5 drawing pad (`Pen`, `Eraser`, `Clear`, stroke width/color), rasterized to PNG at chat send time and attached to vision-capable models.
   - **`group`**: Dashed rounded container (`Untitled group`), inline rename, ELK `Tidy up` on children, `Ungroup`.
   - **`deck`**: Tilted overlapping stacked-card deck (photo-stack look), hover fan-out, `Open deck` (unfurl grid) / collapse / `Unstack`.

3. **Deterministic DAG Context Propagation**:
   - TypeScript builds a deterministic context plan (node IDs + branch cutoffs); Rust materializes file/document/image bytes safely.
   - Depth-first incoming edge traversal (`source` → `target`), incoming edges sorted deterministically by `(source.y, source.x, source.id)`, cycles dropped, target node excluded, `isStreaming` messages excluded.
   - Container expansion: `group` children sorted by `(y, x, id)`, `deck` children by `memberOrder`.
   - `branchFromMessageId` slices parent chat transcript up to that exact message.
   - `@Node` mentions explicitly resolve even for non-ancestor nodes and remain active in `isolated` mode.
   - UTF-8 char-boundary truncation (`64 KiB` per document, `96 KiB` total context text cap, explicit `[truncated N bytes]` marker) plus per-model token budget.

4. **Multi-Provider AI + Local Models + CLI Agents + Orchestrator + Approvals**:
   - **API Providers**: OpenAI, Anthropic, Google Gemini, xAI, OpenRouter, DeepSeek, Groq (Chat + Whisper STT), Perplexity, Fal AI (Image), **Ollama** (`127.0.0.1:11434` auto-discovery), **Custom OpenAI-compatible** (user-configured base URL & headers for local `inferd`/`vLLM`/`LM Studio`).
   - **CLI Agents**: **Claude Code CLI** (`claude -p --input-format stream-json --output-format stream-json --verbose --mcp-config <0600> --strict-mcp-config --permission-prompt-tool mcp__branchspace_board__approval_prompt`) and **Codex CLI** (`codex app-server` stdio JSON-RPC), with isolated workspace cwd (`~/BranchSpaceWorkspaces/<boardId>/` or user-granted directory), clean allowlisted env, process-group kill (`SIGTERM` → 3s → `SIGKILL`), and `900s` MCP tool timeout.
   - **Board Orchestrator**: `board_create_node`, `board_connect_nodes`, `board_update_node`, `board_read_node_context`, `board_spawn_subagent` (parallel cap 4, max depth 2), `board_switch_mode`, plus Agent-mode note tools `board_list_notes`, `board_read_note`, `board_patch_note` (CAS `version`), `board_generate_image`, and `approval_prompt`.
   - **Tool Approvals Stack**: Top-of-canvas floating approval stack with stepping arrows (`1 / N`), automatic canvas pan + semantic blue ring on requesting node, plain-text full input preview (byte count + hash prefix + bidi/control escape), `Allow` (`accept`), `Allow for this reply` (`acceptForSession`, disallowed for exec/write-outside-workspace/network tools), `Deny` (`decline`), and in-chat `Review` link.
   - **Custom MCP Connectors**: `stdio` (process-group managed, LRU cap 16), Streamable `http`, and legacy `sse` clients; secrets stored exclusively in macOS Keychain.

5. **macOS Quick Window & Settings**:
   - Configurable global shortcut (default `Alt+/`, recorded from Rust) toggles floating panel (`compose` / `answer` / `saved`): `Enter` = Ask, `Cmd+Enter` = Save as note → `Quick captures` board, `Cmd+O` = Open in main board, `Cmd+.` = Stop, `Esc` = Hide.
   - Settings tabs (all 10 local tabs): `Persona Prompts`, `Agent Skills` (`~/.claude/skills`, `~/.agents/skills`), `Subscription Providers` (Claude Code / Codex), `API Providers`, `Ollama`, `Custom Providers`, `Connectors (MCP)`, `Default Models` (Chat / Title / Orchestrator), `Keyboard Shortcuts`, `System Preferences` (Theme, Navigation, Pinch Sensitivity, Edge Style, UI Sounds, Microphone, Record History).
