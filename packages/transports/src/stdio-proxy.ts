import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type {
  JsonRpcId,
  JsonRpcMessage,
  McpTapeV1,
  RedactionPolicy,
  ReplayOptions,
  ReplayStats,
} from '@ghost-alpha/mcp-replay-contracts';
import {
  ChaosEngine,
  ReplayMatcher,
  TapeRecorderSession,
  WireFramer,
  type ClockPort,
  type CryptoPrfPort,
} from '@ghost-alpha/mcp-replay-core';
import { SystemClock } from './clock.js';
import { NodeCryptoPrf } from './crypto-prf.js';
import { extractToolName } from './shared.js';
import { AtomicTapeStore } from './tape-store.js';

export interface RecordStdioOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly tapePath: string;
  readonly secretKey: Uint8Array;
  readonly redactionPolicy?: RedactionPolicy;
  readonly ignoreArgPaths?: readonly string[];
  readonly zeroTelemetry?: boolean;
  readonly clientInput: Readable;
  readonly clientOutput: Writable;
  readonly stderrOutput?: Writable;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
  readonly crypto?: CryptoPrfPort;
  readonly clock?: ClockPort;
}

export interface ServeStdioReplayOptions {
  readonly tape: McpTapeV1;
  readonly input: Readable;
  readonly output: Writable;
  readonly signal: AbortSignal;
  readonly replayOptions?: ReplayOptions;
  readonly crypto?: CryptoPrfPort;
  readonly clock?: ClockPort;
}

function writeJsonRpcLine(output: Writable, message: JsonRpcMessage): void {
  output.write(`${JSON.stringify(message)}\n`);
}

/**
 * Spawns a stdio MCP server strictly via `spawn(cmd, args, { shell: false })`, proxies
 * JSON-RPC messages bidirectionally, redacts in memory, and writes a canonical `0o600` tape.
 */
export async function recordStdioSession(options: RecordStdioOptions): Promise<McpTapeV1> {
  const crypto = options.crypto ?? new NodeCryptoPrf();
  const clock = options.clock ?? new SystemClock();
  const store = new AtomicTapeStore();
  const recorder = new TapeRecorderSession({
    transport: 'stdio',
    clock,
    ...(options.ignoreArgPaths !== undefined ? { ignoreArgPaths: options.ignoreArgPaths } : {}),
  });

  const child = spawn(options.command, [...options.args], {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: options.env !== undefined ? { ...process.env, ...options.env } : process.env,
  });

  if (options.stderrOutput !== undefined) {
    child.stderr.pipe(options.stderrOutput);
  }

  const clientFramer = new WireFramer();
  const serverFramer = new WireFramer();

  const stopChild = (): void => {
    if (!child.killed && child.exitCode === null) {
      child.kill('SIGTERM');
      const killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
      }, 2_000);
      killTimer.unref();
    }
  };

  const onAbort = (): void => {
    stopChild();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      options.clientInput.removeListener('data', onClientData);
      options.clientInput.removeListener('end', onClientEnd);
      if (err !== undefined) {
        reject(err);
      } else {
        resolve();
      }
    };

    const onClientData = (chunk: Buffer): void => {
      try {
        const framed = clientFramer.push(new Uint8Array(chunk));
        for (const item of framed) {
          recorder.onClientMessage(item.message);
        }
        if (child.stdin.writable) {
          child.stdin.write(chunk);
        }
      } catch (err) {
        stopChild();
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const onClientEnd = (): void => {
      if (child.stdin.writable) {
        child.stdin.end();
      }
    };

    const onServerData = (chunk: Buffer): void => {
      try {
        const framed = serverFramer.push(new Uint8Array(chunk));
        for (const item of framed) {
          recorder.onServerMessage(item.message);
        }
        if (options.clientOutput.writable) {
          options.clientOutput.write(chunk);
        }
      } catch (err) {
        stopChild();
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    };

    child.stdout.on('data', onServerData);
    child.on('error', (err) => finish(err));
    child.on('close', () => finish());

    options.clientInput.on('data', onClientData);
    options.clientInput.on('end', onClientEnd);
  });

  options.signal.removeEventListener('abort', onAbort);

  const tape = recorder.finalize(crypto, options.secretKey, options.redactionPolicy, {
    zeroTelemetry: options.zeroTelemetry ?? false,
  });

  // Always persist with a non-aborted signal so Ctrl+C cleanly saves captured exchanges.
  await store.writeTapeAtomic(options.tapePath, tape, new AbortController().signal);
  return tape;
}

/**
 * Serves a deterministic zero-network stdio MCP replay server from a recorded tape,
 * optionally injecting reproducible seeded chaos faults.
 */
export async function serveStdioReplay(options: ServeStdioReplayOptions): Promise<ReplayStats> {
  const crypto = options.crypto ?? new NodeCryptoPrf();
  const clock = options.clock ?? new SystemClock();
  const matcher = new ReplayMatcher(options.tape, options.replayOptions);
  const chaos =
    options.replayOptions?.chaos !== undefined
      ? new ChaosEngine(options.replayOptions.chaos, crypto)
      : null;

  const framer = new WireFramer();
  const callCounts = new Map<string, number>();

  const handleRequest = async (id: JsonRpcId, method: string, params: unknown): Promise<void> => {
    const toolName = extractToolName(method, params);
    const callKey = toolName !== undefined ? `${method}:${toolName}` : method;
    const callIndex = callCounts.get(callKey) ?? 0;
    callCounts.set(callKey, callIndex + 1);

    if (chaos !== null) {
      const decision = chaos.evaluate(method, toolName, callIndex);
      if (decision.kind === 'inject') {
        matcher.recordChaosInjection();
        switch (decision.fault.kind) {
          case 'latency_spike':
            await clock.sleep(decision.resolvedLatencyMs ?? 0, options.signal);
            break;
          case 'timeout_hang':
            await clock.sleep(decision.fault.hangMs, options.signal);
            return;
          case 'jsonrpc_error':
            writeJsonRpcLine(options.output, {
              jsonrpc: '2.0',
              id,
              error: {
                code: decision.fault.code,
                message: decision.fault.message,
                ...(decision.fault.data !== undefined ? { data: decision.fault.data } : {}),
              },
            });
            return;
          case 'tool_error':
            writeJsonRpcLine(options.output, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: decision.fault.message }],
                isError: true,
              },
            });
            return;
          case 'malformed_frame':
            options.output.write(`${decision.fault.payload ?? '{"jsonrpc":"2.0",TRUNCATED'}\n`);
            return;
          case 'stream_truncate':
            options.output.write(
              `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n`,
            );
            options.output.end();
            return;
          case 'http_status':
            writeJsonRpcLine(options.output, {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32000 - decision.fault.status,
                message: decision.fault.message ?? `Injected HTTP ${decision.fault.status}`,
              },
            });
            return;
        }
      }
    }

    const match = matcher.match(method, params);
    if (!match.matched) {
      writeJsonRpcLine(options.output, { jsonrpc: '2.0', id, error: match.error });
      return;
    }

    for (const notif of match.emittedNotifications) {
      writeJsonRpcLine(options.output, {
        jsonrpc: '2.0',
        method: notif.method,
        ...(notif.params !== undefined ? { params: notif.params } : {}),
      });
    }

    if (match.response.status === 'result') {
      writeJsonRpcLine(options.output, { jsonrpc: '2.0', id, result: match.response.result });
    } else if (match.response.status === 'error') {
      writeJsonRpcLine(options.output, { jsonrpc: '2.0', id, error: match.response.error });
    } else {
      writeJsonRpcLine(options.output, {
        jsonrpc: '2.0',
        id,
        error: { code: -32001, message: match.response.reason },
      });
    }
  };

  let chain = Promise.resolve();

  await new Promise<void>((resolve) => {
    let closed = false;
    const finish = (): void => {
      if (closed) return;
      closed = true;
      options.input.removeListener('data', onData);
      options.input.removeListener('end', onEnd);
      options.signal.removeEventListener('abort', onAbort);
      resolve();
    };

    const onAbort = (): void => {
      finish();
    };

    const onData = (chunk: Buffer): void => {
      let framed;
      try {
        framed = framer.push(new Uint8Array(chunk));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        writeJsonRpcLine(options.output, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: msg },
        });
        return;
      }

      for (const item of framed) {
        const msg = item.message;
        if ('method' in msg && 'id' in msg) {
          chain = chain
            .then(() => handleRequest(msg.id, msg.method, msg.params))
            .catch((err: unknown) => {
              const message = err instanceof Error ? err.message : String(err);
              writeJsonRpcLine(options.output, {
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32603, message: `Internal replay error: ${message}` },
              });
            });
        }
      }
    };

    const onEnd = (): void => {
      void chain.finally(() => finish());
    };

    options.signal.addEventListener('abort', onAbort, { once: true });
    options.input.on('data', onData);
    options.input.on('end', onEnd);
  });

  await chain;
  return matcher.getStats();
}
