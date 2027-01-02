# ReelMCP

[![CI](https://github.com/ductinhkzz/reelmcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ductinhkzz/reelmcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@ghost-alpha/reelmcp?color=16a34a)](https://www.npmjs.com/package/@ghost-alpha/reelmcp)
[![GitHub Marketplace](https://img.shields.io/badge/GitHub%20Marketplace-ReelMCP%20Verify%20%26%20Diff-16a34a?logo=githubactions&logoColor=white)](https://github.com/marketplace/actions/reelmcp-verify-diff)
[![Live Studio Demo](https://img.shields.io/badge/Live%20Studio-Browser%20Demo-0ea5e9)](https://ductinhkzz.github.io/reelmcp/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**100% Offline MCP Lockfile, Contract & Context-Token-Budget CI Gate.**

Audit your project's `.mcp.json` / `.cursor/mcp.json` / `.vscode/mcp.json` servers in 5 seconds (stdio **and** Streamable HTTP) — rank upfront context-window token cost, detect cross-server tool shadowing, pin canonical SHA-256 schemas in `reelmcp.lock.json`, and block breaking contract regressions, silent token bloat, and description rug pulls in CI. Zero cloud API calls, zero telemetry, Node.js `>= 20.11.0`.

> Also includes deterministic offline `.mcp-tape.json` record/replay, 3-layer canary leak verification, and 7-fault seeded chaos testing. Built in strict TypeScript (Hexagonal monorepo, zero-dependency browser-portable core, `oxlint --deny-warnings`, `knip` clean).

**Links:** [Interactive Browser Studio Demo](https://ductinhkzz.github.io/reelmcp/) · [GitHub Action](https://github.com/marketplace/actions/reelmcp-verify-diff) · [npm (`@ghost-alpha/reelmcp`)](https://www.npmjs.com/package/@ghost-alpha/reelmcp) · [Benchmarks](./BENCHMARKS.md) · [Testing Strategy](./TESTING.md)

![ReelMCP Studio — Interactive Waterfall, Canary Verifier, Schema Diff & Seeded Chaos Sandbox](https://raw.githubusercontent.com/ductinhkzz/reelmcp/main/docs/assets/studio-preview.png)

## Try It in 5 Seconds (Zero Clone, Zero API Keys)

```bash
# Run the built-in audit + lockfile + token-bloat + rug-pull demo straight from npm
npx @ghost-alpha/reelmcp demo

# Audit MCP servers configured in your current repo (.mcp.json / .cursor/mcp.json / .vscode/mcp.json)
npx @ghost-alpha/reelmcp audit --max-tokens 15000

# Pin canonical tool/resource/prompt SHA-256 digests + schemas, then gate CI upgrades
npx @ghost-alpha/reelmcp lock --out ./reelmcp.lock.json
npx @ghost-alpha/reelmcp check --lock ./reelmcp.lock.json --max-token-delta 500 --strict-descriptions

# Launch loopback-only Studio with built-in demo pair (no --tape required)
npx @ghost-alpha/reelmcp studio
```

For the full suite of offline record/replay & chaos demos from source:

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

| Capability                                                           | Vitest + SDK `InMemoryTransport` | Official MCP Inspector (`--cli`) | MSW / Polly.js / WireMock | Promptfoo / `mcp-eval` | `devhelmhq/mcp-recorder` |                                      **`@ghost-alpha/reelmcp`**                                       |
| :------------------------------------------------------------------- | :------------------------------: | :------------------------------: | :-----------------------: | :--------------------: | :----------------------: | :---------------------------------------------------------------------------------------------------: |
| Zero-network MCP `stdio` + Streamable HTTP record/replay             |           Manual stubs           |                No                |         HTTP only         |      Live/mocked       |           Yes            |                      **Yes** _(auth headers + `Mcp-Session-Id` + streaming SSE)_                      |
| Redaction-aware offline round-trip replay                            |              Manual              |                No                |       Manual hooks        |           No           |      Explicit regex      |                              **Yes** _(HMAC parity & template fallback)_                              |
| RFC-6901 cycle-safe contravariant/covariant JSON Schema diff         |                No                |                No                |            No             |           No           |         Partial          |                       **Yes** _(incl. `outputSchema` bounds & `$ref` siblings)_                       |
| 3-layer redaction + `raw`/`url`/`base64`/`base64url` canary CI gate  |                No                |                No                |       Manual hooks        |           No           |      Env/regex only      |                     **Yes** _(scans keys, nested JSON, `session` & `telemetry`)_                      |
| Seeded deterministic 7-fault MCP chaos + Agent Loop Guard (`-32009`) |              Manual              |                No                |      Partial (HTTP)       |           No           |            No            |                           **Yes** _(all 7 faults in HTTP, stdio & harness)_                           |
| Context-window token-bloat & rug-pull description poisoning gate     |                No                |                No                |            No             |        Partial         |            No            | **Yes** (`--max-token-delta`, `--max-tool-token-delta`, `--max-tool-tokens`, `--strict-descriptions`) |

## Core CLI Commands

```bash
# Audit project-local MCP configs (add --global to include Claude Desktop / global Cursor)
reelmcp audit --max-tokens 15000 --max-tool-tokens 1200 --format markdown

# Lock canonical capability snapshots (stdio or remote Streamable HTTP at any endpoint URL)
reelmcp lock --out ./reelmcp.lock.json
reelmcp lock --url https://mcp.example.com/custom --header-env "Authorization=MCP_TOKEN" --out ./reelmcp.lock.json

# Gate PR upgrades against breaking RFC-6901 schema drift, per-tool & total token bloat, and description rug pulls
# Also tracks MCP/WebMCP annotation regressions (readOnlyHint, destructiveHint, idempotentHint, openWorldHint, effectHint)
reelmcp check --lock ./reelmcp.lock.json --max-token-delta 500 --max-tool-token-delta 200 --max-tool-tokens 1200 --strict-descriptions

# Snapshot capabilities from a live stdio OR Streamable HTTP MCP server
reelmcp snapshot --out ./baseline.mcp-tape.json -- node ./server.mjs
reelmcp snapshot --out ./remote.mcp-tape.json --url https://mcp.example.com/mcp --header-env "Authorization=MCP_TOKEN"

# Record a live stdio or authenticated Streamable HTTP session (redacted in memory, 0o600 atomic write)
reelmcp record --out ./session.mcp-tape.json --ignore-arg arguments.ts --ignore-arg arguments.requestId --zero-telemetry -- node ./server.mjs
reelmcp record --out ./session.mcp-tape.json --upstream http://127.0.0.1:8080/mcp

# Verify SHA-256 digest, residual secrets, and encoded canary leaks (exit 2 on failure)
reelmcp verify --tape ./session.mcp-tape.json --canary "$SECRET_CANARY"

# Replay offline with ignored dynamic args, deterministic seeded chaos + agent retry-loop guard (-32009)
reelmcp replay --tape ./session.mcp-tape.json --transport http --port 4000 \
  --ignore-arg arguments.ts --ignore-arg arguments.requestId \
  --chaos-config ./chaos.json --max-identical-calls 3

# CI contract + token-budget + rug-pull description gate (exit 3 on breaking)
reelmcp diff --base ./v1.mcp-tape.json --candidate ./v2.mcp-tape.json \
  --format markdown --max-token-delta 500 --max-tool-token-delta 200 --max-tool-tokens 1200

# Hardened loopback Studio (Waterfall + Canary + Schema Diff + Chaos Sandbox)
reelmcp studio --tape ./v2.mcp-tape.json --base ./v1.mcp-tape.json --port 4343
```

### Handling Dynamic Arguments in Replay (`--ignore-arg` & Match Modes)

When `tools/call` payloads contain volatile fields such as timestamps, nonces, or generated request IDs, `ReplayMatcher` strips dot-delimited volatile paths before computing the canonical RFC-8785 match key (traversing nested objects and arrays automatically; wildcards like JSONPath `$..id` are not currently used):

```bash
# CLI (supported on both record and replay)
reelmcp replay --tape ./session.mcp-tape.json --ignore-arg arguments.ts --ignore-arg arguments.requestId
```

```ts
// SDK
new ReplayMatcher(tape, {
  matchMode: 'canonical-args',
  ignoreArgPaths: ['arguments.ts', 'arguments.requestId'],
});
```

| Match Mode       | `ignoreArgPaths` | Behavior                                                                                       |
| :--------------- | :--------------: | :--------------------------------------------------------------------------------------------- |
| `canonical-args` |       Yes        | Default. Sorts keys (RFC-8785), strips configured volatile dot-paths, and matches by key.      |
| `exact`          |        No        | Strict canonical parameter equality with no ignored fields.                                    |
| `fuzzy-subset`   |       N/A        | Recorded params must be a deep subset of live params (useful when clients add dynamic fields). |
| `sequence`       |       N/A        | Replays recorded exchanges strictly in call order regardless of incoming request parameters.   |

## GitHub Action

Install globally or run via `npx @ghost-alpha/reelmcp`, or drop **`ReelMCP Verify & Diff`** into any pull-request workflow to verify zero canary/secret leaks and block breaking MCP schema, token-budget, or rug-pull description changes:

```yaml
- name: Check MCP Lockfile & Token Budget
  uses: ductinhkzz/reelmcp@v0.2.0
  with:
    command: check
    lockfile: ./reelmcp.lock.json
    max-token-delta: '500'
    max-tool-token-delta: '200'
    max-tool-tokens: '1200'
    strict-descriptions: 'true'

- name: Verify & Diff MCP Tape
  uses: ductinhkzz/reelmcp@v0.2.0
  with:
    command: verify-and-diff
    base-tape: ./tapes/baseline.mcp-tape.json
    tape: ./tapes/candidate.mcp-tape.json
    max-token-delta: '500'
    max-tool-token-delta: '200'
    max-tool-tokens: '1200'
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
