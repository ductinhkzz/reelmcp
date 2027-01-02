import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type {
  JsonRpcId,
  JsonRpcMessage,
  McpTapeV1,
  RedactionPolicy,
  ReplayStats,
} from '@ghost-alpha/reelmcp-contracts';
import {
  ChaosEngine,
  ReplayMatcher,
  TapeRecorderSession,
  WireFramer,
  WireFramerError,
  type ClockPort,
  type CryptoPrfPort,
  type ReplayMatcherOptions,
} from '@ghost-alpha/reelmcp-core';
import { SystemClock } from './clock.js';
import { NodeCryptoPrf } from './crypto-prf.js';
import { extractToolName } from './shared.js';
import { AtomicTapeStore } from './tape-store.js';

const DEFAULT_SECRET_ENV_NAME = 'REELMCP_SECRET';
const PENDING_HIGH_WATER = 64;
const PENDING_LOW_WATER = 32;

export interface RecordStdioOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly tapePath: string;
  readonly secretKey: Uint8Array;
  readonly secretEnvName?: string;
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
  readonly replayOptions?: ReplayMatcherOptions;
  readonly crypto?: CryptoPrfPort;
  readonly clock?: ClockPort;
}

export interface SnapshotStdioOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly tapePath?: string;
  readonly secretKey: Uint8Array;
  readonly secretEnvName?: string;
  readonly redactionPolicy?: RedactionPolicy;
  readonly zeroTelemetry?: boolean;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
  readonly crypto?: CryptoPrfPort;
  readonly clock?: ClockPort;
}

function buildSanitizedChildEnv(
  secretEnvName: string,
  extra?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...extra };
  // Never expose ReelMCP's redaction HMAC key to untrusted child MCP servers.
  delete merged[secretEnvName];
  delete merged[DEFAULT_SECRET_ENV_NAME];
  return merged;
}

function writeWithBackpressure(output: Writable, chunk: string | Uint8Array): Promise<void> {
  if (!output.writable || output.writableEnded || output.destroyed) {
    return Promise.resolve();
  }
  const ok = output.write(chunk);
  if (ok) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      output.removeListener('drain', done);
      output.removeListener('close', done);
      output.removeListener('error', done);
      resolve();
    };
    output.once('drain', done);
    output.once('close', done);
    output.once('error', done);
  });
}

function writeJsonRpcLine(output: Writable, message: JsonRpcMessage): Promise<void> {
  return writeWithBackpressure(output, `${JSON.stringify(message)}\n`);
}

function writeJsonRpcLinesSequential(
  output: Writable,
  messages: readonly JsonRpcMessage[],
  index = 0,
): Promise<void> {
  const message = messages[index];
  if (message === undefined) return Promise.resolve();
  return writeJsonRpcLine(output, message).then(() =>
    writeJsonRpcLinesSequential(output, messages, index + 1),
  );
}

function flushFramerOnEnd(framer: WireFramer, onMessage: (message: JsonRpcMessage) => void): void {
  try {
    for (const item of framer.flush()) {
      onMessage(item.message);
    }
  } catch {
    // Ignore incomplete trailing frames on EOF.
  }
}

function stopChildProcess(child: ChildProcess): void {
  if (!child.killed && child.exitCode === null) {
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }, 2_000);
    killTimer.unref();
  }
}

/**
 * Spawns a stdio MCP server strictly via `spawn(cmd, args, { shell: false })`, proxies
 * JSON-RPC messages bidirectionally with zero-copy framing & backpressure, strips the
 * redaction secret env var from the child, redacts in memory, and writes a `0o600` tape.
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

  if (options.signal.aborted) {
    const emptyTape = recorder.finalize(crypto, options.secretKey, options.redactionPolicy, {
      zeroTelemetry: options.zeroTelemetry ?? false,
    });
    await store.writeTapeAtomic(options.tapePath, emptyTape, new AbortController().signal);
    return emptyTape;
  }

  const childEnv = buildSanitizedChildEnv(
    options.secretEnvName ?? DEFAULT_SECRET_ENV_NAME,
    options.env,
  );
  const child = spawn(options.command, [...options.args], {
    shell: false,
    stdio: ['pipe', 'pipe', options.stderrOutput !== undefined ? 'pipe' : 'ignore'],
    env: childEnv,
  });

  if (options.stderrOutput !== undefined && child.stderr !== null) {
    child.stderr.pipe(options.stderrOutput);
  }

  const clientFramer = new WireFramer();
  const serverFramer = new WireFramer();

  const onAbort = (): void => {
    stopChildProcess(child);
  };
  options.signal.addEventListener('abort', onAbort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onClientDrain = (): void => {
        if (options.clientInput.isPaused()) options.clientInput.resume();
      };
      const onOutputDrain = (): void => {
        if (child.stdout !== null && child.stdout.isPaused()) child.stdout.resume();
      };
      const onPipeError = (err: NodeJS.ErrnoException): void => {
        if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') return;
        stopChildProcess(child);
        finish(err);
      };

      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        options.clientInput.removeListener('data', onClientData);
        options.clientInput.removeListener('end', onClientEnd);
        child.stdin?.removeListener('drain', onClientDrain);
        child.stdin?.removeListener('error', onPipeError);
        options.clientOutput.removeListener('drain', onOutputDrain);
        options.clientOutput.removeListener('error', onPipeError);
        if (err !== undefined) {
          reject(err);
        } else {
          resolve();
        }
      };

      const onClientData = (chunk: Buffer): void => {
        try {
          const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          const framed = clientFramer.push(view);
          for (const item of framed) {
            recorder.onClientMessage(item.message);
          }
          if (child.stdin !== null && child.stdin.writable) {
            const ok = child.stdin.write(chunk);
            if (!ok) options.clientInput.pause();
          }
        } catch (err) {
          stopChildProcess(child);
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      };

      const onClientEnd = (): void => {
        try {
          for (const item of clientFramer.flush()) {
            recorder.onClientMessage(item.message);
          }
        } catch {
          // Ignore incomplete trailing client frames on EOF.
        }
        if (child.stdin !== null && child.stdin.writable) {
          child.stdin.end();
        }
      };

      const onServerData = (chunk: Buffer): void => {
        try {
          const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          const framed = serverFramer.push(view);
          for (const item of framed) {
            recorder.onServerMessage(item.message);
          }
          if (options.clientOutput.writable) {
            const ok = options.clientOutput.write(chunk);
            if (!ok && child.stdout !== null) child.stdout.pause();
          }
        } catch (err) {
          stopChildProcess(child);
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      };

      child.stdin?.on('drain', onClientDrain);
      child.stdin?.on('error', onPipeError);
      options.clientOutput.on('drain', onOutputDrain);
      options.clientOutput.on('error', onPipeError);
      child.stdout?.on('data', onServerData);
      child.stdout?.on('end', () => {
        flushFramerOnEnd(serverFramer, (msg) => recorder.onServerMessage(msg));
      });
      child.on('error', (err) => finish(err));
      child.on('close', () => finish());

      options.clientInput.on('data', onClientData);
      options.clientInput.on('end', onClientEnd);
    });
  } finally {
    options.signal.removeEventListener('abort', onAbort);
  }

  const tape = recorder.finalize(crypto, options.secretKey, options.redactionPolicy, {
    zeroTelemetry: options.zeroTelemetry ?? false,
  });

  // Always persist with a non-aborted signal so Ctrl+C cleanly saves captured exchanges.
  await store.writeTapeAtomic(options.tapePath, tape, new AbortController().signal);
  return tape;
}

/**
 * Spawns a live stdio MCP server cleanly (`shell: false`, strips redaction secret),
 * captures `initialize` + paginated `tools/list` + `resources/list` + `prompts/list`,
 * redacts in memory, and writes a canonical `0o600` baseline/candidate tape.
 */
export async function snapshotStdioServer(options: SnapshotStdioOptions): Promise<McpTapeV1> {
  const crypto = options.crypto ?? new NodeCryptoPrf();
  const clock = options.clock ?? new SystemClock();
  const store = new AtomicTapeStore();
  const recorder = new TapeRecorderSession({ transport: 'stdio', clock });
  const timeoutMs = options.timeoutMs ?? 15_000;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal =
    options.signal !== undefined ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  const child = spawn(options.command, [...options.args], {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildSanitizedChildEnv(options.secretEnvName ?? DEFAULT_SECRET_ENV_NAME, options.env),
  });

  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  const MAX_STDERR_BYTES = 4096;
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrBytes >= MAX_STDERR_BYTES) return;
    const remaining = MAX_STDERR_BYTES - stderrBytes;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    stderrChunks.push(slice);
    stderrBytes += slice.length;
  });
  const formatWithStderr = (baseMessage: string): string => {
    const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
    return stderrText.length > 0 ? `${baseMessage}\nServer stderr: ${stderrText}` : baseMessage;
  };

  const framer = new WireFramer();
  const pendingWaiters = new Map<
    number,
    { resolve: (msg: JsonRpcMessage) => void; reject: (err: Error) => void }
  >();
  let nextId = 1;
  let closed = false;

  const cleanup = (err?: Error): void => {
    if (closed) return;
    closed = true;
    for (const waiter of pendingWaiters.values()) {
      waiter.reject(err ?? new Error(formatWithStderr('Snapshot server closed unexpectedly')));
    }
    pendingWaiters.clear();
  };

  child.on('error', (err) => cleanup(err));
  child.on('close', () =>
    cleanup(new Error(formatWithStderr('Snapshot server exited before completing handshake'))),
  );
  child.stdin?.on('error', () => {
    // Expected if child exits early.
  });
  combinedSignal.addEventListener(
    'abort',
    () => {
      stopChildProcess(child);
      cleanup(new Error(formatWithStderr(`Snapshot timed out or aborted after ${timeoutMs} ms`)));
    },
    { once: true },
  );

  child.stdout?.on('data', (chunk: Buffer) => {
    try {
      const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (const item of framer.push(view)) {
        recorder.onServerMessage(item.message);
        if (
          !('method' in item.message) &&
          'id' in item.message &&
          typeof item.message.id === 'number'
        ) {
          const waiter = pendingWaiters.get(item.message.id);
          if (waiter !== undefined) {
            pendingWaiters.delete(item.message.id);
            waiter.resolve(item.message);
          }
        }
      }
    } catch (err) {
      stopChildProcess(child);
      cleanup(err instanceof Error ? err : new Error(String(err)));
    }
  });

  const sendRequest = async (method: string, params?: unknown): Promise<JsonRpcMessage> => {
    if (closed || child.stdin === null || !child.stdin.writable) {
      throw new Error(`Cannot send "${method}": stdio snapshot server is closed`);
    }
    const id = nextId;
    nextId += 1;
    const msg: JsonRpcMessage =
      params !== undefined
        ? { jsonrpc: '2.0', id, method, params }
        : { jsonrpc: '2.0', id, method };
    recorder.onClientMessage(msg);
    const responsePromise = new Promise<JsonRpcMessage>((resolve, reject) => {
      pendingWaiters.set(id, { resolve, reject });
    });
    await writeJsonRpcLine(child.stdin, msg);
    return responsePromise;
  };

  try {
    await sendRequest('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'reelmcp-snapshot', version: '0.1.0' },
    });
    const initializedNotif: JsonRpcMessage = {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    };
    recorder.onClientMessage(initializedNotif);
    if (child.stdin !== null && child.stdin.writable) {
      await writeJsonRpcLine(child.stdin, initializedNotif);
    }

    const fetchPaginated = (method: string, cursor?: string, page = 0): Promise<void> => {
      if (page >= 50) return Promise.resolve();
      return sendRequest(method, cursor !== undefined ? { cursor } : {}).then((res) => {
        if ('error' in res || !('result' in res)) return;
        const resultObj = res.result;
        if (typeof resultObj !== 'object' || resultObj === null || Array.isArray(resultObj)) return;
        const nextCursor = (resultObj as Record<string, unknown>)['nextCursor'];
        if (typeof nextCursor !== 'string' || nextCursor.length === 0) return;
        return fetchPaginated(method, nextCursor, page + 1);
      });
    };

    await fetchPaginated('tools/list');
    await fetchPaginated('resources/list');
    await fetchPaginated('prompts/list');
  } finally {
    if (child.stdin !== null && child.stdin.writable) {
      child.stdin.end();
    }
    stopChildProcess(child);
    cleanup();
  }

  const tape = recorder.finalize(crypto, options.secretKey, options.redactionPolicy, {
    zeroTelemetry: options.zeroTelemetry ?? true,
  });
  if (options.tapePath !== undefined) {
    await store.writeTapeAtomic(options.tapePath, tape, new AbortController().signal);
  }
  return tape;
}

/**
 * Serves a deterministic zero-network stdio MCP replay server from a recorded tape,
 * supporting bounded request pipelining, backpressure, and all 7 seeded chaos faults.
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
  const callCounts = chaos !== null ? new Map<string, number>() : null;
  let truncated = false;
  let pendingCount = 0;

  const handleRequest = async (id: JsonRpcId, method: string, params: unknown): Promise<void> => {
    if (truncated || options.signal.aborted || options.output.writableEnded) return;

    const toolName = extractToolName(method, params);
    let callIndex = 0;
    if (callCounts !== null) {
      const callKey = toolName !== undefined ? `${method}:${toolName}` : method;
      callIndex = callCounts.get(callKey) ?? 0;
      callCounts.set(callKey, callIndex + 1);
    }

    if (chaos !== null) {
      const decision = chaos.evaluate(method, toolName, callIndex);
      if (decision.kind === 'inject') {
        matcher.recordChaosInjection();
        switch (decision.fault.kind) {
          case 'latency_spike':
            try {
              await clock.sleep(decision.resolvedLatencyMs ?? 0, options.signal);
            } catch {
              return;
            }
            if (truncated || options.signal.aborted || options.output.writableEnded) return;
            break;
          case 'timeout_hang':
            try {
              await clock.sleep(decision.fault.hangMs, options.signal);
            } catch {
              return;
            }
            return;
          case 'jsonrpc_error':
            await writeJsonRpcLine(options.output, {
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
            await writeJsonRpcLine(options.output, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: decision.fault.message }],
                isError: true,
              },
            });
            return;
          case 'malformed_frame':
            await writeWithBackpressure(
              options.output,
              `${decision.fault.payload ?? '{"jsonrpc":"2.0",TRUNCATED'}\n`,
            );
            return;
          case 'stream_truncate': {
            const truncateNotifs: JsonRpcMessage[] = Array.from(
              { length: decision.fault.emitCount },
              (_, i) => ({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: { progress: i + 1 },
              }),
            );
            await writeJsonRpcLinesSequential(options.output, truncateNotifs);
            truncated = true;
            options.output.end();
            return;
          }
          case 'http_status':
            await writeJsonRpcLine(options.output, {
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
      await writeJsonRpcLine(options.output, { jsonrpc: '2.0', id, error: match.error });
      return;
    }

    await writeJsonRpcLinesSequential(
      options.output,
      match.emittedNotifications.map((notif) => ({
        jsonrpc: '2.0' as const,
        method: notif.method,
        ...(notif.params !== undefined ? { params: notif.params } : {}),
      })),
    );

    if (match.response.status === 'result') {
      await writeJsonRpcLine(options.output, { jsonrpc: '2.0', id, result: match.response.result });
    } else if (match.response.status === 'error') {
      await writeJsonRpcLine(options.output, { jsonrpc: '2.0', id, error: match.response.error });
    } else {
      await writeJsonRpcLine(options.output, {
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
      if (truncated || options.signal.aborted) return;
      let framed;
      try {
        const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        framed = framer.push(view);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void writeJsonRpcLine(options.output, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: msg },
        });
        // Terminate on fatal limit errors to prevent runaway floods.
        if (
          err instanceof WireFramerError &&
          (err.code === 'FRAME_LIMIT_EXCEEDED' || err.code === 'HEADER_LIMIT_EXCEEDED')
        ) {
          finish();
        }
        return;
      }

      for (const item of framed) {
        const msg = item.message;
        if ('method' in msg && 'id' in msg) {
          pendingCount += 1;
          if (pendingCount >= PENDING_HIGH_WATER && !options.input.isPaused()) {
            options.input.pause();
          }
          chain = chain
            .then(() => handleRequest(msg.id, msg.method, msg.params))
            .catch((err: unknown) => {
              if (truncated || options.output.writableEnded) return;
              const message = err instanceof Error ? err.message : String(err);
              void writeJsonRpcLine(options.output, {
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32603, message: `Internal replay error: ${message}` },
              });
            })
            .finally(() => {
              pendingCount -= 1;
              if (
                !closed &&
                !truncated &&
                pendingCount <= PENDING_LOW_WATER &&
                options.input.isPaused()
              ) {
                options.input.resume();
              }
              if (truncated) finish();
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
