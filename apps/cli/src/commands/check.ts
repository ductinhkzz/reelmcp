import { parseArgs } from 'node:util';
import {
  checkMcpLockfile,
  formatLockCheckMarkdown,
  formatLockCheckText,
} from '@ghost-alpha/reelmcp-core';
import { NodeCryptoPrf, readLockfile } from '@ghost-alpha/reelmcp-transports';
import type { IoStreams } from '../io.js';
import { resolveServerTargets, snapshotTargetsInMemory } from './server-targets.js';

export async function runCheckCommand(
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
      lock: { type: 'string', default: './reelmcp.lock.json' },
      config: { type: 'string' },
      global: { type: 'boolean', default: false },
      url: { type: 'string' },
      name: { type: 'string' },
      header: { type: 'string', multiple: true },
      'header-env': { type: 'string', multiple: true },
      'max-token-delta': { type: 'string' },
      'strict-descriptions': { type: 'boolean', default: false },
      format: { type: 'string', default: 'text' },
      json: { type: 'boolean', default: false },
      'timeout-ms': { type: 'string', default: '15000' },
    },
  });

  const format = parsed.values.json ? 'json' : (parsed.values.format ?? 'text');
  if (format !== 'text' && format !== 'markdown' && format !== 'json') {
    io.stderr.write(`Invalid --format "${format}". Expected text | markdown | json.\n`);
    return 1;
  }

  let maxTokenDelta: number | undefined;
  if (parsed.values['max-token-delta'] !== undefined) {
    const val = Number(parsed.values['max-token-delta']);
    if (!Number.isInteger(val) || val < 0) {
      io.stderr.write(
        `Invalid --max-token-delta value: ${String(parsed.values['max-token-delta'])}\n`,
      );
      return 1;
    }
    maxTokenDelta = val;
  }

  const timeoutMs = Number(parsed.values['timeout-ms'] ?? '15000');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
    io.stderr.write(`Invalid --timeout-ms value: ${String(parsed.values['timeout-ms'])}\n`);
    return 1;
  }

  const lockfile = readLockfile(parsed.values.lock ?? './reelmcp.lock.json');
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
      'No MCP servers found to check against lockfile. Provide --config <file>, --url <http://...>, or -- <cmd> [args...].\n',
    );
    return 1;
  }

  const liveSnapshots = await snapshotTargetsInMemory(targets, timeoutMs, signal);
  const report = checkMcpLockfile(lockfile, liveSnapshots, new NodeCryptoPrf(), {
    ...(maxTokenDelta !== undefined ? { maxTokenDelta } : {}),
    strictDescriptions: parsed.values['strict-descriptions'] === true,
  });

  if (format === 'json') {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (format === 'markdown') {
    io.stdout.write(formatLockCheckMarkdown(report));
  } else {
    io.stdout.write(formatLockCheckText(report));
  }

  return report.passed ? 0 : 3;
}
