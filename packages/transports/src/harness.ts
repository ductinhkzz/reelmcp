import type {
  McpTapeV1,
  ReplayOptions,
  ReplayStats,
  VerifyReport,
} from '@ghost-alpha/mcp-replay-contracts';
import {
  ChaosEngine,
  ReplayMatcher,
  computeMatchKey,
  verifyTape,
  type ReplayMatchResult,
} from '@ghost-alpha/mcp-replay-core';
import { NodeCryptoPrf } from './crypto-prf.js';
import { startHttpReplayServer, type HttpReplayServerHandle } from './http-server.js';
import { AtomicTapeStore } from './tape-store.js';

export interface ReplayHarness {
  readonly tape: McpTapeV1;
  call(method: string, params?: unknown): ReplayMatchResult;
  callTool(name: string, args?: Readonly<Record<string, unknown>>): ReplayMatchResult;
  listTools(): ReplayMatchResult;
  verify(canaries?: readonly string[]): VerifyReport;
  getStats(): ReplayStats;
  startHttpServer(port?: number): Promise<HttpReplayServerHandle>;
}

/**
 * Programmatic Node/Vitest harness for deterministic MCP replay and chaos resilience testing.
 */
export async function createReplayHarness(
  source: McpTapeV1 | string,
  options: ReplayOptions = {},
): Promise<ReplayHarness> {
  const crypto = new NodeCryptoPrf();
  const tape =
    typeof source === 'string'
      ? await new AtomicTapeStore().readTape(source, new AbortController().signal)
      : source;
  const matcher = new ReplayMatcher(tape, options);
  const chaos = options.chaos !== undefined ? new ChaosEngine(options.chaos, crypto) : null;
  const callCounts = new Map<string, number>();

  const call = (method: string, params?: unknown): ReplayMatchResult => {
    const toolName =
      method === 'tools/call' &&
      typeof params === 'object' &&
      params !== null &&
      !Array.isArray(params) &&
      typeof (params as Record<string, unknown>)['name'] === 'string'
        ? String((params as Record<string, unknown>)['name'])
        : undefined;

    const key = toolName !== undefined ? `${method}:${toolName}` : method;
    const callIndex = callCounts.get(key) ?? 0;
    callCounts.set(key, callIndex + 1);

    if (chaos !== null) {
      const decision = chaos.evaluate(method, toolName, callIndex);
      if (decision.kind === 'inject') {
        matcher.recordChaosInjection();
        if (decision.fault.kind === 'jsonrpc_error') {
          return {
            matched: false,
            error: {
              code: decision.fault.code,
              message: decision.fault.message,
              ...(decision.fault.data !== undefined ? { data: decision.fault.data } : {}),
            },
          };
        }
        if (decision.fault.kind === 'tool_error') {
          return {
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
        }
      }
    }

    return matcher.match(method, params);
  };

  return {
    tape,
    call,
    callTool: (name, args = {}) => call('tools/call', { name, arguments: args }),
    listTools: () => call('tools/list', {}),
    verify: (canaries = []) => verifyTape(tape, crypto, { canaries }),
    getStats: () => matcher.getStats(),
    startHttpServer: (port = 0) => startHttpReplayServer({ tape, port, replayOptions: options }),
  };
}
