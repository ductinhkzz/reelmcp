# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2027-01-01

### Added

- **Contracts (`@ghost-alpha/mcp-replay-contracts`):** Zod v4 schemas for `.mcp-tape.json` v1 cassettes, JSON-RPC 2.0 messages, redaction/verification reports, chaos policies, and schema diff reports (zero `node:*` imports).
- **Pure Domain Core (`@ghost-alpha/mcp-replay-core`):** Iterative RFC-8785 canonicalizer + SHA-256 digests, bounded chunk-queued NDJSON / `Content-Length` `WireFramer`, 3-layer secret redactor (nested JSON-in-`content[].text` aware), `raw`/`url`/`base64` canary verifier, `O(1)` `ReplayMatcher`, seeded `ChaosEngine`, `TapeRecorderSession`, and iterative cycle-safe contravariant/covariant JSON Schema AST differ.
- **Node Transports (`@ghost-alpha/mcp-replay-transports`):** `NodeCryptoPrf`, abortable `SystemClock`, atomic `0o600` `AtomicTapeStore`, `shell: false` stdio proxy/replay, loopback Streamable HTTP + SSE proxy/replay, and `createReplayHarness()`.
- **CLI (`@ghost-alpha/mcp-replay`):** Symlink-safe binary with `record`, `replay`, `verify`, `diff`, and `studio` commands.
- **Studio (`@ghost-alpha/mcp-replay-studio`):** Hardened loopback React 19 + Tailwind v4 UI with Waterfall & Canary Verifier, Schema Diff Viewer, Seeded Chaos Sandbox, and zero-backend GitHub Pages demo.
- **CI/CD & Automation:** Node 22/24/26 CI matrix, GitHub Pages deployment, injection-safe composite `action.yml`, Dependabot config, and OIDC Trusted Publishing release workflow.
