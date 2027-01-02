import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { snapshotHttpServer, snapshotStdioServer } from '@ghost-alpha/reelmcp-transports';
import type { IoStreams } from '../io.js';
import { parseHttpHeaders } from './server-targets.js';

function resolveSecretKey(secretEnvName: string): Uint8Array {
  const envVal = process.env[secretEnvName];
  if (envVal !== undefined && envVal.length > 0) {
    return new TextEncoder().encode(envVal);
  }
  return randomBytes(32);
}

export async function runSnapshotCommand(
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
      out: { type: 'string' },
      url: { type: 'string' },
      header: { type: 'string', multiple: true },
      'header-env': { type: 'string', multiple: true },
      'timeout-ms': { type: 'string', default: '15000' },
      'secret-env': { type: 'string', default: 'REELMCP_SECRET' },
      'no-redact': { type: 'boolean', default: false },
      'zero-telemetry': { type: 'boolean', default: true },
    },
  });

  const outPath = parsed.values.out;
  if (outPath === undefined || outPath.length === 0) {
    io.stderr.write('Missing required flag: --out <path.mcp-tape.json>\n');
    return 1;
  }

  const timeoutMs = Number(parsed.values['timeout-ms'] ?? '15000');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
    io.stderr.write(`Invalid --timeout-ms value: ${String(parsed.values['timeout-ms'])}\n`);
    return 1;
  }

  const secretEnv = parsed.values['secret-env'] ?? 'REELMCP_SECRET';
  const redactionPolicy = {
    enabled: !parsed.values['no-redact'],
    keyLabel: process.env[secretEnv] !== undefined ? secretEnv : 'ephemeral-session',
  };

  let tape;
  if (parsed.values.url !== undefined) {
    const headers = parseHttpHeaders(parsed.values.header, parsed.values['header-env']);
    tape = await snapshotHttpServer({
      url: parsed.values.url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      tapePath: outPath,
      secretKey: resolveSecretKey(secretEnv),
      timeoutMs,
      redactionPolicy,
      zeroTelemetry: parsed.values['zero-telemetry'] ?? true,
      signal,
    });
  } else {
    const command = cmdArgs[0];
    if (command === undefined || command.length === 0) {
      io.stderr.write(
        'Usage:\n' +
          '  reelmcp snapshot --out <tape.json> [--timeout-ms 15000] -- <cmd> [args...]\n' +
          '  reelmcp snapshot --out <tape.json> --url <http://...|https://...> [--header-env "Authorization=TOKEN"]\n',
      );
      return 1;
    }

    tape = await snapshotStdioServer({
      command,
      args: cmdArgs.slice(1),
      tapePath: outPath,
      secretKey: resolveSecretKey(secretEnv),
      secretEnvName: secretEnv,
      timeoutMs,
      redactionPolicy,
      zeroTelemetry: parsed.values['zero-telemetry'] ?? true,
      signal,
    });
  }

  const caps = tape.session.capabilitiesSnapshot;
  io.stderr.write(
    `Snapshotted ${caps.tools.length} tool(s), ${caps.resources.length} resource(s), ${caps.prompts.length} prompt(s) (sha256: ${tape.digest.slice(0, 12)}…) -> ${outPath}\n`,
  );
  return 0;
}
