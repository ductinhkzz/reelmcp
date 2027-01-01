# MCP Replay

**Deterministic, 100% local-first record, replay, JSON Schema breaking-change diff & seeded chaos testing harness for MCP servers and AI agent tool calls.**

[![CI](https://github.com/ductinhkzz/mcp-replay/actions/workflows/ci.yml/badge.svg)](https://github.com/ductinhkzz/mcp-replay/actions/workflows/ci.yml)
[![Live Studio Demo](https://img.shields.io/badge/Live%20Demo-MCP%20Replay%20Studio-10b981?logo=githubpages&logoColor=white)](https://ductinhkzz.github.io/mcp-replay/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript 7](https://img.shields.io/badge/TypeScript-7.1%20strict-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Knip: Zero Dead Code](https://img.shields.io/badge/knip-zero%20dead%20code-f59e0b.svg)](./knip.json)

**[Try the Interactive MCP Replay Studio Demo in your browser →](https://ductinhkzz.github.io/mcp-replay/)** _(zero backend, runs the real `@ghost-alpha/mcp-replay-core` engine directly in your browser — Waterfall, Canary Tester, Breaking Schema Diff & Seeded Chaos Sandbox)_

---

## Why Teams Use `mcp-replay`

AI agent tests that hit live MCP servers burn API tokens, flake on upstream outages, leak secrets into CI logs, and miss silent breaking changes in tool schemas. `mcp-replay` fixes all four locally:

- **Record & Redact in Memory (`record`):** Transparently proxies stdio (`spawn(..., { shell: false })`) or Streamable HTTP (`POST /mcp` + SSE) MCP servers. Runs a **3-layer secret redactor** (Key-Path + Linear Regex + Shannon Entropy, including stringified JSON inside `result.content[].text`) **before any byte touches disk**, writing atomic `0o600` canonical `.mcp-tape.json` cassettes.
- **Deterministic Offline Replay (`replay` & SDK):** Serves zero-network stdio/HTTP replay or a programmatic Vitest harness (`createReplayHarness`) powered by an **`O(1)` `Map<MatchKey, RingQueue>` matcher** (`canonical-args`, `exact`, `sequence`, `fuzzy-subset`).
- **Zero-Leak Canary Gate (`verify`):** Verifies SHA-256 tape integrity, checks for residual secrets, and scans explicit canaries across **`raw`**, **`url`**, and **`base64`** encodings.
- **Cycle-Safe Structural Schema Diff (`diff`):** Iterative explicit-stack JSON Schema AST differ honoring **contravariant `inputSchema`** and **covariant `outputSchema`** rules across cyclic `#/$defs` `$ref`s.
- **Reproducible Seeded Chaos (`--chaos-config`):** `HMAC-SHA256 → mulberry32` fault injection (`429 Retry-After`, `latency_spike`, `timeout_hang`, `jsonrpc_error`, `tool_error`, `malformed_frame`, `stream_truncate`).
- **Interactive Studio (`studio`):** Loopback-only (`127.0.0.1`) React 19 UI protected by 256-bit ephemeral `#token=`, `Host`/`Origin` checks, and strict CSP.

---

## Benchmarks (Node `v26.13.0`, Apple M1 Pro)

Reproduce locally anytime with `pnpm run bench` — see [BENCHMARKS.md](./BENCHMARKS.md) for full scaling tables.

| Workload                                                      | Measured Result                                            |
| :------------------------------------------------------------ | :--------------------------------------------------------- |
| **1,000 Cyclic `$ref` MCP Tools Diff**                        | **`13.36 ms`** (`200` breaking changes detected)           |
| **10,000-Entry `O(1)` Replay Matcher**                        | **`18.20 ms`** (**`549,493 matches/s`**, index `21.82 ms`) |
| **100 KB Hostile ReDoS Payload**                              | **`14.08 ms`** (`392` matches redacted, zero backtracking) |
| **5,000 Mixed NDJSON + `Content-Length` Frames (64B chunks)** | **`22.39 ms`** (**`223,280 frames/s`**)                    |

---

## Quickstart

```bash
# 1. Record a stdio MCP server (shell: false, secrets redacted in memory)
mcp-replay record --out ./session.mcp-tape.json -- node ./my-mcp-server.js

# 2. Verify digest integrity, 0 residual secrets & 0 canary leaks in CI
mcp-replay verify --tape ./session.mcp-tape.json --canary "$TEST_SECRET" --json

# 3. Replay offline with deterministic seeded chaos
mcp-replay replay --tape ./session.mcp-tape.json --transport http --port 4000 --chaos-config ./chaos.json

# 4. Catch breaking JSON Schema regressions between baseline & candidate tapes
mcp-replay diff --base ./base.mcp-tape.json --candidate ./session.mcp-tape.json --format markdown

# 5. Open the hardened loopback Studio UI
mcp-replay studio --tape ./session.mcp-tape.json --base ./base.mcp-tape.json
```

### GitHub Actions CI Gate

Use the included injection-safe composite [`action.yml`](./action.yml):

```yaml
- name: Verify MCP tape & block breaking schema changes
  uses: ductinhkzz/mcp-replay@v0.1.0
  with:
    command: verify-and-diff
    base-tape: ./tapes/baseline.mcp-tape.json
    tape: ./tapes/candidate.mcp-tape.json
    canaries: ${{ secrets.MCP_TEST_CANARIES }}
```

---

## Architecture

Strict one-way Hexagonal monorepo:

- `@ghost-alpha/mcp-replay-contracts` — Zod v4 schemas & types (**0 `node:*` imports**)
- `@ghost-alpha/mcp-replay-core` — Pure domain engine (**0 runtime deps, 0 `node:*` imports**, browser-portable)
- `@ghost-alpha/mcp-replay-transports` — Node built-ins only (`stdio`, Streamable HTTP + SSE, `0o600` tape store, Vitest harness)
- `@ghost-alpha/mcp-replay` — CLI binary + hardened loopback Studio server
- `@ghost-alpha/mcp-replay-studio` _(private)_ — React 19 + Tailwind CSS v4 Studio SPA (embedded CLI bundle + GitHub Pages demo)

See [ARCHITECTURE.md](./ARCHITECTURE.md), [docs/adr/0001-architecture-and-tape-format.md](./docs/adr/0001-architecture-and-tape-format.md), [SECURITY.md](./SECURITY.md), and [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

MIT © [Ghost Alpha](./LICENSE)
