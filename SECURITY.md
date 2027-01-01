# Security Policy

## Reporting a Vulnerability

Please report security issues privately through GitHub Security Advisories on this repository rather than opening a public issue.

## Built-In Security Invariants

- **Zero Shell Execution:** Stdio MCP recording invokes child processes strictly via `spawn(command, args, { shell: false })`.
- **In-Memory Redaction Before Disk:** Secrets are redacted across 3 layers (key-path, linear regex, Shannon entropy, including nested JSON strings inside `result.content[].text`) before serialization. Cassettes are written atomically with mode `0o600`.
- **Loopback-Only Servers:** Streamable HTTP proxy/replay servers and Studio refuse non-loopback binds by default (`127.0.0.1`).
- **Studio Authentication:** Ephemeral 256-bit CSPRNG `#token=` stripped immediately via `history.replaceState`, kept in JS memory only, verified with `timingSafeEqual`, paired with `Host`/`Origin` allowlists and strict CSP.
- **Injection-Safe GitHub Action:** `action.yml` passes all inputs through `env:` with zero inline `${{ }}` inside `run:`, uses `Map` lookup, `spawnSync("npx", ...)`, and randomized heredoc delimiters for `GITHUB_OUTPUT`.
