import { parseArgs } from 'node:util';
import { buildMcpLockfile } from '@ghost-alpha/reelmcp-core';
import { NodeCryptoPrf, writeLockfileAtomic } from '@ghost-alpha/reelmcp-transports';
import type { IoStreams } from '../io.js';
import { resolveServerTargets, snapshotTargetsInMemory } from './server-targets.js';

export async function runLockCommand(
  argv: readonly string[],
  io: IoStreams,
  signal: AbortSignal,
): Promise<number> {
  const sepIdx = argv.indexOf('--');
  const optionArgs = sepIdx === -1 ? argv : argv.slice(0, sepIdx);
  const cmdArgs = sepIdx === -1 ? [] : argv.slice(sepIdx + 1);

  const parsed = parseArgs({
    args: [...optionArgs],
    strict: true,
    options: {
      config: { type: 'string' },
      global: { type: 'boolean', default: false },
      url: { type: 'string' },
      name: { type: 'string' },
      header: { type: 'string', multiple: true },
      'header-env': { type: 'string', multiple: true },
      out: { type: 'string', default: './reelmcp.lock.json' },
      'timeout-ms': { type: 'string', default: '15000' },
    },
  });

  const timeoutMs = Number(parsed.values['timeout-ms'] ?? '15000');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
    io.stderr.write(`Invalid --timeout-ms value: ${String(parsed.values['timeout-ms'])}\n`);
    return 1;
  }

  const targets = resolveServerTargets({
    ...(parsed.values.config !== undefined ? { configPath: parsed.values.config } : {}),
    includeGlobal: parsed.values.global === true,
    ...(parsed.values.url !== undefined ? { url: parsed.values.url } : {}),
    ...(parsed.values.name !== undefined ? { name: parsed.values.name } : {}),
    ...(parsed.values.header !== undefined ? { header: parsed.values.header } : {}),
    ...(parsed.values['header-env'] !== undefined
      ? { headerEnv: parsed.values['header-env'] }
      : {}),
    commandArgs: cmdArgs,
  });

  if (targets.length === 0) {
    io.stderr.write(
      'No MCP servers found. Provide --config <file>, --url <http://...>, -- <cmd> [args...], or add .mcp.json.\n',
    );
    return 1;
  }

  const snapshots = await snapshotTargetsInMemory(targets, timeoutMs, signal);
  const lockfile = buildMcpLockfile(snapshots, new NodeCryptoPrf());
  const outPath = parsed.values.out ?? './reelmcp.lock.json';
  await writeLockfileAtomic(outPath, lockfile);

  const entries = Object.values(lockfile.servers);
  io.stdout.write(`Locked ${entries.length} MCP server(s) -> ${outPath}\n`);
  for (const entry of entries) {
    io.stdout.write(
      `  - ${entry.name} (${entry.transport}): ${entry.estimatedTokens} tokens | ${entry.toolCount} tools | sha256:${entry.capabilityDigest.slice(0, 12)}\n`,
    );
  }
  return 0;
}
