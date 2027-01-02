import { parseArgs } from 'node:util';
import { auditCapabilities, formatAuditMarkdown, formatAuditText } from '@ghost-alpha/reelmcp-core';
import { NodeCryptoPrf } from '@ghost-alpha/reelmcp-transports';
import type { IoStreams } from '../io.js';
import { resolveServerTargets, snapshotTargetsInMemory } from './server-targets.js';

export async function runAuditCommand(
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
      'max-tokens': { type: 'string' },
      'max-tool-tokens': { type: 'string' },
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

  let maxTotalTokens: number | undefined;
  if (parsed.values['max-tokens'] !== undefined) {
    const raw = parsed.values['max-tokens'].trim();
    const val = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(val)) {
      io.stderr.write(`Invalid --max-tokens value: ${String(parsed.values['max-tokens'])}\n`);
      return 1;
    }
    maxTotalTokens = val;
  }

  let maxToolTokens: number | undefined;
  if (parsed.values['max-tool-tokens'] !== undefined) {
    const raw = parsed.values['max-tool-tokens'].trim();
    const val = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(val)) {
      io.stderr.write(
        `Invalid --max-tool-tokens value: ${String(parsed.values['max-tool-tokens'])}\n`,
      );
      return 1;
    }
    maxToolTokens = val;
  }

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
      'No MCP servers found. Provide --config <file>, --url <http://...>, -- <cmd> [args...], or add .mcp.json / .cursor/mcp.json / .vscode/mcp.json.\n',
    );
    return 1;
  }

  const snapshots = await snapshotTargetsInMemory(targets, timeoutMs, signal);
  const report = auditCapabilities(snapshots, {
    crypto: new NodeCryptoPrf(),
    ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
    ...(maxToolTokens !== undefined ? { maxToolTokens } : {}),
  });

  if (format === 'json') {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (format === 'markdown') {
    io.stdout.write(formatAuditMarkdown(report));
  } else {
    io.stdout.write(formatAuditText(report));
  }

  return report.passed ? 0 : 3;
}
