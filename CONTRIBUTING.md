# Contributing

## Prerequisites

- Node.js `>= 22.5.0`
- `pnpm` `12.x`

## Local Workflow

```bash
pnpm install
pnpm run check       # build + typecheck + oxlint + oxfmt + knip + vitest
pnpm run build:demo  # standalone browser demo build
pnpm run bench       # reproducible benchmark suite
```

## Standards

- Keep `packages/contracts` and `packages/core` free of `node:*` imports.
- Zero bypasses (`@ts-ignore`, `as any`, empty `catch {}`, blanket `knip` or lint ignores).
- Follow Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `ci:`).
