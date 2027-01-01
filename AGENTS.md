# Repository Guide

This document describes architecture boundaries, commands, and conventions for contributors working on `mcp-replay`.

## Architecture & Module Direction

- `packages/contracts` (`@ghost-alpha/mcp-replay-contracts`): Zod v4 contracts and branded types. Zero `node:*` imports.
- `packages/core` (`@ghost-alpha/mcp-replay-core`): Pure browser-portable domain logic. Zero third-party runtime dependencies and zero `node:*` imports.
- `packages/transports` (`@ghost-alpha/mcp-replay-transports`): Node.js `>=22.5` built-in adapters (`stdio`, Streamable HTTP + SSE, `node:crypto`, atomic `0o600` tape store, Vitest harness).
- `apps/cli` (`@ghost-alpha/mcp-replay`): CLI entrypoint (`record`, `replay`, `verify`, `diff`, `studio`) and hardened loopback Studio server.
- `apps/studio` (`@ghost-alpha/mcp-replay-studio`, private): React 19 + Tailwind v4 SPA built as embedded CLI bundle and standalone GitHub Pages demo.

## Commands

- `pnpm run check`: builds all workspaces, runs `typecheck`, `oxlint --deny-warnings`, `oxfmt --check`, `knip`, and `vitest run`.
- `pnpm run build:demo`: builds the standalone browser demo into `apps/studio/dist-demo`.
- `pnpm run bench`: runs reproducible benchmarks (`apps/cli/scripts/benchmark.mjs`).
- `pnpm run release <patch|minor|major|X.Y.Z> [--dry-run]`: bumps versions atomically, runs `pnpm check`, commits, and tags.

## Engineering Rules

- Zero bypasses: no `@ts-ignore`, `as any`, empty `catch {}`, blanket lint/knip ignores, or `--no-verify`.
- Keep zero unused exports/files (`knip` runs in `check` with `includeEntryExports: true`).
- Use `spawn(..., { shell: false })`, never interpolate `${{ inputs.* }}` inside `run:` in GitHub Actions, and keep secrets/local scratch files strictly out of Git.
