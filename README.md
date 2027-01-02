# ReelMCP

[![CI](https://github.com/ductinhkzz/reelmcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ductinhkzz/reelmcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@ghost-alpha/reelmcp?color=16a34a)](https://www.npmjs.com/package/@ghost-alpha/reelmcp)
[![GitHub Marketplace](https://img.shields.io/badge/GitHub%20Marketplace-ReelMCP%20Verify%20%26%20Diff-16a34a?logo=githubactions&logoColor=white)](https://github.com/marketplace/actions/reelmcp-verify-diff)
[![Live Studio Demo](https://img.shields.io/badge/Live%20Studio-Browser%20Demo-0ea5e9)](https://ductinhkzz.github.io/reelmcp/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**Deterministic CI Contract, Canary, Token-Budget & Chaos Gate for MCP Servers and AI Agents.**

Record live Model Context Protocol (MCP) sessions (`stdio` or Streamable HTTP) into canonical, redacted `0o600` `.mcp-tape.json` cassettes — then replay offline with reproducible seeded chaos, block breaking schema regressions, prevent upfront context-window token bloat, detect tool-poisoning rug-pull descriptions, and prove zero secret/canary leaks in CI.

> Built in strict TypeScript (Hexagonal monorepo, zero-dependency browser-portable core, zero `node:*` imports in `contracts`/`core`, `oxlint --deny-warnings`, `knip` clean).

**Links:** [Interactive Browser Studio Demo](https://ductinhkzz.github.io/reelmcp/) · [GitHub Action](https://github.com/marketplace/actions/reelmcp-verify-diff) · [npm (`@ghost-alpha/reelmcp`)](https://www.npmjs.com/package/@ghost-alpha/reelmcp) · [Benchmarks](./BENCHMARKS.md) · [Testing Strategy](./TESTING.md)

![ReelMCP Studio — Interactive Waterfall, Canary Verifier, Schema Diff & Seeded Chaos Sandbox](https://raw.githubusercontent.com/ductinhkzz/reelmcp/main/docs/assets/studio-preview.png)

## Try It in 5 Seconds (100% Offline, Zero API Keys)

```bash
git clone https://github.com/ductinhkzz/reelmcp.git && cd reelmcp
pnpm install && pnpm run demo:all
```

| Demo Script                     | What It Proves in `< 2s`                                                                                                                                                                                            |
| :------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`pnpm run demo:schema-gate`** | Catches contravariant `inputSchema` narrowing, covariant `outputSchema` widening, removed `outputSchema` bounds, cyclic `#/$defs` changes, and removed `readOnlyHint: true` (outputs PR Markdown table, exits `3`). |
| **`pnpm run demo:chaos-agent`** | Runs a Naive AI Agent (fails `3/3` on `429 Retry-After`, `stream_truncate`, `tool_error`) vs. a Resilient AI Agent (`3/3` recovered cleanly) against the same deterministic `seed="ci-payments-42"`.                |
| **`pnpm run demo:zero-leak`**   | Records a leaky stdio CRM MCP server into `0o600`, verifies `0` residual/canary leaks, **replays the redacted tape offline with the server stopped**, then catches a tampered `base64(canary)` copy (exits `2`).    |
| **`pnpm run demo:mcp-guard`**   | Blocks a third-party MCP upgrade PR that silently adds **`+6,842` upfront context tokens** (`> +500` budget) AND injects an `<IMPORTANT> ... ~/.aws/credentials` rug-pull into `tool.description` (exits `3`).      |

## Why ReelMCP vs. Alternatives?

| Capability                                                           | Vitest + SDK `InMemoryTransport` | Official MCP Inspector (`--cli`) | MSW / Polly.js / WireMock | Promptfoo / `mcp-eval` | `devhelmhq/mcp-recorder` |                  **`@ghost-alpha/reelmcp`**                  |
| :------------------------------------------------------------------- | :------------------------------: | :------------------------------: | :-----------------------: | :--------------------: | :----------------------: | :----------------------------------------------------------: |
| Zero-network MCP `stdio` + Streamable HTTP record/replay             |           Manual stubs           |                No                |         HTTP only         |      Live/mocked       |           Yes            | **Yes** _(auth headers + `Mcp-Session-Id` + streaming SSE)_  |
| Redaction-aware offline round-trip replay                            |              Manual              |                No                |       Manual hooks        |           No           |      Explicit regex      |         **Yes** _(HMAC parity & template fallback)_          |
| RFC-6901 cycle-safe contravariant/covariant JSON Schema diff         |                No                |                No                |            No             |           No           |         Partial          |  **Yes** _(incl. `outputSchema` bounds & `$ref` siblings)_   |
| 3-layer redaction + `raw`/`url`/`base64`/`base64url` canary CI gate  |                No                |                No                |       Manual hooks        |           No           |      Env/regex only      | **Yes** _(scans keys, nested JSON, `session` & `telemetry`)_ |
| Seeded deterministic 7-fault MCP chaos + Agent Loop Guard (`-32009`) |              Manual              |                No                |      Partial (HTTP)       |           No           |            No            |      **Yes** _(all 7 faults in HTTP, stdio & harness)_       |
| Context-window token-bloat & rug-pull description poisoning gate     |                No                |                No                |            No             |        Partial         |            No            |    **Yes** (`--max-token-delta`, `--strict-descriptions`)    |

## Core CLI Commands

```bash
# Snapshot capabilities (tools, resources, prompts) directly from a live stdio MCP server
reelmcp snapshot --out ./baseline.mcp-tape.json -- node ./server.mjs

# Record a live stdio or authenticated Streamable HTTP session (redacted in memory, 0o600 atomic write)
reelmcp record --out ./session.mcp-tape.json --zero-telemetry -- node ./server.mjs
reelmcp record --out ./session.mcp-tape.json --upstream http://127.0.0.1:8080/mcp

# Verify SHA-256 digest, residual secrets, and encoded canary leaks (exit 2 on failure)
reelmcp verify --tape ./session.mcp-tape.json --canary "$SECRET_CANARY"

# Replay offline with deterministic seeded chaos + agent retry-loop guard (-32009)
reelmcp replay --tape ./session.mcp-tape.json --transport http --port 4000 \
  --chaos-config ./chaos.json --max-identical-calls 3

# CI contract + token-budget + rug-pull description gate (exit 3 on breaking)
reelmcp diff --base ./v1.mcp-tape.json --candidate ./v2.mcp-tape.json \
  --format markdown --max-token-delta 500

# Hardened loopback Studio (Waterfall + Canary + Schema Diff + Chaos Sandbox)
reelmcp studio --tape ./v2.mcp-tape.json --base ./v1.mcp-tape.json --port 4343
```

## GitHub Action

Install globally or run via `npx @ghost-alpha/reelmcp`, or drop **`ReelMCP Verify & Diff`** into any pull-request workflow to verify zero canary/secret leaks and block breaking MCP schema, token-budget, or rug-pull description changes:

```yaml
- name: Verify & Diff MCP Tape
  uses: ductinhkzz/reelmcp@v0.1.2
  with:
    command: verify-and-diff
    base-tape: ./tapes/baseline.mcp-tape.json
    tape: ./tapes/candidate.mcp-tape.json
    max-token-delta: '500'
    canaries: ${{ secrets.REELMCP_CANARIES }}
```

## Studio Demo & Drag-and-Drop Inspection

The standalone Studio runs the real `@ghost-alpha/reelmcp-core` engine client-side in your browser (`0` backend, `0` uploads). You can drag and drop any local `.mcp-tape.json` onto the Studio window to inspect its waterfall timeline, run canary scans, and simulate seeded chaos presets derived dynamically from your tape's tools.

## Quality, Security & Testing

- **5-Tier Testing Strategy:** See [TESTING.md](./TESTING.md) (`pnpm check`, `pnpm run test:security`, `pnpm run test:fuzz`, 7-fault real-transport chaos E2E, and `action.yml` functional injection tests).
- **Zero-Bypass Hard Gate:** `tsc -b`, `oxlint --deny-warnings`, `oxfmt --check`, `knip` (0 issues), `vitest`.
- **Measured Performance (`pnpm run bench:check`):** `581,925 frames/s` WireFramer, `777,255 matches/s` ReplayMatcher (`34.0 MB` heap for 10,000 entries), `14.70 ms` for 1,000 cyclic `$ref` tool diffs, `73.96 KB` gzip CLI Studio (`0` Zod). Full breakdown in [BENCHMARKS.md](./BENCHMARKS.md).

## Architecture

- [`packages/contracts`](./packages/contracts): Lazy Zod schemas, JSON-RPC 2.0 fast-path validator, `.mcp-tape.json` v1 types, `./brand` zero-Zod subpath.
- [`packages/core`](./packages/core): Browser-portable pure domain engine (canonical JSON, streaming `WireFramer`, 3-layer redactor, single-pass verifier, RFC-6901 schema differ, `TapeRecorderSession`, `ReplayMatcher`, `ChaosEngine`).
- [`packages/transports`](./packages/transports): Node.js adapters (`AtomicTapeStore`, hardened stdio proxy & `snapshotStdioServer`, SSRF-hardened Streamable HTTP SSE proxy/replay, 7-fault `createReplayHarness`).
- [`apps/cli`](./apps/cli): Unified `reelmcp` CLI + hardened loopback Studio server (`X-ReelMcp-Token`, CSP, `Host`/`Origin`/`Sec-Fetch-Site`, symlink/prefix containment).
- [`apps/studio`](./apps/studio): React 19 Studio UI + standalone zero-backend browser demo.

See [ARCHITECTURE.md](./ARCHITECTURE.md) and [docs/adr/0001-architecture-and-tape-format.md](./docs/adr/0001-architecture-and-tape-format.md).

## License

MIT © [Ghost Alpha](https://github.com/ductinhkzz)
