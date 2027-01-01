import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  parseJsonRpcMessage,
  type JsonRpcMessage,
  type McpTapeV1,
  type RedactionPolicy,
  type ReplayOptions,
  type ReplayStats,
} from '@ghost-alpha/mcp-replay-contracts';
import {
  ChaosEngine,
  ReplayMatcher,
  TapeRecorderSession,
  type ClockPort,
  type CryptoPrfPort,
} from '@ghost-alpha/mcp-replay-core';
import { SystemClock } from './clock.js';
import { NodeCryptoPrf } from './crypto-prf.js';
import { extractToolName } from './shared.js';
import { AtomicTapeStore } from './tape-store.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;

export interface HttpReplayServerOptions {
  readonly tape: McpTapeV1;
  readonly host?: string;
  readonly port?: number;
  readonly allowNonLoopback?: boolean;
  readonly replayOptions?: ReplayOptions;
  readonly crypto?: CryptoPrfPort;
  readonly clock?: ClockPort;
}

export interface HttpReplayServerHandle {
  readonly url: string;
  readonly port: number;
  getStats(): ReplayStats;
  close(): Promise<void>;
}

export interface HttpRecordProxyOptions {
  readonly upstreamUrl: string;
  readonly tapePath: string;
  readonly secretKey: Uint8Array;
  readonly host?: string;
  readonly port?: number;
  readonly allowNonLoopback?: boolean;
  readonly redactionPolicy?: RedactionPolicy;
  readonly ignoreArgPaths?: readonly string[];
  readonly zeroTelemetry?: boolean;
  readonly crypto?: CryptoPrfPort;
  readonly clock?: ClockPort;
}

export interface HttpRecordProxyHandle {
  readonly url: string;
  readonly port: number;
  close(): Promise<McpTapeV1>;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`HTTP payload exceeds ${MAX_HTTP_BODY_BYTES} bytes`);
    this.name = 'PayloadTooLargeError';
  }
}

function assertLoopbackHost(host: string, allowNonLoopback: boolean): void {
  if (!allowNonLoopback && !LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Refusing to bind non-loopback host "${host}". Pass allowNonLoopback: true to override.`,
    );
  }
}

function isAllowedLoopbackHostHeader(hostHeader: string | undefined, port: number): boolean {
  if (hostHeader === undefined) return false;
  const lower = hostHeader.trim().toLowerCase();
  return (
    lower === `127.0.0.1:${port}` || lower === `localhost:${port}` || lower === `[::1]:${port}`
  );
}

function isAllowedLoopbackOrigin(originHeader: string | undefined, port: number): boolean {
  if (originHeader === undefined) return true;
  const lower = originHeader.trim().toLowerCase();
  return (
    lower === `http://127.0.0.1:${port}` ||
    lower === `http://localhost:${port}` ||
    lower === `http://[::1]:${port}`
  );
}

function assertHttpUpstreamUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported upstream URL scheme "${parsed.protocol}". Expected http: or https:.`,
    );
  }
  return parsed;
}

async function readBodyLimited(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  let exceeded = false;

  await new Promise<void>((resolve, reject) => {
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_HTTP_BODY_BYTES) {
        if (!exceeded) {
          exceeded = true;
          reject(new PayloadTooLargeError());
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!exceeded) resolve();
    });
    req.on('error', (err) => {
      if (!exceeded) reject(err);
    });
  });

  return Buffer.concat(chunks).toString('utf8');
}

async function readResponseTextLimited(response: Response): Promise<string> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  const pump = async (): Promise<void> => {
    const { done, value } = await reader.read();
    if (done) return;
    total += value.byteLength;
    if (total > MAX_HTTP_BODY_BYTES) {
      await reader.cancel();
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
    return pump();
  };

  try {
    await pump();
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
  closeConnection = false,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(closeConnection ? { Connection: 'close' } : {}),
    ...headers,
  });
  if (closeConnection) {
    res.once('finish', () => {
      res.socket?.destroy();
    });
  }
  res.end(payload);
}

function writeSseEvent(res: ServerResponse, message: JsonRpcMessage): void {
  res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
}

function parseSseMessages(rawText: string): readonly JsonRpcMessage[] {
  const out: JsonRpcMessage[] = [];
  const blocks = rawText.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const jsonText = line.slice(5).trim();
      if (jsonText.length === 0) continue;
      try {
        const parsed = parseJsonRpcMessage(JSON.parse(jsonText));
        if (parsed.ok) {
          out.push(parsed.value);
        }
      } catch {
        // Ignore non-JSON SSE keepalive payloads.
      }
    }
  }
  return out;
}

/**
 * Starts a loopback-only Streamable HTTP (`POST`/`DELETE /mcp`) deterministic replay server
 * supporting both JSON and SSE responses plus seeded chaos fault injection.
 */
export async function startHttpReplayServer(
  options: HttpReplayServerOptions,
): Promise<HttpReplayServerHandle> {
  const host = options.host ?? '127.0.0.1';
  assertLoopbackHost(host, options.allowNonLoopback ?? false);

  const crypto = options.crypto ?? new NodeCryptoPrf();
  const clock = options.clock ?? new SystemClock();
  const matcher = new ReplayMatcher(options.tape, options.replayOptions);
  const chaos =
    options.replayOptions?.chaos !== undefined
      ? new ChaosEngine(options.replayOptions.chaos, crypto)
      : null;

  const callCounts = new Map<string, number>();
  let boundPort = 0;
  const enforceLoopback = !(options.allowNonLoopback ?? false);

  const server = createServer((req, res) => {
    void (async () => {
      if (enforceLoopback) {
        if (!isAllowedLoopbackHostHeader(req.headers.host, boundPort)) {
          sendJson(res, 403, { error: 'Forbidden Host header' });
          return;
        }
        if (!isAllowedLoopbackOrigin(req.headers.origin, boundPort)) {
          sendJson(res, 403, { error: 'Forbidden Origin header' });
          return;
        }
      }
      const reqUrl = new URL(req.url ?? '/', `http://${host}`);

      if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
        sendJson(res, 200, { ok: true, mode: 'replay' });
        return;
      }

      if (req.method === 'DELETE' && reqUrl.pathname === '/mcp') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method !== 'POST' || reqUrl.pathname !== '/mcp') {
        sendJson(res, 404, { error: 'Not Found' });
        return;
      }

      let rawBody: string;
      try {
        rawBody = await readBodyLimited(req);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: err.message }, undefined, true);
          return;
        }
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Invalid JSON body' },
        });
        return;
      }

      const validated = parseJsonRpcMessage(parsedJson);
      if (!validated.ok) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: validated.error.message },
        });
        return;
      }

      const msg = validated.value;
      if (!('method' in msg) || !('id' in msg)) {
        res.writeHead(202);
        res.end();
        return;
      }

      const toolName = extractToolName(msg.method, msg.params);
      const callKey = toolName !== undefined ? `${msg.method}:${toolName}` : msg.method;
      const callIndex = callCounts.get(callKey) ?? 0;
      callCounts.set(callKey, callIndex + 1);

      const reqAbort = new AbortController();
      req.on('close', () => reqAbort.abort());

      if (chaos !== null) {
        const decision = chaos.evaluate(msg.method, toolName, callIndex);
        if (decision.kind === 'inject') {
          matcher.recordChaosInjection();
          switch (decision.fault.kind) {
            case 'latency_spike':
              try {
                await clock.sleep(decision.resolvedLatencyMs ?? 0, reqAbort.signal);
              } catch {
                return;
              }
              break;
            case 'timeout_hang':
              try {
                await clock.sleep(decision.fault.hangMs, reqAbort.signal);
              } catch {
                return;
              }
              res.destroy();
              return;
            case 'http_status': {
              const extraHeaders: Record<string, string> = {};
              if (decision.fault.retryAfterSec !== undefined) {
                extraHeaders['Retry-After'] = String(decision.fault.retryAfterSec);
              }
              sendJson(
                res,
                decision.fault.status,
                {
                  error: decision.fault.message ?? `Injected HTTP ${decision.fault.status}`,
                },
                extraHeaders,
              );
              return;
            }
            case 'jsonrpc_error':
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: decision.fault.code,
                  message: decision.fault.message,
                  ...(decision.fault.data !== undefined ? { data: decision.fault.data } : {}),
                },
              });
              return;
            case 'tool_error':
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  content: [{ type: 'text', text: decision.fault.message }],
                  isError: true,
                },
              });
              return;
            case 'malformed_frame':
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(decision.fault.payload ?? '{"jsonrpc":"2.0",TRUNCATED');
              return;
            case 'stream_truncate':
              res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache',
              });
              for (let i = 0; i < decision.fault.emitCount; i++) {
                writeSseEvent(res, {
                  jsonrpc: '2.0',
                  method: 'notifications/progress',
                  params: { progress: i + 1 },
                });
              }
              res.destroy();
              return;
          }
        }
      }

      const match = matcher.match(msg.method, msg.params);
      if (!match.matched) {
        sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, error: match.error });
        return;
      }

      const responseMsg: JsonRpcMessage =
        match.response.status === 'result'
          ? { jsonrpc: '2.0', id: msg.id, result: match.response.result }
          : match.response.status === 'error'
            ? { jsonrpc: '2.0', id: msg.id, error: match.response.error }
            : {
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32001, message: match.response.reason },
              };

      const wantsSse =
        match.emittedNotifications.length > 0 &&
        (req.headers.accept?.includes('text/event-stream') ?? false);

      if (wantsSse) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        for (const notif of match.emittedNotifications) {
          writeSseEvent(res, {
            jsonrpc: '2.0',
            method: notif.method,
            ...(notif.params !== undefined ? { params: notif.params } : {}),
          });
        }
        writeSseEvent(res, responseMsg);
        res.end();
        return;
      }

      sendJson(res, 200, responseMsg);
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  boundPort = address.port;
  return {
    url: `http://${host}:${address.port}/mcp`,
    port: address.port,
    getStats: () => matcher.getStats(),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/**
 * Starts a loopback-only Streamable HTTP recording proxy forwarding `POST /mcp` to an
 * upstream MCP server via native `fetch`, redacting in memory, and saving `0o600` on `close()`.
 */
export async function startHttpRecordProxy(
  options: HttpRecordProxyOptions,
): Promise<HttpRecordProxyHandle> {
  const host = options.host ?? '127.0.0.1';
  const enforceLoopback = !(options.allowNonLoopback ?? false);
  assertLoopbackHost(host, !enforceLoopback);
  const upstreamUrl = assertHttpUpstreamUrl(options.upstreamUrl);

  const crypto = options.crypto ?? new NodeCryptoPrf();
  const clock = options.clock ?? new SystemClock();
  const store = new AtomicTapeStore();
  const recorder = new TapeRecorderSession({
    transport: 'streamable-http',
    clock,
    ...(options.ignoreArgPaths !== undefined ? { ignoreArgPaths: options.ignoreArgPaths } : {}),
  });

  let boundPort = 0;

  const server = createServer((req, res) => {
    void (async () => {
      if (enforceLoopback) {
        if (!isAllowedLoopbackHostHeader(req.headers.host, boundPort)) {
          sendJson(res, 403, { error: 'Forbidden Host header' });
          return;
        }
        if (!isAllowedLoopbackOrigin(req.headers.origin, boundPort)) {
          sendJson(res, 403, { error: 'Forbidden Origin header' });
          return;
        }
      }
      const reqUrl = new URL(req.url ?? '/', `http://${host}`);
      if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
        sendJson(res, 200, { ok: true, mode: 'record' });
        return;
      }
      if (req.method === 'DELETE' && reqUrl.pathname === '/mcp') {
        const sessionId = req.headers['mcp-session-id'];
        const deleteHeaders: Record<string, string> = {};
        if (typeof sessionId === 'string') {
          deleteHeaders['Mcp-Session-Id'] = sessionId;
        }
        const upstreamDel = await fetch(upstreamUrl, {
          method: 'DELETE',
          headers: deleteHeaders,
        });
        res.writeHead(upstreamDel.status);
        res.end();
        return;
      }
      if (req.method !== 'POST' || reqUrl.pathname !== '/mcp') {
        sendJson(res, 404, { error: 'Not Found' });
        return;
      }

      let rawBody: string;
      try {
        rawBody = await readBodyLimited(req);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: err.message }, undefined, true);
          return;
        }
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return;
      }
      let clientMsg: JsonRpcMessage | undefined;
      try {
        const parsed = parseJsonRpcMessage(JSON.parse(rawBody));
        if (parsed.ok) {
          clientMsg = parsed.value;
          recorder.onClientMessage(parsed.value);
        }
      } catch {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Invalid JSON body' },
        });
        return;
      }

      const forwardHeaders: Record<string, string> = {
        'Content-Type': req.headers['content-type'] ?? 'application/json',
        Accept: req.headers.accept ?? 'application/json, text/event-stream',
      };
      const sessionId = req.headers['mcp-session-id'];
      if (typeof sessionId === 'string') {
        forwardHeaders['Mcp-Session-Id'] = sessionId;
      }

      const upstreamRes = await fetch(upstreamUrl, {
        method: 'POST',
        headers: forwardHeaders,
        body: rawBody,
      });

      const contentType = upstreamRes.headers.get('content-type') ?? 'application/json';
      const upstreamText = await readResponseTextLimited(upstreamRes);

      if (clientMsg !== undefined) {
        if (contentType.includes('text/event-stream')) {
          for (const msg of parseSseMessages(upstreamText)) {
            recorder.onServerMessage(msg);
          }
        } else {
          try {
            const parsed = parseJsonRpcMessage(JSON.parse(upstreamText));
            if (parsed.ok) {
              recorder.onServerMessage(parsed.value);
            }
          } catch {
            // Non-JSON upstream error responses are passed through transparently.
          }
        }
      }

      res.writeHead(upstreamRes.status, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
      });
      res.end(upstreamText);
    })().catch((err: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: err.message }, undefined, true);
        return;
      }
      sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  boundPort = address.port;
  return {
    url: `http://${host}:${address.port}/mcp`,
    port: address.port,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      const tape = recorder.finalize(crypto, options.secretKey, options.redactionPolicy, {
        zeroTelemetry: options.zeroTelemetry ?? false,
      });
      await store.writeTapeAtomic(options.tapePath, tape, new AbortController().signal);
      return tape;
    },
  };
}
