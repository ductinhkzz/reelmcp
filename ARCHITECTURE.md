# Architecture

`mcp-replay` follows a strict one-way **Hexagonal (Ports & Adapters)** monorepo layout so the core domain engine executes identically inside Node.js CLIs, Vitest harnesses, and the zero-backend browser Studio demo.

## Dependency Direction

```text
@ghost-alpha/mcp-replay-contracts   (Zod v4 schemas, zero node:* imports)
        ▲
@ghost-alpha/mcp-replay-core        (Pure algorithms, zero deps, zero node:* imports)
        ▲
@ghost-alpha/mcp-replay-transports  (Node.js built-ins: stdio, Streamable HTTP, 0o600 FS, crypto)
        ▲
@ghost-alpha/mcp-replay             (CLI composition root + loopback Studio server)
```

`@ghost-alpha/mcp-replay-studio` (private) depends only on `contracts` and `core`, allowing Vite to compile two targets:

- Embedded CLI static bundle (`apps/cli/dist/studio-ui/`)
- Standalone GitHub Pages demo (`apps/studio/dist-demo/`) powered by pure-JS `BrowserCryptoPrf`

## Core Modules (`packages/core/src`)

- `canonical.ts` — Iterative RFC-8785-compatible JSON canonicalizer, volatile path stripping, domain-separated SHA-256 tape digests.
- `wire-framer.ts` — Chunk-queued `O(N)` dual-mode streaming framer (NDJSON + LSP `Content-Length`) with fatal UTF-8 and hard byte limits (`16 MiB` frame, `8 KiB` header).
- `redactor.ts` — 3-layer in-memory redactor (Key-Path, Linear Regex, Shannon Entropy + nested JSON-in-`content[].text`) producing deterministic HMAC-SHA256 tokens.
- `verifier.ts` — Digest validation, residual secret scan, and `raw` / `url` / `base64` canary leak detection.
- `replay-matcher.ts` — `O(1)` amortized `Map<MatchKey, RingQueue>` matcher supporting `canonical-args`, `exact`, `sequence`, and `fuzzy-subset`.
- `chaos-engine.ts` — Seeded `HMAC-SHA256 → mulberry32` fault injection engine with linear glob matching.
- `schema-differ.ts` — Iterative cycle-safe JSON Schema AST differ honoring contravariant `inputSchema` and covariant `outputSchema` polarity.
- `tape-builder.ts` — Request/notification/response correlator producing redacted `.mcp-tape.json` v1 cassettes.

See [docs/adr/0001-architecture-and-tape-format.md](./docs/adr/0001-architecture-and-tape-format.md) for trade-offs and rejected alternatives.
