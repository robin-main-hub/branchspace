# Using xAI (Grok) in BranchSpace

BranchSpace includes native support for **xAI (`ProviderKind::XAi`)** targeting `https://api.x.ai/v1`, with streaming SSE responses, multimodal vision inputs, and automatic secret redaction on board export.

## 1. Configure Your xAI API Key (BYOK)

1. Open **Settings -> Providers / BYOK** (or click the TopBar BYOK shortcut).
2. Select **xAI** (`https://api.x.ai/v1`).
3. Paste your `xai-...` API key and save.

Your key is stored in the operating system's native secret store (macOS Keychain / Windows Credential Manager) and is never written in plaintext to board JSON files. When sharing or exporting a board, `branchspace-core` also runs redaction rules that strip `xai-...` tokens automatically.

## 2. Select Grok Models on the Canvas

- Default xAI model preset: `grok-4.7` (multimodal vision supported).
- You can assign different models per chat card on the same board, allowing side-by-side comparison between **Grok** and other providers (Anthropic, OpenAI, Google Gemini, DeepSeek, or local Ollama).

## 3. Recommended DAG Workflows with Grok

### Branching Context Exploration
1. Place source cards on the canvas (Markdown notes, PDFs, OCR-extracted images, or web clippings).
2. Connect one or more source cards to a **Grok** chat card — highlighted upstream edges automatically assemble deduplicated context.
3. Branch off any reply into parallel child cards to explore competing hypotheses without polluting a single linear thread.

### Advisor & Committee Presets
- Use the **Advisor** or **Committee** presets from the Command Palette (`Cmd/Ctrl+K`) to run structured multi-model reviews where Grok acts as either the primary synthesizer or an independent reviewer alongside other models.

### Export Clean Artifacts
- Once a branching investigation converges, export the selected path to standalone HTML, a `.branchspace` archive, or clean Markdown with optional AI summarization.
