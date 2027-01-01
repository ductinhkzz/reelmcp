import { parseArgs } from 'node:util';
import { verifyTape } from '@ghost-alpha/mcp-replay-core';
import { AtomicTapeStore, NodeCryptoPrf } from '@ghost-alpha/mcp-replay-transports';
import type { IoStreams } from '../io.js';

export async function runVerifyCommand(
  argv: readonly string[],
  io: IoStreams,
  signal: AbortSignal,
): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      tape: { type: 'string' },
      canary: { type: 'string', multiple: true },
      'no-secret-scan': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  const tapePath = parsed.values.tape;
  if (tapePath === undefined || tapePath.length === 0) {
    io.stderr.write('Missing required flag: --tape <path.mcp-tape.json>\n');
    return 1;
  }

  const envCanaries = (process.env['MCP_REPLAY_CANARIES'] ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const canaries = [...(parsed.values.canary ?? []), ...envCanaries];

  const tape = await new AtomicTapeStore().readTape(tapePath, signal);
  const report = verifyTape(tape, new NodeCryptoPrf(), {
    canaries,
    scanSecrets: !parsed.values['no-secret-scan'],
  });

  if (parsed.values.json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.passed) {
    io.stdout.write(
      `PASS: digest valid (${report.actualDigest.slice(0, 12)}…), 0 residual secrets, 0 canary leaks\n`,
    );
  } else {
    io.stdout.write(
      `FAIL: digestValid=${String(report.digestValid)}, residualSecrets=${report.residualSecretCount}, canaryLeaks=${report.canaryLeakCount}\n`,
    );
    for (const finding of report.findings) {
      io.stdout.write(`  - [${finding.kind}] ${finding.path}: ${finding.message}\n`);
    }
  }

  return report.passed ? 0 : 2;
}
