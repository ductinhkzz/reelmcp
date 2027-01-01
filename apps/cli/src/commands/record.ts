import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { recordStdioSession, startHttpRecordProxy } from '@ghost-alpha/mcp-replay-transports';
import type { IoStreams } from '../io.js';

function resolveSecretKey(secretEnvName: string): Uint8Array {
  const envVal = process.env[secretEnvName];
  if (envVal !== undefined && envVal.length > 0) {
    return new TextEncoder().encode(envVal);
  }
  return randomBytes(32);
}

export async function runRecordCommand(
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
      upstream: { type: 'string' },
      port: { type: 'string' },
      'secret-env': { type: 'string', default: 'MCP_REPLAY_SECRET' },
      'no-redact': { type: 'boolean', default: false },
      'zero-telemetry': { type: 'boolean', default: false },
      'ignore-arg': { type: 'string', multiple: true },
    },
  });

  const outPath = parsed.values.out;
  if (outPath === undefined || outPath.length === 0) {
    io.stderr.write('Missing required flag: --out <path.mcp-tape.json>\n');
    return 1;
  }

  const secretEnv = parsed.values['secret-env'] ?? 'MCP_REPLAY_SECRET';
  const secretKey = resolveSecretKey(secretEnv);
  const redactionPolicy = {
    enabled: !parsed.values['no-redact'],
    keyLabel: process.env[secretEnv] !== undefined ? secretEnv : 'ephemeral-session',
  };
  const ignoreArgPaths = parsed.values['ignore-arg'] ?? [];

  const upstream = parsed.values.upstream;
  if (upstream !== undefined && upstream.length > 0) {
    const port = parsed.values.port !== undefined ? Number(parsed.values.port) : 0;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      io.stderr.write(`Invalid --port value: ${String(parsed.values.port)}\n`);
      return 1;
    }

    const proxy = await startHttpRecordProxy({
      upstreamUrl: upstream,
      tapePath: outPath,
      secretKey,
      port,
      redactionPolicy,
      ignoreArgPaths,
      zeroTelemetry: parsed.values['zero-telemetry'] ?? false,
    });
    io.stderr.write(`Recording Streamable HTTP MCP proxy listening at ${proxy.url}\n`);

    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener('abort', () => resolve(), { once: true });
    });

    const tape = await proxy.close();
    io.stderr.write(
      `Saved ${tape.session.entries.length} entries (redacted: ${tape.session.redaction.redactedCount}, sha256: ${tape.digest}) -> ${outPath}\n`,
    );
    return 0;
  }

  const command = cmdArgs[0];
  if (command === undefined || command.length === 0) {
    io.stderr.write(
      'Usage: mcp-replay record --out <tape.json> -- <cmd> [args...]\n   or: mcp-replay record --out <tape.json> --upstream <http://...>\n',
    );
    return 1;
  }

  const tape = await recordStdioSession({
    command,
    args: cmdArgs.slice(1),
    tapePath: outPath,
    secretKey,
    redactionPolicy,
    ignoreArgPaths,
    zeroTelemetry: parsed.values['zero-telemetry'] ?? false,
    clientInput: io.stdin,
    clientOutput: io.stdout,
    stderrOutput: io.stderr,
    signal,
  });

  io.stderr.write(
    `Saved ${tape.session.entries.length} entries (redacted: ${tape.session.redaction.redactedCount}, sha256: ${tape.digest}) -> ${outPath}\n`,
  );
  return 0;
}
