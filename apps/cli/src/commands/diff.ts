import { parseArgs } from 'node:util';
import { diffTapes, formatDiffMarkdown } from '@ghost-alpha/mcp-replay-core';
import { AtomicTapeStore } from '@ghost-alpha/mcp-replay-transports';
import type { IoStreams } from '../io.js';

export async function runDiffCommand(
  argv: readonly string[],
  io: IoStreams,
  signal: AbortSignal,
): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      base: { type: 'string' },
      candidate: { type: 'string' },
      format: { type: 'string', default: 'text' },
      'no-fail-on-breaking': { type: 'boolean', default: false },
    },
  });

  const basePath = parsed.values.base;
  const candidatePath = parsed.values.candidate;
  if (
    basePath === undefined ||
    basePath.length === 0 ||
    candidatePath === undefined ||
    candidatePath.length === 0
  ) {
    io.stderr.write('Usage: mcp-replay diff --base <base.tape.json> --candidate <new.tape.json>\n');
    return 1;
  }

  const format = parsed.values.format ?? 'text';
  if (format !== 'text' && format !== 'json' && format !== 'markdown') {
    io.stderr.write(`Invalid --format "${format}". Expected text, json, or markdown.\n`);
    return 1;
  }

  const store = new AtomicTapeStore();
  const [baseTape, candidateTape] = await Promise.all([
    store.readTape(basePath, signal),
    store.readTape(candidatePath, signal),
  ]);

  const report = diffTapes(baseTape, candidateTape);

  if (format === 'json') {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (format === 'markdown') {
    io.stdout.write(formatDiffMarkdown(report));
  } else {
    io.stdout.write(
      `${report.hasBreaking ? 'BREAKING' : 'PASS'}: ${report.breakingCount} breaking, ${report.nonBreakingCount} non-breaking, ${report.infoCount} info\n`,
    );
    for (const ch of report.changes) {
      io.stdout.write(
        `  [${ch.severity}] ${ch.surface}:${ch.itemName} (${ch.path}) — ${ch.message}\n`,
      );
    }
  }

  if (report.hasBreaking && !parsed.values['no-fail-on-breaking']) {
    return 3;
  }
  return 0;
}
