# Testing Strategy — ReelMCP

ReelMCP follows a **5-Tier Testing Pyramid** designed to keep PR checks fast (`< 2s` locally) while catching security bypasses, algorithmic regressions, protocol desyncs, and real-world MCP chaos bugs before they ever ship.

## Tier Breakdown

| Tier       | Scope                            | Command                  | Purpose                                                                                                                                                                                                                                                                                                                                                                        |
| :--------- | :------------------------------- | :----------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tier 1** | Unit & Contract Matrix           | `pnpm test`              | Boundary validation across Zod contracts, `WireFramer.flush()`, 4×3 `ReplayMatcher` matrix, `SchemaDiffer` polarity matrix, `static-mask` & numeric redaction, `BrowserCryptoPrf ≡ NodeCryptoPrf` parity.                                                                                                                                                                      |
| **Tier 2** | Property-Based / Fuzzing         | `pnpm run test:fuzz`     | Deterministic seeded PRNG invariants (`FUZZ_SEED`, `FUZZ_ITERATIONS`): chunk-split invariance & crash-freedom, `canonicalJson` permutation invariance, `SchemaDiffer` reflexivity & polarity duality, redactor idempotency, and `ChaosEngine` convergence.                                                                                                                     |
| **Tier 3** | Adversarial Security Regressions | `pnpm run test:security` | Permanent locks against Red Team findings: marker smuggling, partial sensitive-key leaks, object-key/telemetry leaks, `__proto__` mutation, `constructor`/`toString` schema property bypasses, ReDoS (`< 50 ms`), 5,000-deep JSON stack safety, SSRF redirects, `413` limits, child env secret stripping, symlink/prefix escapes, and `action.yml` functional injection tests. |
| **Tier 4** | Real-Transport Chaos & CLI E2E   | `pnpm test`              | All **7 chaos fault kinds** verified end-to-end over real stdio pipes and real loopback Streamable HTTP, client disconnect abort cancellation, Naive vs. Resilient AI agent retry-loop E2E, and compiled CLI subprocess tests across all 6 commands (`snapshot`, `record`, `replay`, `verify`, `diff`, `studio`).                                                              |
| **Tier 5** | Performance & Bundle Budgets     | `pnpm run bench:check`   | Isolated subprocess RSS budget (`< 128 MB` for 10,000-entry `ReplayMatcher`), CLI Studio gzip bundle budget (`<= 80 KB` gz, zero Zod), cyclic schema diff, hostile ReDoS, and fragmented `WireFramer` budgets.                                                                                                                                                                 |

## Reproducing Fuzz Failures

Tier 2 uses a zero-dependency seeded PRNG (`mulberry32`). Override the seed or iteration count cleanly:

```bash
FUZZ_SEED=20270101 FUZZ_ITERATIONS=2000 pnpm run test:fuzz
```

## Synthetic Secret Policy

Never commit literal real-shaped credential strings (`sk_live_*`, `xoxb-*`, `AKIA*`, etc.) in test or demo files. Always assemble synthetic test tokens at runtime via `[...].join(...)` so GitHub Push Protection and secret scanners stay clean.

## Coverage Targets

- `packages/contracts`: `>= 95%` lines / `>= 90%` branches
- `packages/core`: `>= 95%` lines / `>= 90%` branches
- `packages/transports`: `>= 90%` lines / `>= 85%` branches
- `apps/cli`: `>= 85%` lines / `>= 80%` branches

## Local Demo Verification

All 4 runnable offline demos in `examples/` execute against the compiled `apps/cli/dist/cli.js` binary with zero network and zero API keys:

```bash
pnpm run demo:all
```
