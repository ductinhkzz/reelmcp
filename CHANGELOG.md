# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2027-01-02

### Added

- **Per-Tool Context-Window Token Budgets (`@ghost-alpha/reelmcp-contracts`, `@ghost-alpha/reelmcp-core`, `@ghost-alpha/reelmcp`, `action.yml`):**
  - Added `--max-tool-tokens` and `--max-tool-token-delta` gates across `diffCapabilities`, `auditCapabilities`, `reelmcp audit` / `diff` / `check`, and GitHub Action inputs (`max-tool-tokens`, `max-tool-token-delta`) so individual tool bloat fails CI even when the net snapshot delta is `<= 0`.
  - Added `'tool-token-budget-exceeded'` to `AuditFindingKind`, `maxToolTokens` to `McpAuditReport`, and `effectHint` to `ToolTokenBreakdown`.
- **Extended MCP & WebMCP Tool Annotation Validation and Diffing:**
  - Preserved and validated `annotations.effectHint` (`"none" | "modifies" | "consequential" | "unknown"`) in both `.mcp-tape.json` tapes and `reelmcp.lock.json` lockfiles.
  - Flagged `effectHint` risk escalations (`TOOL_EFFECT_HINT_ESCALATED`), `idempotentHint` downgrades (`TOOL_IDEMPOTENCY_DOWNGRADED`), and `openWorldHint` escalations (`TOOL_OPEN_WORLD_ESCALATED`), while treating clean `readOnlyHint: true` → `effectHint: "none"` migrations as informational (`TOOL_ANNOTATION_MIGRATED`).
  - Recognized `effectHint` as a valid safety annotation in `auditCapabilities` text/Markdown reporting.

### Changed

- Documented dynamic replay argument stripping (`--ignore-arg` / `ignoreArgPaths`) and the 4 `ReplayMatcher` modes in `README.md` and CLI `--help`, and bumped default `action.yml` / `README.md` tags to `0.3.0`.

## [0.2.0] - 2027-01-02

### Added

- **Offline MCP Lockfile, Audit & Token-Budget CI Gate (`@ghost-alpha/reelmcp-contracts`, `@ghost-alpha/reelmcp-core`, `@ghost-alpha/reelmcp`):**
  - Added canonical `McpLockfileV1` / `McpAuditReport` / `McpLockCheckReport` schemas and pure browser-portable engine (`auditCapabilities`, `buildMcpLockfile`, `checkMcpLockfile`) delivering upfront context token leaderboards, cross-server tool-shadowing detection, description poisoning/annotation checks, and fast-path SHA-256 lockfile verification with RFC-6901 schema drift diffing.
  - Added `reelmcp audit`, `reelmcp lock`, `reelmcp check`, and zero-clone `reelmcp demo` CLI commands, plus zero-arg `reelmcp studio` preloaded with the built-in demo pair.
- **Streamable HTTP Snapshotting & Project Config Discovery (`@ghost-alpha/reelmcp-transports`):**
  - Added `snapshotHttpServer` supporting arbitrary endpoint URLs, both `application/json` and `text/event-stream` SSE responses, custom headers (`--header`, `--header-env`), and `Mcp-Session-Id` propagation.
  - Added `discoverMcpServers`, `writeLockfileAtomic`, and `readLockfile` discovering `.mcp.json`, `.cursor/mcp.json`, and `.vscode/mcp.json` (explicit `--global` opt-in for global IDE configs) with `${env:VAR}` / `${VAR}` expansion.
- **GitHub Action `check` Mode (`action.yml`):**
  - Added `command: check` with optional `tape` input plus `lockfile` and `config` inputs and `$GITHUB_STEP_SUMMARY` Markdown reports.

### Changed

- Captured up to 4 KB of child `stderr` in `snapshotStdioServer` and surfaced it in premature-exit/timeout diagnostics; made `tapePath` optional for in-memory snapshotting.
- Lowered `engines.node` to `>=20.11.0` across workspace manifests.
- Updated `README.md` to lead with the offline `audit` → `lock` → `check` workflow and zero-clone `demo`, and bumped default `action.yml` / `README.md` tags to `0.2.0`.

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
