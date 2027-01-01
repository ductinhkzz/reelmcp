# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.2] - 2027-01-02

### Changed

- **Schema Diff Performance:** Replaced redundant key-sorting `canonicalJson` with native `JSON.stringify` in `estimateCapabilitiesTokens`, cutting 1,000-tool cyclic `$ref` diff time from `25.09 ms` to `14.70 ms` with identical token counts.
- **GitHub Actions Marketplace Readiness:** Shortened `action.yml` description to `<= 125` characters, bumped default CLI version to `0.1.2`, and added GitHub Action usage docs to `README.md`.

## [0.1.1] - 2027-01-02

### Added

- **Automated OIDC Publishing & Provenance:** First automated GitHub Actions release publishing all 4 `@ghost-alpha/reelmcp*` packages to npm via OIDC Trusted Publishing (`--provenance`, zero long-lived `NPM_TOKEN` secrets) alongside checksummed GitHub Release artifacts (`SHA256SUMS.txt`).

## [0.1.0] - 2027-01-01

### Added

- **Contracts (`@ghost-alpha/reelmcp-contracts`):** Zod v4 schemas for `.mcp-tape.json` v1 cassettes, JSON-RPC 2.0 messages, redaction/verification reports, chaos policies, and schema diff reports (zero `node:*` imports).
- **Pure Domain Core (`@ghost-alpha/reelmcp-core`):** Iterative RFC-8785 canonicalizer + SHA-256 digests, bounded chunk-queued NDJSON / `Content-Length` `WireFramer`, 3-layer secret redactor (nested JSON-in-`content[].text` aware), `raw`/`url`/`base64` canary verifier, `O(1)` `ReplayMatcher`, seeded `ChaosEngine`, `TapeRecorderSession`, and iterative cycle-safe contravariant/covariant JSON Schema AST differ.
- **Node Transports (`@ghost-alpha/reelmcp-transports`):** `NodeCryptoPrf`, abortable `SystemClock`, atomic `0o600` `AtomicTapeStore`, `shell: false` stdio proxy/replay, loopback Streamable HTTP + SSE proxy/replay, and `createReplayHarness()`.
- **CLI (`@ghost-alpha/reelmcp`):** Symlink-safe binary with `record`, `replay`, `verify`, `diff`, and `studio` commands.
- **Studio (`@ghost-alpha/reelmcp-studio`):** Hardened loopback React 19 + Tailwind v4 UI with Waterfall & Canary Verifier, Schema Diff Viewer, Seeded Chaos Sandbox, and zero-backend GitHub Pages demo.
- **CI/CD & Automation:** Node 22/24/26 CI matrix, GitHub Pages deployment, injection-safe composite `action.yml`, Dependabot config, and OIDC Trusted Publishing release workflow.
