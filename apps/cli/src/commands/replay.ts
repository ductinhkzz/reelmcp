import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  parseChaosConfig,
  type ChaosConfig,
  type ExhaustionPolicy,
  type ReplayMatchMode,
} from '@ghost-alpha/reelmcp-contracts';
import type { ReplayMatcherOptions } from '@ghost-alpha/reelmcp-core';
import {
  AtomicTapeStore,
  NodeCryptoPrf,
  serveStdioReplay,
  startHttpReplayServer,
} from '@ghost-alpha/reelmcp-transports';
import type { IoStreams } from '../io.js';

function parseMatchMode(raw: string): ReplayMatchMode | null {
  if (raw === 'canonical-args' || raw === 'exact' || raw === 'sequence' || raw === 'fuzzy-subset') {
    return raw;
  }
  return null;
}

function parseExhaustionPolicy(raw: string): ExhaustionPolicy | null {
  if (raw === 'error-miss' || raw === 'repeat-last' || raw === 'cycle') {
    return raw;
  }
  return null;
}

function parsePositiveIntFlag(raw: string | undefined, name: string): number | undefined | null {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) return null;
  void name;
  return num;
}

export async function runReplayCommand(
  argv: readonly string[],
  io: IoStreams,
  signal: AbortSignal,
): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      tape: { type: 'string' },
      transport: { type: 'string', default: 'stdio' },
      port: { type: 'string', default: '0' },
      match: { type: 'string', default: 'canonical-args' },
      exhaustion: { type: 'string', default: 'error-miss' },
      'ignore-arg': { type: 'string', multiple: true },
      'chaos-config': { type: 'string' },
      'secret-env': { type: 'string', default: 'REELMCP_SECRET' },
      'max-identical-calls': { type: 'string' },
      'max-total-calls': { type: 'string' },
    },
  });

  const tapePath = parsed.values.tape;
  if (tapePath === undefined || tapePath.length === 0) {
    io.stderr.write('Missing required flag: --tape <path.mcp-tape.json>\n');
    return 1;
  }

  const matchMode = parseMatchMode(parsed.values.match ?? 'canonical-args');
  if (matchMode === null) {
    io.stderr.write(`Invalid --match mode: ${String(parsed.values.match)}\n`);
    return 1;
  }

  const exhaustionPolicy = parseExhaustionPolicy(parsed.values.exhaustion ?? 'error-miss');
  if (exhaustionPolicy === null) {
    io.stderr.write(`Invalid --exhaustion policy: ${String(parsed.values.exhaustion)}\n`);
    return 1;
  }

  const maxConsecutiveIdenticalCalls = parsePositiveIntFlag(
    parsed.values['max-identical-calls'],
    '--max-identical-calls',
  );
  if (maxConsecutiveIdenticalCalls === null) {
    io.stderr.write(
      `Invalid --max-identical-calls value: ${String(parsed.values['max-identical-calls'])}\n`,
    );
    return 1;
  }

  const maxTotalCalls = parsePositiveIntFlag(parsed.values['max-total-calls'], '--max-total-calls');
  if (maxTotalCalls === null) {
    io.stderr.write(
      `Invalid --max-total-calls value: ${String(parsed.values['max-total-calls'])}\n`,
    );
    return 1;
  }

  let chaos: ChaosConfig | undefined;
  if (parsed.values['chaos-config'] !== undefined) {
    const rawChaosText = await readFile(parsed.values['chaos-config'], 'utf8');
    const chaosRes = parseChaosConfig(JSON.parse(rawChaosText) as unknown);
    if (!chaosRes.ok) {
      io.stderr.write(`${chaosRes.error.message}\n`);
      return 1;
    }
    chaos = chaosRes.value;
  }

  const secretEnv = parsed.values['secret-env'] ?? 'REELMCP_SECRET';
  const envSecret = process.env[secretEnv];

  const tape = await new AtomicTapeStore().readTape(tapePath, signal);
  const replayOptions: ReplayMatcherOptions = {
    matchMode,
    exhaustionPolicy,
    ignoreArgPaths: parsed.values['ignore-arg'] ?? [],
    ...(chaos !== undefined ? { chaos } : {}),
    ...(maxConsecutiveIdenticalCalls !== undefined ? { maxConsecutiveIdenticalCalls } : {}),
    ...(maxTotalCalls !== undefined ? { maxTotalCalls } : {}),
    ...(envSecret !== undefined && envSecret.length > 0
      ? {
          redaction: {
            crypto: new NodeCryptoPrf(),
            secretKey: new TextEncoder().encode(envSecret),
            policy: { mode: tape.session.redaction.mode },
          },
        }
      : {}),
  };

  if (parsed.values.transport === 'http') {
    const port = Number(parsed.values.port ?? '0');
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      io.stderr.write(`Invalid --port value: ${String(parsed.values.port)}\n`);
      return 1;
    }
    const server = await startHttpReplayServer({ tape, port, replayOptions });
    io.stderr.write(`Replay Streamable HTTP server listening at ${server.url}\n`);
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    await server.close();
    return 0;
  }

  if (parsed.values.transport !== 'stdio') {
    io.stderr.write(`Unsupported --transport value: ${String(parsed.values.transport)}\n`);
    return 1;
  }

  await serveStdioReplay({
    tape,
    input: io.stdin,
    output: io.stdout,
    signal,
    replayOptions,
  });
  return 0;
}
