import { parseArgs } from 'node:util';
import { diffTapes, formatDiffMarkdown, type DiffOptions } from '@ghost-alpha/reelmcp-core';
import { AtomicTapeStore } from '@ghost-alpha/reelmcp-transports';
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
      'max-token-delta': { type: 'string' },
      'strict-descriptions': { type: 'boolean', default: false },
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
    io.stderr.write('Usage: reelmcp diff --base <base.tape.json> --candidate <new.tape.json>\n');
    return 1;
  }

  const format = parsed.values.format ?? 'text';
  if (format !== 'text' && format !== 'json' && format !== 'markdown') {
    io.stderr.write(`Invalid --format "${format}". Expected text, json, or markdown.\n`);
    return 1;
  }

  let maxTokenDelta: number | undefined;
  if (parsed.values['max-token-delta'] !== undefined) {
    maxTokenDelta = Number(parsed.values['max-token-delta']);
    if (!Number.isInteger(maxTokenDelta) || maxTokenDelta < 0) {
      io.stderr.write(
        `Invalid --max-token-delta value: ${String(parsed.values['max-token-delta'])}\n`,
      );
      return 1;
    }
  }

  const diffOptions: DiffOptions = {
    ...(maxTokenDelta !== undefined ? { maxTokenDelta } : {}),
    ...(parsed.values['strict-descriptions'] === true ? { strictDescriptions: true } : {}),
  };

  const store = new AtomicTapeStore();
  const [baseTape, candidateTape] = await Promise.all([
    store.readTape(basePath, signal),
    store.readTape(candidatePath, signal),
  ]);

  const report = diffTapes(baseTape, candidateTape, diffOptions);

  if (format === 'json') {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (format === 'markdown') {
    io.stdout.write(formatDiffMarkdown(report));
  } else {
    const budget = report.tokenBudget;
    const tokenSuffix =
      budget !== undefined
        ? ` | tokens: ${budget.baseTokens} → ${budget.candidateTokens} (${budget.deltaTokens >= 0 ? `+${budget.deltaTokens}` : String(budget.deltaTokens)})`
        : '';
    io.stdout.write(
      `${report.hasBreaking ? 'BREAKING' : 'PASS'}: ${report.breakingCount} breaking, ${report.nonBreakingCount} non-breaking, ${report.infoCount} info${tokenSuffix}\n`,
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
