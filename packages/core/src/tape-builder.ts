import type {
  CapabilitiesSnapshot,
  JsonRpcMessage,
  McpPromptDefinition,
  McpResourceDefinition,
  McpTapeV1,
  McpToolDefinition,
  RecordedNotification,
  RedactionPolicy,
  TapeEntry,
  TapeSession,
} from '@ghost-alpha/mcp-replay-contracts';
import { computeMatchKey } from './canonical.js';
import type { ClockPort, CryptoPrfPort } from './ports.js';
import { redactTapeSession } from './redactor.js';

interface PendingRequest {
  readonly method: string;
  readonly toolName?: string;
  readonly params?: unknown;
  readonly startOffsetMs: number;
  readonly notifications: RecordedNotification[];
}

function compareByKey<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  return items.toSorted((a, b) => {
    const ka = keyOf(a);
    const kb = keyOf(b);
    if (ka < kb) return -1;
    if (ka > kb) return 1;
    return 0;
  });
}

function extractToolName(method: string, params: unknown): string | undefined {
  if (method !== 'tools/call') return undefined;
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return undefined;
  const name = (params as Record<string, unknown>)['name'];
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}

export interface TapeRecorderOptions {
  readonly transport: 'stdio' | 'streamable-http';
  readonly clock: ClockPort;
  readonly ignoreArgPaths?: readonly string[];
}

/**
 * Correlates live JSON-RPC 2.0 requests, streaming notifications, and responses into
 * a canonical, redacted `.mcp-tape.json` v1 cassette.
 */
export class TapeRecorderSession {
  private readonly startMs: number;
  private readonly recordedAtIso: string;
  private readonly ignoreArgPaths: readonly string[];
  private readonly pending = new Map<string, PendingRequest>();
  private readonly entries: TapeEntry[] = [];
  private readonly entryTimings: Record<string, { startOffsetMs: number; durationMs: number }> = {};

  private protocolVersion = '2025-11-25';
  private serverInfo: { name: string; version: string } = { name: 'unknown', version: '0.0.0' };
  private tools: McpToolDefinition[] = [];
  private resources: McpResourceDefinition[] = [];
  private prompts: McpPromptDefinition[] = [];

  constructor(private readonly options: TapeRecorderOptions) {
    this.startMs = options.clock.nowMs();
    this.recordedAtIso = options.clock.isoNow();
    this.ignoreArgPaths = options.ignoreArgPaths ?? [];
  }

  onClientMessage(message: JsonRpcMessage): void {
    if (!('method' in message)) return;
    if ('id' in message && message.id !== null) {
      const idKey = `${typeof message.id}:${String(message.id)}`;
      const toolName = extractToolName(message.method, message.params);
      this.pending.set(idKey, {
        method: message.method,
        ...(toolName !== undefined ? { toolName } : {}),
        ...(message.params !== undefined ? { params: message.params } : {}),
        startOffsetMs: Math.max(0, this.options.clock.nowMs() - this.startMs),
        notifications: [],
      });
      return;
    }

    this.entries.push({
      kind: 'notification',
      seq: this.entries.length,
      direction: 'client->server',
      method: message.method,
      ...(message.params !== undefined ? { params: message.params } : {}),
    });
  }

  onServerMessage(message: JsonRpcMessage): void {
    if ('method' in message && !('id' in message)) {
      const notification: RecordedNotification = {
        method: message.method,
        direction: 'server->client',
        ...(message.params !== undefined ? { params: message.params } : {}),
      };
      // Attach to the most recent in-flight request if present (streaming progress/log events).
      const pendingValues = Array.from(this.pending.values());
      const activeReq = pendingValues[pendingValues.length - 1];
      if (activeReq !== undefined) {
        activeReq.notifications.push(notification);
        return;
      }
      this.entries.push({
        kind: 'notification',
        seq: this.entries.length,
        direction: 'server->client',
        method: message.method,
        ...(message.params !== undefined ? { params: message.params } : {}),
      });
      return;
    }

    if (!('id' in message) || message.id === null) return;
    const idKey = `${typeof message.id}:${String(message.id)}`;
    const req = this.pending.get(idKey);
    if (req === undefined) return;
    this.pending.delete(idKey);

    const endOffsetMs = Math.max(req.startOffsetMs, this.options.clock.nowMs() - this.startMs);
    const seq = this.entries.length;
    this.entryTimings[String(seq)] = {
      startOffsetMs: req.startOffsetMs,
      durationMs: endOffsetMs - req.startOffsetMs,
    };

    const response =
      'error' in message
        ? ({ status: 'error', error: message.error } as const)
        : ({ status: 'result', result: 'result' in message ? message.result : null } as const);

    if (response.status === 'result') {
      this.captureMetadata(req.method, response.result);
    }

    this.entries.push({
      kind: 'exchange',
      seq,
      direction: 'client->server',
      method: req.method,
      ...(req.toolName !== undefined ? { toolName: req.toolName } : {}),
      matchKey: computeMatchKey(req.method, req.params, this.ignoreArgPaths),
      request: req.params !== undefined ? { params: req.params } : {},
      response,
      emittedNotifications: req.notifications,
    });
  }

  finalize(
    crypto: CryptoPrfPort,
    secretKey: Uint8Array,
    redactionPolicy: RedactionPolicy = {},
    options?: { readonly zeroTelemetry?: boolean },
  ): McpTapeV1 {
    const capabilitiesSnapshot: CapabilitiesSnapshot = {
      tools: compareByKey(this.tools, (t) => t.name),
      resources: compareByKey(this.resources, (r) => r.uri),
      prompts: compareByKey(this.prompts, (p) => p.name),
    };

    const rawSession: TapeSession = {
      protocolVersion: this.protocolVersion,
      transport: this.options.transport,
      serverInfo: this.serverInfo,
      capabilitiesSnapshot,
      redaction: {
        enabled: redactionPolicy.enabled !== false,
        policyVersion: '1',
        mode: redactionPolicy.mode ?? 'hmac-sha256',
        redactedCount: 0,
      },
      entries: this.entries,
    };

    const { session, digest } = redactTapeSession(rawSession, crypto, secretKey, redactionPolicy);
    const totalDurationMs = options?.zeroTelemetry
      ? 0
      : Math.max(0, this.options.clock.nowMs() - this.startMs);

    return {
      schemaVersion: '1.0',
      digest,
      session,
      telemetry: {
        recordedAt: options?.zeroTelemetry ? '1970-01-01T00:00:00.000Z' : this.recordedAtIso,
        totalDurationMs,
        entryTimings: options?.zeroTelemetry ? {} : this.entryTimings,
      },
    };
  }

  private captureMetadata(method: string, result: unknown): void {
    if (typeof result !== 'object' || result === null || Array.isArray(result)) return;
    const obj = result as Record<string, unknown>;

    if (method === 'initialize') {
      if (typeof obj['protocolVersion'] === 'string') {
        this.protocolVersion = obj['protocolVersion'];
      }
      const info = obj['serverInfo'];
      if (typeof info === 'object' && info !== null && !Array.isArray(info)) {
        const rec = info as Record<string, unknown>;
        if (typeof rec['name'] === 'string' && typeof rec['version'] === 'string') {
          this.serverInfo = { name: rec['name'], version: rec['version'] };
        }
      }
      return;
    }

    if (method === 'tools/list' && Array.isArray(obj['tools'])) {
      this.tools = obj['tools'] as McpToolDefinition[];
      return;
    }
    if (method === 'resources/list' && Array.isArray(obj['resources'])) {
      this.resources = obj['resources'] as McpResourceDefinition[];
      return;
    }
    if (method === 'prompts/list' && Array.isArray(obj['prompts'])) {
      this.prompts = obj['prompts'] as McpPromptDefinition[];
    }
  }
}
