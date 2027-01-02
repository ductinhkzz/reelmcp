import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  parseJsonRpcMessage,
  type JsonRpcMessage,
  type McpTapeV1,
  type RedactionPolicy,
  type ReplayStats,
} from '@ghost-alpha/reelmcp-contracts';
import {
  ChaosEngine,
  ReplayMatcher,
  TapeRecorderSession,
  type ClockPort,
  type CryptoPrfPort,
  type ReplayMatcherOptions,
} from '@ghost-alpha/reelmcp-core';
import { SystemClock } from './clock.js';
import { NodeCryptoPrf } from './crypto-prf.js';
import { extractToolName } from './shared.js';
import { AtomicTapeStore } from './tape-store.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;
const FORWARDED_AUTH_HEADERS = [
  'authorization',
  'x-api-key',
  'mcp-protocol-version',
  'mcp-session-id',
] as const;

export interface HttpReplayServerOptions {
  readonly tape: McpTapeV1;
  readonly host?: string;
  readonly port?: number;
  readonly allowNonLoopback?: boolean;
  readonly replayOptions?: ReplayMatcherOptions;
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
  readonly upstreamTimeoutMs?: number;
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

function formatUrlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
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

function sanitizeResponseContentType(raw: string | null): string {
  if (raw === null) return 'application/json; charset=utf-8';
  const lower = raw.toLowerCase();
  if (lower.includes('text/event-stream')) return 'text/event-stream; charset=utf-8';
  if (lower.includes('application/json')) return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

function parseReqUrl(rawUrl: string | undefined, host: string, port: number): URL | null {
  try {
    return new URL(rawUrl ?? '/', `http://${formatUrlHost(host)}:${port}`);
  } catch {
    return null;
  }
}

async function readBodyLimited(req: IncomingMessage): Promise<string> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > MAX_HTTP_BODY_BYTES) {
      req.pause();
      throw new PayloadTooLargeError();
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let exceeded = false;

  await new Promise<void>((resolve, reject) => {
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_HTTP_BODY_BYTES) {
        if (!exceeded) {
          exceeded = true;
          req.pause();
          reject(new PayloadTooLargeError());
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!exceeded) resolve();
    });
    req.on('aborted', () => {
      if (!exceeded) reject(new Error('Request aborted prematurely'));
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

  const pump = (): Promise<void> =>
    reader.read().then(({ done, value }) => {
      if (done) return;
      total += value.byteLength;
      if (total > MAX_HTTP_BODY_BYTES) {
        return reader.cancel().then(() => {
          throw new PayloadTooLargeError();
        });
      }
      chunks.push(value);
      return pump();
    });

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
    'Content-Length': String(Buffer.byteLength(payload)),
    'X-Content-Type-Options': 'nosniff',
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

function writeSseEvent(res: ServerResponse, message: JsonRpcMessage): Promise<void> {
  const frame = `event: message\ndata: ${JSON.stringify(message)}\n\n`;
  if (res.write(frame)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      res.removeListener('drain', done);
      res.removeListener('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
  });
}

function writeSseEventsSequential(
  res: ServerResponse,
  messages: readonly JsonRpcMessage[],
  index = 0,
): Promise<void> {
  const message = messages[index];
  if (message === undefined) return Promise.resolve();
  return writeSseEvent(res, message).then(() => writeSseEventsSequential(res, messages, index + 1));
}

function waitForDrainOrClose(res: ServerResponse): Promise<void> {
  return new Promise<void>((resolve) => {
    const doneDrain = (): void => {
      res.removeListener('drain', doneDrain);
      res.removeListener('close', doneDrain);
      resolve();
    };
    res.once('drain', doneDrain);
    res.once('close', doneDrain);
  });
}

function processSseBlock(block: string, recorder: TapeRecorderSession): void {
  const lines = block.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const after = line.slice(5);
    dataLines.push(after.startsWith(' ') ? after.slice(1) : after);
  }
  if (dataLines.length === 0) return;
  const joined = dataLines.join('\n').trim();
  if (joined.length === 0) return;
  try {
    const parsed = parseJsonRpcMessage(JSON.parse(joined));
    if (parsed.ok) recorder.onServerMessage(parsed.value);
  } catch {
    // Ignore non-JSON SSE keepalive payloads.
  }
}

function configureServerTimeouts(server: ReturnType<typeof createServer>): void {
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;
}

/**
 * Starts a loopback-only Streamable HTTP (`POST`/`DELETE /mcp`) deterministic replay server
 * supporting IPv6 `[::1]`, JSON/SSE responses, disconnect cancellation, and all 7 chaos faults.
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

  const callCounts = chaos !== null ? new Map<string, number>() : null;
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
      const reqUrl = parseReqUrl(req.url, host, boundPort);
      if (reqUrl === null) {
        sendJson(res, 400, { error: 'Malformed request URL' });
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
        sendJson(res, 200, { ok: true, mode: 'replay' });
        return;
      }

      if (req.method === 'DELETE' && reqUrl.pathname === '/mcp') {
        res.writeHead(204, { 'X-Content-Type-Options': 'nosniff' });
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
        res.writeHead(202, { 'X-Content-Type-Options': 'nosniff' });
        res.end();
        return;
      }

      const toolName = extractToolName(msg.method, msg.params);
      let callIndex = 0;
      if (callCounts !== null) {
        const callKey = toolName !== undefined ? `${msg.method}:${toolName}` : msg.method;
        callIndex = callCounts.get(callKey) ?? 0;
        callCounts.set(callKey, callIndex + 1);
      }

      // Listen on `res` close (NOT `req` close, which fires once body finishes reading in Node 16+).
      const reqAbort = new AbortController();
      const onResClose = (): void => {
        if (!res.writableEnded) reqAbort.abort();
      };
      res.once('close', onResClose);

      try {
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
                res.writeHead(200, {
                  'Content-Type': 'application/json; charset=utf-8',
                  'X-Content-Type-Options': 'nosniff',
                });
                res.end(decision.fault.payload ?? '{"jsonrpc":"2.0",TRUNCATED');
                return;
              case 'stream_truncate': {
                res.writeHead(200, {
                  'Content-Type': 'text/event-stream; charset=utf-8',
                  'X-Content-Type-Options': 'nosniff',
                  'Cache-Control': 'no-cache',
                });
                const events: JsonRpcMessage[] = Array.from(
                  { length: decision.fault.emitCount },
                  (_, i) => ({
                    jsonrpc: '2.0',
                    method: 'notifications/progress',
                    params: { progress: i + 1 },
                  }),
                );
                await writeSseEventsSequential(res, events);
                res.destroy();
                return;
              }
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
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-cache',
          });
          const sseMessages: JsonRpcMessage[] = [];
          for (const notif of match.emittedNotifications) {
            sseMessages.push(
              notif.params !== undefined
                ? { jsonrpc: '2.0', method: notif.method, params: notif.params }
                : { jsonrpc: '2.0', method: notif.method },
            );
          }
          sseMessages.push(responseMsg);
          await writeSseEventsSequential(res, sseMessages);
          res.end();
          return;
        }

        sendJson(res, 200, responseMsg);
      } finally {
        res.removeListener('close', onResClose);
      }
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      } else {
        res.end();
      }
    });
  });

  configureServerTimeouts(server);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      server.removeListener('error', reject);
      boundPort = (server.address() as AddressInfo).port;
      resolve();
    });
  });

  const urlHost = formatUrlHost(host);
  return {
    url: `http://${urlHost}:${boundPort}/mcp`,
    port: boundPort,
    getStats: () => matcher.getStats(),
    close: () => {
      server.closeIdleConnections();
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * Starts a loopback-only Streamable HTTP recording proxy with:
 * - SSRF-hardened `fetch` (`redirect: 'manual'`, explicit timeout + disconnect abort)
 * - Allowlisted auth/session header forwarding (`Authorization`, `X-API-Key`, `Mcp-Session-Id`, `MCP-Protocol-Version`)
 * - True incremental SSE streaming pass-through & recording
 * - Atomic `0o600` redacted cassette save on `close()`.
 */
export async function startHttpRecordProxy(
  options: HttpRecordProxyOptions,
): Promise<HttpRecordProxyHandle> {
  const host = options.host ?? '127.0.0.1';
  const enforceLoopback = !(options.allowNonLoopback ?? false);
  assertLoopbackHost(host, !enforceLoopback);
  const upstreamUrl = assertHttpUpstreamUrl(options.upstreamUrl);
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;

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
      const reqUrl = parseReqUrl(req.url, host, boundPort);
      if (reqUrl === null) {
        sendJson(res, 400, { error: 'Malformed request URL' });
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
        sendJson(res, 200, { ok: true, mode: 'record' });
        return;
      }

      const reqAbort = new AbortController();
      const onResClose = (): void => {
        if (!res.writableEnded) reqAbort.abort();
      };
      res.once('close', onResClose);

      try {
        const fetchSignal = AbortSignal.any([
          reqAbort.signal,
          AbortSignal.timeout(upstreamTimeoutMs),
        ]);

        if (req.method === 'DELETE' && reqUrl.pathname === '/mcp') {
          const deleteHeaders: Record<string, string> = {};
          for (const hdr of FORWARDED_AUTH_HEADERS) {
            const val = req.headers[hdr];
            if (typeof val === 'string') deleteHeaders[hdr] = val;
          }
          const upstreamDel = await fetch(upstreamUrl, {
            method: 'DELETE',
            headers: deleteHeaders,
            redirect: 'manual',
            signal: fetchSignal,
          });
          await upstreamDel.body?.cancel();
          const delResHeaders: Record<string, string> = { 'X-Content-Type-Options': 'nosniff' };
          const returnedSessionId = upstreamDel.headers.get('mcp-session-id');
          if (returnedSessionId !== null) delResHeaders['Mcp-Session-Id'] = returnedSessionId;
          res.writeHead(upstreamDel.status, delResHeaders);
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
        recorder.onClientMessage(validated.value);

        const forwardHeaders: Record<string, string> = {
          'Content-Type': req.headers['content-type'] ?? 'application/json',
          Accept: req.headers.accept ?? 'application/json, text/event-stream',
        };
        for (const hdr of FORWARDED_AUTH_HEADERS) {
          const val = req.headers[hdr];
          if (typeof val === 'string') forwardHeaders[hdr] = val;
        }

        const upstreamRes = await fetch(upstreamUrl, {
          method: 'POST',
          headers: forwardHeaders,
          body: rawBody,
          redirect: 'manual',
          signal: fetchSignal,
        });

        // Reject HTTP redirects from untrusted upstreams to prevent SSRF pivots (e.g. 169.254.169.254).
        if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
          await upstreamRes.body?.cancel();
          sendJson(res, 502, {
            error: `Upstream redirect (${upstreamRes.status}) blocked by SSRF policy`,
          });
          return;
        }

        const rawContentType = upstreamRes.headers.get('content-type');
        const safeContentType = sanitizeResponseContentType(rawContentType);
        const responseHeaders: Record<string, string> = {
          'Content-Type': safeContentType,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        };
        const upstreamSessionId = upstreamRes.headers.get('mcp-session-id');
        if (upstreamSessionId !== null) {
          responseHeaders['Mcp-Session-Id'] = upstreamSessionId;
        }

        // Incremental SSE pass-through streaming without buffering the whole response.
        if (safeContentType.includes('text/event-stream') && upstreamRes.body !== null) {
          res.writeHead(upstreamRes.status, responseHeaders);
          const reader = upstreamRes.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let sseCarry = '';
          let totalBytes = 0;

          const pumpSse = (): Promise<void> =>
            reader.read().then(({ done, value }) => {
              if (done) return;
              totalBytes += value.byteLength;
              if (totalBytes > MAX_HTTP_BODY_BYTES) {
                return reader.cancel().then(() => {
                  res.destroy();
                });
              }
              sseCarry += decoder.decode(value, { stream: true });
              let splitIdx = sseCarry.search(/\r?\n\r?\n/);
              while (splitIdx !== -1) {
                const block = sseCarry.slice(0, splitIdx);
                const sepLen = sseCarry.startsWith('\r\n\r\n', splitIdx) ? 4 : 2;
                sseCarry = sseCarry.slice(splitIdx + sepLen);
                processSseBlock(block, recorder);
                splitIdx = sseCarry.search(/\r?\n\r?\n/);
              }
              if (!res.writableEnded && !res.write(value)) {
                return waitForDrainOrClose(res).then(pumpSse);
              }
              return pumpSse();
            });

          try {
            await pumpSse();
            sseCarry += decoder.decode();
            if (sseCarry.trim().length > 0) {
              processSseBlock(sseCarry, recorder);
            }
          } finally {
            reader.releaseLock();
          }
          if (!res.destroyed) res.end();
          return;
        }

        const upstreamText = await readResponseTextLimited(upstreamRes);
        try {
          const parsed = parseJsonRpcMessage(JSON.parse(upstreamText));
          if (parsed.ok) recorder.onServerMessage(parsed.value);
        } catch {
          // Non-JSON upstream error responses are passed through transparently.
        }

        res.writeHead(upstreamRes.status, {
          ...responseHeaders,
          'Content-Length': String(Buffer.byteLength(upstreamText)),
        });
        res.end(upstreamText);
      } finally {
        res.removeListener('close', onResClose);
      }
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

  configureServerTimeouts(server);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      server.removeListener('error', reject);
      boundPort = (server.address() as AddressInfo).port;
      resolve();
    });
  });

  const urlHost = formatUrlHost(host);
  return {
    url: `http://${urlHost}:${boundPort}/mcp`,
    port: boundPort,
    close: async () => {
      server.closeIdleConnections();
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

export interface SnapshotHttpOptions {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly tapePath?: string;
  readonly secretKey: Uint8Array;
  readonly timeoutMs?: number;
  readonly redactionPolicy?: RedactionPolicy;
  readonly zeroTelemetry?: boolean;
  readonly crypto?: CryptoPrfPort;
  readonly clock?: ClockPort;
  readonly signal?: AbortSignal;
}

function parseSseJsonRpcResponse(sseBody: string, expectedId: number): JsonRpcMessage | null {
  let matched: JsonRpcMessage | null = null;
  let dataLines: string[] = [];

  const flushEvent = (): void => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (raw.length === 0 || raw === '[DONE]') return;
    try {
      const parsed: unknown = JSON.parse(raw);
      const checked = parseJsonRpcMessage(parsed);
      if (checked.ok && !('method' in checked.value) && 'id' in checked.value) {
        if (checked.value.id === expectedId) {
          matched = checked.value;
        }
      }
    } catch {
      // Ignore non-JSON SSE keepalives/comments.
    }
  };

  for (const line of sseBody.split(/\r?\n/)) {
    if (line.length === 0) {
      flushEvent();
      if (matched !== null) return matched;
      continue;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  flushEvent();
  return matched;
}

/**
 * Snapshots a remote or local Streamable HTTP MCP endpoint at any pathname,
 * supporting both JSON and SSE responses, custom auth headers, and `Mcp-Session-Id` propagation.
 */
export async function snapshotHttpServer(options: SnapshotHttpOptions): Promise<McpTapeV1> {
  const endpointUrl = assertHttpUpstreamUrl(options.url);
  const crypto = options.crypto ?? new NodeCryptoPrf();
  const clock = options.clock ?? new SystemClock();
  const store = new AtomicTapeStore();
  const recorder = new TapeRecorderSession({ transport: 'streamable-http', clock });
  const timeoutMs = options.timeoutMs ?? 15_000;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal =
    options.signal !== undefined ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  let sessionId: string | null = null;
  let nextId = 1;

  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    if (options.headers !== undefined) {
      for (const [key, value] of Object.entries(options.headers)) {
        headers[key] = value;
      }
    }
    if (sessionId !== null) {
      headers['mcp-session-id'] = sessionId;
    }
    return headers;
  };

  const postMessage = async (
    msg: JsonRpcMessage,
    expectResponseId?: number,
  ): Promise<JsonRpcMessage | null> => {
    const res = await fetch(endpointUrl, {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify(msg),
      redirect: 'error',
      signal: combinedSignal,
    });
    const nextSessionId = res.headers.get('mcp-session-id');
    if (nextSessionId !== null && nextSessionId.length > 0) {
      sessionId = nextSessionId;
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const snippet = errBody.trim().slice(0, 300);
      throw new Error(
        `HTTP snapshot request to ${endpointUrl.toString()} failed with status ${res.status}${snippet.length > 0 ? `: ${snippet}` : ''}`,
      );
    }
    if (expectResponseId === undefined || res.status === 202 || res.status === 204) {
      return null;
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    const text = await res.text();
    if (contentType.includes('text/event-stream')) {
      const parsed = parseSseJsonRpcResponse(text, expectResponseId);
      if (parsed === null) {
        throw new Error(
          `SSE snapshot response from ${endpointUrl.toString()} did not contain JSON-RPC id ${expectResponseId}`,
        );
      }
      return parsed;
    }
    const jsonVal: unknown = JSON.parse(text);
    const checked = parseJsonRpcMessage(jsonVal);
    if (!checked.ok) {
      throw new Error(
        `Invalid JSON-RPC response from ${endpointUrl.toString()}: ${checked.error.message}`,
      );
    }
    return checked.value;
  };

  const sendRequest = async (method: string, params?: unknown): Promise<JsonRpcMessage> => {
    const id = nextId;
    nextId += 1;
    const msg: JsonRpcMessage =
      params !== undefined
        ? { jsonrpc: '2.0', id, method, params }
        : { jsonrpc: '2.0', id, method };
    recorder.onClientMessage(msg);
    const response = await postMessage(msg, id);
    if (response === null) {
      throw new Error(`Empty response for HTTP snapshot request "${method}"`);
    }
    recorder.onServerMessage(response);
    return response;
  };

  await sendRequest('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'reelmcp-snapshot', version: '0.2.0' },
  });

  const initializedNotif: JsonRpcMessage = {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  };
  recorder.onClientMessage(initializedNotif);
  await postMessage(initializedNotif).catch(() => {
    // Some HTTP MCP servers do not implement notification acknowledgment cleanly.
  });

  const fetchPaginated = async (method: string, cursor?: string, page = 0): Promise<void> => {
    if (page >= 50) return;
    const res = await sendRequest(method, cursor !== undefined ? { cursor } : {});
    if ('error' in res || !('result' in res)) return;
    const resultObj = res.result;
    if (typeof resultObj !== 'object' || resultObj === null || Array.isArray(resultObj)) return;
    const nextCursor = (resultObj as Record<string, unknown>)['nextCursor'];
    if (typeof nextCursor !== 'string' || nextCursor.length === 0) return;
    await fetchPaginated(method, nextCursor, page + 1);
  };

  await fetchPaginated('tools/list');
  await fetchPaginated('resources/list');
  await fetchPaginated('prompts/list');

  const tape = recorder.finalize(crypto, options.secretKey, options.redactionPolicy, {
    zeroTelemetry: options.zeroTelemetry ?? true,
  });
  if (options.tapePath !== undefined) {
    await store.writeTapeAtomic(options.tapePath, tape, new AbortController().signal);
  }
  return tape;
}
