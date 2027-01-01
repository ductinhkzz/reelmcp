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
} from '@ghost-alpha/reelmcp-contracts';
import { asMatchKey } from '@ghost-alpha/reelmcp-contracts/brand';
import { compileIgnorePaths, type CompiledIgnoreTrie } from './canonical.js';
import type { ClockPort, CryptoPrfPort } from './ports.js';
import { redactTapeSession } from './redactor.js';

const DEFAULT_MAX_PENDING_REQUESTS = 10_000;
const PLACEHOLDER_MATCH_KEY = asMatchKey('{"pending":true}');

interface PendingRequest {
  readonly idKey: string;
  readonly method: string;
  readonly toolName?: string;
  readonly params?: unknown;
  readonly progressTokenKey?: string;
  readonly startOffsetMs: number;
  readonly notifications: RecordedNotification[];
  prev: PendingRequest | null;
  next: PendingRequest | null;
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

function extractRequestProgressToken(params: unknown): string | undefined {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return undefined;
  const meta = (params as Record<string, unknown>)['_meta'];
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined;
  const token = (meta as Record<string, unknown>)['progressToken'];
  if (typeof token === 'string' || (typeof token === 'number' && Number.isFinite(token))) {
    return `${typeof token}:${String(token)}`;
  }
  return undefined;
}

function extractNotificationProgressToken(params: unknown): string | undefined {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return undefined;
  const token = (params as Record<string, unknown>)['progressToken'];
  if (typeof token === 'string' || (typeof token === 'number' && Number.isFinite(token))) {
    return `${typeof token}:${String(token)}`;
  }
  return undefined;
}

function isValidToolDef(raw: unknown): raw is McpToolDefinition {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  return (
    typeof rec['name'] === 'string' &&
    rec['name'].length > 0 &&
    typeof rec['inputSchema'] === 'object' &&
    rec['inputSchema'] !== null &&
    !Array.isArray(rec['inputSchema'])
  );
}

function isValidResourceDef(raw: unknown): raw is McpResourceDefinition {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  return (
    typeof rec['uri'] === 'string' &&
    rec['uri'].length > 0 &&
    typeof rec['name'] === 'string' &&
    rec['name'].length > 0
  );
}

function isValidPromptDef(raw: unknown): raw is McpPromptDefinition {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  return typeof rec['name'] === 'string' && rec['name'].length > 0;
}

export interface TapeRecorderOptions {
  readonly transport: 'stdio' | 'streamable-http';
  readonly clock: ClockPort;
  readonly ignoreArgPaths?: readonly string[];
  readonly maxPendingRequests?: number;
}

/**
 * Correlates live JSON-RPC 2.0 requests, streaming progress notifications (by `progressToken`
 * with `O(1)` tail-pointer fallback), and responses into a canonical, redacted `.mcp-tape.json` v1 cassette.
 */
export class TapeRecorderSession {
  private readonly startMs: number;
  private readonly recordedAtIso: string;
  private readonly ignoreTrie: CompiledIgnoreTrie;
  private readonly maxPendingRequests: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly pendingByProgressToken = new Map<string, PendingRequest>();
  private headPending: PendingRequest | null = null;
  private tailPending: PendingRequest | null = null;

  private readonly entries: TapeEntry[] = [];
  private readonly entryTimings: Record<string, { startOffsetMs: number; durationMs: number }> = {};

  private protocolVersion = '2025-11-25';
  private serverInfo: { name: string; version: string } = { name: 'unknown', version: '0.0.0' };
  private readonly toolsByName = new Map<string, McpToolDefinition>();
  private readonly resourcesByUri = new Map<string, McpResourceDefinition>();
  private readonly promptsByName = new Map<string, McpPromptDefinition>();

  constructor(private readonly options: TapeRecorderOptions) {
    this.startMs = options.clock.nowMs();
    this.recordedAtIso = options.clock.isoNow();
    this.ignoreTrie = compileIgnorePaths(options.ignoreArgPaths ?? []);
    this.maxPendingRequests = options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS;
  }

  onClientMessage(message: JsonRpcMessage): void {
    if (!('method' in message)) return;
    if ('id' in message && message.id !== null) {
      const idKey = `${typeof message.id}:${String(message.id)}`;
      const existing = this.pending.get(idKey);
      if (existing !== undefined) {
        this.unlinkPending(existing);
      }
      while (this.pending.size >= this.maxPendingRequests && this.headPending !== null) {
        this.unlinkPending(this.headPending);
      }

      const toolName = extractToolName(message.method, message.params);
      const progressTokenKey = extractRequestProgressToken(message.params);
      const req: PendingRequest = {
        idKey,
        method: message.method,
        ...(toolName !== undefined ? { toolName } : {}),
        ...(message.params !== undefined ? { params: message.params } : {}),
        ...(progressTokenKey !== undefined ? { progressTokenKey } : {}),
        startOffsetMs: Math.max(0, this.options.clock.nowMs() - this.startMs),
        notifications: [],
        prev: this.tailPending,
        next: null,
      };
      if (this.tailPending !== null) {
        this.tailPending.next = req;
      } else {
        this.headPending = req;
      }
      this.tailPending = req;
      this.pending.set(idKey, req);
      if (progressTokenKey !== undefined) {
        this.pendingByProgressToken.set(progressTokenKey, req);
      }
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
    // Handle both server notifications AND server-initiated requests (`sampling/createMessage`, `roots/list`)
    // without allowing a colliding server-request `id` to hijack an in-flight client request.
    if ('method' in message) {
      const notification: RecordedNotification = {
        method: message.method,
        direction: 'server->client',
        ...(message.params !== undefined ? { params: message.params } : {}),
      };
      if (!('id' in message)) {
        let target: PendingRequest | undefined;
        if (message.method === 'notifications/progress') {
          const ptok = extractNotificationProgressToken(message.params);
          if (ptok !== undefined) {
            target = this.pendingByProgressToken.get(ptok);
          }
        }
        if (target === undefined && this.tailPending !== null) {
          target = this.tailPending;
        }
        if (target !== undefined) {
          target.notifications.push(notification);
          return;
        }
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
    this.unlinkPending(req);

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

    // `matchKey` is finalized inside `redactTapeSession()` after redacting `request.params`
    // so keys never go through redundant JSON parse/re-redaction double-counting.
    this.entries.push({
      kind: 'exchange',
      seq,
      direction: 'client->server',
      method: req.method,
      ...(req.toolName !== undefined ? { toolName: req.toolName } : {}),
      matchKey: PLACEHOLDER_MATCH_KEY,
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
      tools: compareByKey([...this.toolsByName.values()], (t) => t.name),
      resources: compareByKey([...this.resourcesByUri.values()], (r) => r.uri),
      prompts: compareByKey([...this.promptsByName.values()], (p) => p.name),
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

    const { session, digest } = redactTapeSession(
      rawSession,
      crypto,
      secretKey,
      redactionPolicy,
      this.ignoreTrie,
    );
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

  private unlinkPending(req: PendingRequest): void {
    this.pending.delete(req.idKey);
    if (req.progressTokenKey !== undefined) {
      if (this.pendingByProgressToken.get(req.progressTokenKey) === req) {
        this.pendingByProgressToken.delete(req.progressTokenKey);
      }
    }
    if (req.prev !== null) req.prev.next = req.next;
    else this.headPending = req.next;
    if (req.next !== null) req.next.prev = req.prev;
    else this.tailPending = req.prev;
    req.prev = null;
    req.next = null;
  }

  private captureMetadata(method: string, result: unknown): void {
    if (typeof result !== 'object' || result === null || Array.isArray(result)) return;
    const obj = result as Record<string, unknown>;

    if (method === 'initialize') {
      if (typeof obj['protocolVersion'] === 'string' && obj['protocolVersion'].length > 0) {
        this.protocolVersion = obj['protocolVersion'];
      }
      const info = obj['serverInfo'];
      if (typeof info === 'object' && info !== null && !Array.isArray(info)) {
        const rec = info as Record<string, unknown>;
        if (
          typeof rec['name'] === 'string' &&
          rec['name'].length > 0 &&
          typeof rec['version'] === 'string' &&
          rec['version'].length > 0
        ) {
          this.serverInfo = { name: rec['name'], version: rec['version'] };
        }
      }
      return;
    }

    if (method === 'tools/list' && Array.isArray(obj['tools'])) {
      for (const tool of obj['tools']) {
        if (isValidToolDef(tool)) this.toolsByName.set(tool.name, tool);
      }
      return;
    }
    if (method === 'resources/list' && Array.isArray(obj['resources'])) {
      for (const resource of obj['resources']) {
        if (isValidResourceDef(resource)) this.resourcesByUri.set(resource.uri, resource);
      }
      return;
    }
    if (method === 'prompts/list' && Array.isArray(obj['prompts'])) {
      for (const prompt of obj['prompts']) {
        if (isValidPromptDef(prompt)) this.promptsByName.set(prompt.name, prompt);
      }
    }
  }
}
