import { parseArgs } from 'node:util';
import { AtomicTapeStore } from '@ghost-alpha/reelmcp-transports';
import { buildCliDemoTapes } from '../demo-fixtures.js';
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

  const port = Number(parsed.values.port ?? '4343');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    io.stderr.write(`Invalid --port value: ${String(parsed.values.port)}\n`);
    return 1;
  }

  let tape;
  let baseTape;
  const tapePath = parsed.values.tape;
  if (tapePath === undefined || tapePath.length === 0) {
    const demo = buildCliDemoTapes();
    tape = demo.tape;
    baseTape = demo.baseTape;
    io.stderr.write('No --tape provided; launching Studio with built-in offline demo pair.\n');
  } else {
    const store = new AtomicTapeStore();
    tape = await store.readTape(tapePath, signal);
    baseTape =
      parsed.values.base !== undefined
        ? await store.readTape(parsed.values.base, signal)
        : undefined;
  }

  const handle = await startStudioServer({
    tape,
    ...(baseTape !== undefined ? { baseTape } : {}),
    port,
  });

  io.stdout.write(`ReelMCP Studio (loopback-only): ${handle.url}\n`);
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
