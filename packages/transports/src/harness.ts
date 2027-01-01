import type {
  ChaosFault,
  McpTapeV1,
  ReplayStats,
  VerifyReport,
} from '@ghost-alpha/reelmcp-contracts';
import {
  ChaosEngine,
  ReplayMatcher,
  computeMatchKey,
  verifyTape,
  type ReplayMatchResult,
  type ReplayMatcherOptions,
} from '@ghost-alpha/reelmcp-core';
import { SystemClock } from './clock.js';
import { NodeCryptoPrf } from './crypto-prf.js';
import { startHttpReplayServer, type HttpReplayServerHandle } from './http-server.js';
import { extractToolName } from './shared.js';
import { AtomicTapeStore } from './tape-store.js';

interface HarnessCallLogEntry {
  readonly method: string;
  readonly toolName?: string;
  readonly params?: unknown;
  readonly callIndex: number;
  readonly injectedFault?: ChaosFault;
  readonly injectedLatencyMs?: number;
  readonly matched: boolean;
}

export interface ReplayHarness {
  readonly tape: McpTapeV1;
  call(method: string, params?: unknown): ReplayMatchResult;
  callAsync(method: string, params?: unknown, signal?: AbortSignal): Promise<ReplayMatchResult>;
  callTool(name: string, args?: Readonly<Record<string, unknown>>): ReplayMatchResult;
  listTools(): ReplayMatchResult;
  verify(canaries?: readonly string[]): VerifyReport;
  getStats(): ReplayStats;
  getCallLog(): readonly HarnessCallLogEntry[];
  expectToolCalled(name: string, minTimes?: number): void;
  reset(): void;
  startHttpServer(port?: number): Promise<HttpReplayServerHandle>;
}

/**
 * Programmatic Node/Vitest harness for deterministic MCP replay and chaos resilience testing.
 * Handles ALL 7 chaos fault kinds explicitly (zero silent drops).
 */
export async function createReplayHarness(
  source: McpTapeV1 | string,
  options: ReplayMatcherOptions = {},
): Promise<ReplayHarness> {
  const crypto = new NodeCryptoPrf();
  const clock = new SystemClock();
  const tape =
    typeof source === 'string'
      ? await new AtomicTapeStore().readTape(source, new AbortController().signal)
      : source;
  const matcher = new ReplayMatcher(tape, options);
  const chaos = options.chaos !== undefined ? new ChaosEngine(options.chaos, crypto) : null;
  const callCounts = new Map<string, number>();
  const callLog: HarnessCallLogEntry[] = [];

  const executeCall = (
    method: string,
    params?: unknown,
  ): { readonly result: ReplayMatchResult; readonly latencyMs?: number } => {
    const toolName = extractToolName(method, params);
    const key = toolName !== undefined ? `${method}:${toolName}` : method;
    const callIndex = callCounts.get(key) ?? 0;
    callCounts.set(key, callIndex + 1);

    let injectedFault: ChaosFault | undefined;
    let injectedLatencyMs: number | undefined;

    if (chaos !== null) {
      const decision = chaos.evaluate(method, toolName, callIndex);
      if (decision.kind === 'inject') {
        matcher.recordChaosInjection();
        injectedFault = decision.fault;
        injectedLatencyMs = decision.resolvedLatencyMs;

        switch (decision.fault.kind) {
          case 'jsonrpc_error': {
            const result: ReplayMatchResult = {
              matched: false,
              error: {
                code: decision.fault.code,
                message: decision.fault.message,
                ...(decision.fault.data !== undefined ? { data: decision.fault.data } : {}),
              },
            };
            callLog.push({
              method,
              ...(toolName !== undefined ? { toolName } : {}),
              ...(params !== undefined ? { params } : {}),
              callIndex,
              injectedFault,
              matched: false,
            });
            return { result };
          }
          case 'tool_error': {
            const result: ReplayMatchResult = {
              matched: true,
              synthetic: true,
              emittedNotifications: [],
              response: {
                status: 'result',
                result: {
                  content: [{ type: 'text', text: decision.fault.message }],
                  isError: true,
                },
              },
              entry: {
                kind: 'exchange',
                seq: -1,
                direction: 'client->server',
                method,
                ...(toolName !== undefined ? { toolName } : {}),
                matchKey: computeMatchKey(method, params),
                request: params !== undefined ? { params } : {},
                response: {
                  status: 'result',
                  result: {
                    content: [{ type: 'text', text: decision.fault.message }],
                    isError: true,
                  },
                },
                emittedNotifications: [],
              },
            };
            callLog.push({
              method,
              ...(toolName !== undefined ? { toolName } : {}),
              ...(params !== undefined ? { params } : {}),
              callIndex,
              injectedFault,
              matched: true,
            });
            return { result };
          }
          case 'http_status': {
            const result: ReplayMatchResult = {
              matched: false,
              error: {
                code: -32000 - decision.fault.status,
                message: decision.fault.message ?? `Injected HTTP ${decision.fault.status}`,
                data: {
                  chaosFault: 'http_status',
                  status: decision.fault.status,
                  ...(decision.fault.retryAfterSec !== undefined
                    ? { retryAfterSec: decision.fault.retryAfterSec }
                    : {}),
                },
              },
            };
            callLog.push({
              method,
              ...(toolName !== undefined ? { toolName } : {}),
              ...(params !== undefined ? { params } : {}),
              callIndex,
              injectedFault,
              matched: false,
            });
            return { result };
          }
          case 'malformed_frame': {
            const result: ReplayMatchResult = {
              matched: false,
              error: {
                code: -32700,
                message: 'Injected malformed_frame fault',
                data: {
                  chaosFault: 'malformed_frame',
                  payload: decision.fault.payload ?? '{"jsonrpc":"2.0",TRUNCATED',
                },
              },
            };
            callLog.push({
              method,
              ...(toolName !== undefined ? { toolName } : {}),
              ...(params !== undefined ? { params } : {}),
              callIndex,
              injectedFault,
              matched: false,
            });
            return { result };
          }
          case 'stream_truncate': {
            const result: ReplayMatchResult = {
              matched: false,
              error: {
                code: -32005,
                message: `Injected stream_truncate fault after ${decision.fault.emitCount} notification(s)`,
                data: {
                  chaosFault: 'stream_truncate',
                  emitCount: decision.fault.emitCount,
                },
              },
            };
            callLog.push({
              method,
              ...(toolName !== undefined ? { toolName } : {}),
              ...(params !== undefined ? { params } : {}),
              callIndex,
              injectedFault,
              matched: false,
            });
            return { result };
          }
          case 'timeout_hang': {
            const result: ReplayMatchResult = {
              matched: false,
              error: {
                code: -32008,
                message: `Injected timeout_hang fault (${decision.fault.hangMs} ms)`,
                data: {
                  chaosFault: 'timeout_hang',
                  hangMs: decision.fault.hangMs,
                },
              },
            };
            callLog.push({
              method,
              ...(toolName !== undefined ? { toolName } : {}),
              ...(params !== undefined ? { params } : {}),
              callIndex,
              injectedFault,
              matched: false,
            });
            return { result };
          }
          case 'latency_spike':
            // Falls through to matched response; `callAsync()` sleeps for `injectedLatencyMs`.
            break;
        }
      }
    }

    const result = matcher.match(method, params);
    callLog.push({
      method,
      ...(toolName !== undefined ? { toolName } : {}),
      ...(params !== undefined ? { params } : {}),
      callIndex,
      ...(injectedFault !== undefined ? { injectedFault } : {}),
      ...(injectedLatencyMs !== undefined ? { injectedLatencyMs } : {}),
      matched: result.matched,
    });
    return injectedLatencyMs !== undefined ? { result, latencyMs: injectedLatencyMs } : { result };
  };

  return {
    tape,
    call: (method, params) => executeCall(method, params).result,
    callAsync: async (method, params, signal) => {
      const outcome = executeCall(method, params);
      if (outcome.latencyMs !== undefined && outcome.latencyMs > 0) {
        await clock.sleep(outcome.latencyMs, signal ?? new AbortController().signal);
      }
      return outcome.result;
    },
    callTool: (name, args = {}) => executeCall('tools/call', { name, arguments: args }).result,
    listTools: () => executeCall('tools/list', {}).result,
    verify: (canaries = []) => verifyTape(tape, crypto, { canaries }),
    getStats: () => matcher.getStats(),
    getCallLog: () => callLog,
    expectToolCalled: (name, minTimes = 1) => {
      const actual = callLog.filter((c) => c.method === 'tools/call' && c.toolName === name).length;
      if (actual < minTimes) {
        throw new Error(
          `Expected tool "${name}" to be called at least ${minTimes} time(s), got ${actual}`,
        );
      }
    },
    reset: () => {
      matcher.reset();
      callCounts.clear();
      callLog.length = 0;
    },
    startHttpServer: (port = 0) => startHttpReplayServer({ tape, port, replayOptions: options }),
  };
}
