# ADR-0001: Browser-Portable Pure Core, Canonical Session/Telemetry Split & Zero-Leak Tape Format

- **Status:** Accepted
- **Date:** 2027-01-01
- **Scope:** `@ghost-alpha/mcp-replay-*` monorepo

## Context

AI agent tool tests relying on live MCP (Model Context Protocol) servers are slow, non-deterministic, consume API tokens on every CI run, expose credentials in captured traces, and silently break when upstream tool JSON Schemas evolve. `mcp-replay` provides deterministic local record/replay, structural schema diffing, reproducible chaos testing, and an interactive visual Studio (including a zero-backend GitHub Pages demo) with minimal dependencies and strict TypeScript 7 / `knip` hygiene.

## Decision

1. Isolate all domain logic (`Canonicalizer`, `WireFramer`, and upcoming `Redactor`, `SchemaDiffer`, `ReplayMatcher`, `ChaosEngine`) inside `@ghost-alpha/mcp-replay-core` with **zero `node:*` or third-party runtime imports**, injecting cryptography, clocks, storage, and transports through small consumer-owned ports (`CryptoPrfPort`, etc.).
2. Partition `.mcp-tape.json` v1 into deterministic `session` (hashed via iterative RFC-8785-compatible canonical JSON + domain-separated SHA-256) and non-deterministic `telemetry` (excluded from `digest`).
3. Parse MCP stdio NDJSON and LSP-style `Content-Length` wire framing through a pure `Uint8Array` chunk-queued state machine enforcing strict UTF-8 decoding and bounded memory (`16 MiB` max frame, `8 KiB` max header).
4. Execute secret redaction strictly in memory before any `0o600` atomic write touches disk (Slice 2), and model `inputSchema` diffing as contravariant / `outputSchema` diffing as covariant over an iterative `$ref`-cycle-safe AST traversal (Slice 4).

## Complexity & Scale Profile

- **Time Complexity:** `O(N)` iterative canonicalization and chunk-queued wire framing; `O(1)` amortized exact/canonical replay matching (Slice 3); `O(V + E)` structural schema diff (Slice 4).
- **Space Complexity:** `O(maxFrameBytes)` bounded wire buffer (`<= 16 MiB`); `O(N)` canonical tape representation.
- **Failure Modes & Mitigations:**
  - Deeply nested JSON payloads → explicit iterative stack inside `canonicalJson` (zero recursion stack overflow).
  - Split multi-byte UTF-8 or adversarial oversized frames → chunk queue + strict fatal `TextDecoder` + hard frame/header byte caps.
  - Volatile timestamps/request IDs polluting replay keys → separated `telemetry` block + `stripVolatilePaths`.

## Consequences

### Positive

- Identical pure `@ghost-alpha/mcp-replay-core` code runs in Node.js CLI, Vitest harnesses, and the browser-based GitHub Pages Studio demo with zero duplicated logic.
- Sorted-key canonical JSON and domain-separated SHA-256 digests make `.mcp-tape.json` cassettes cleanly reviewable in Git pull requests.

### Trade-offs & Costs

- Injecting `CryptoPrfPort` requires a thin composition-root adapter (`node:crypto` in Node, Web Crypto in browsers), trading ~20 LOC for full runtime portability.

## Alternatives Rejected

- **Single monolithic Node package:** Blocks zero-backend browser demo execution and couples pure algorithms to `node:http` / `child_process`.
- **Recursive `JSON.stringify` sorting:** Vulnerable to stack overflow on deeply nested tool outputs.
- **Buffer concatenation on every incoming byte chunk:** Degrades to `O(N^2)` copying on fragmented streams.
