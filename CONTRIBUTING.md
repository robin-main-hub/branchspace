# Contributing to BranchSpace

Thank you for your interest in contributing to BranchSpace.

## Architecture Boundaries

BranchSpace separates responsibilities across two layers:

- **Rust (`crates/*`, `src-tauri`)**: Security boundaries, atomic file persistence, DAG context assembly, provider streaming, MCP client, sync/relay protocol, and OS secret storage.
- **TypeScript + React (`src/`)**: Canvas UI (`@xyflow/react`), rich text/document editors, state stores, and Tauri IPC integration.

## Development Setup

```bash
npm ci
npm run tauri dev
```

## Verification Before Opening a Pull Request

All pull requests must pass both the frontend and Rust checks:

```bash
# Frontend
npx tsc --noEmit
npx vitest run
npm run build

# Rust workspace
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace -- --test-threads=4
```

## Pull Request Guidelines

- Keep changes focused and atomic.
- Never commit real API keys, tokens, or local user paths.
- Add or update unit tests when changing core logic in `crates/branchspace-core`, `crates/branchspace-vellote`, or `crates/branchspace-relay`.
- Reference relevant architecture documents (`docs/SPEC.md`, `docs/CONTRACT.md`) when proposing protocol or IPC changes.
