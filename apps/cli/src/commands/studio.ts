import { parseArgs } from 'node:util';
import { AtomicTapeStore } from '@ghost-alpha/mcp-replay-transports';
import type { IoStreams } from '../io.js';
import { startStudioServer } from '../studio/server.js';

export async function runStudioCommand(
  argv: readonly string[],
  io: IoStreams,
  signal: AbortSignal,
): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      tape: { type: 'string' },
      base: { type: 'string' },
      port: { type: 'string', default: '4343' },
    },
  });

  const tapePath = parsed.values.tape;
  if (tapePath === undefined || tapePath.length === 0) {
    io.stderr.write(
      'Usage: mcp-replay studio --tape <tape.json> [--base <base.tape.json>] [--port 4343]\n',
    );
    return 1;
  }

  const port = Number(parsed.values.port ?? '4343');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    io.stderr.write(`Invalid --port value: ${String(parsed.values.port)}\n`);
    return 1;
  }

  const store = new AtomicTapeStore();
  const tape = await store.readTape(tapePath, signal);
  const baseTape =
    parsed.values.base !== undefined ? await store.readTape(parsed.values.base, signal) : undefined;

  const handle = await startStudioServer({
    tape,
    ...(baseTape !== undefined ? { baseTape } : {}),
    port,
  });

  io.stdout.write(`MCP Replay Studio (loopback-only): ${handle.url}\n`);
  io.stderr.write('Press Ctrl+C to stop.\n');

  await new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener('abort', () => resolve(), { once: true });
  });

  await handle.close();
  return 0;
}
