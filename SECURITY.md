# Security Policy

## Security Architecture

BranchSpace is designed as a **local-first** desktop application with defense-in-depth boundaries:

- **OS Native Secret Storage**: Provider API keys (including `xAI`, Anthropic, OpenAI, Gemini, and custom endpoints) are stored via OS native keychains (`apple-native` on macOS, `windows-native` on Windows) rather than plaintext board files.
- **ACL-Checked IPC**: Renderer-to-core communication goes through Tauri v2 IPC commands with explicit capability and contract checks (see [docs/CONTRACT.md](docs/CONTRACT.md)).
- **Automatic Share Redaction**: Exporting or sharing boards runs secret redaction (`crates/branchspace-core/src/share.rs`), stripping common provider key patterns (such as `xai-...`, `sk-...`, and Bearer tokens) before output.
- **Private Relay Deployment**: `branchspace-relay` is intended to bind to loopback (`127.0.0.1`) behind a private tailnet/VPN HTTPS proxy with bearer token authentication.

## Reporting a Vulnerability

If you discover a security vulnerability, please **do not** open a public GitHub issue.

Instead, report it privately via GitHub Security Advisories on this repository with:

1. A clear description of the issue and affected component (`branchspace-core`, `branchspace-relay`, `src-tauri`, or `src`).
2. Steps to reproduce or a minimal proof of concept.
3. Any suggested mitigation if known.
