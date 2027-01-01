import { randomBytes, timingSafeEqual } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseChaosConfig,
  type McpTapeV1,
  type SchemaDiffReport,
  type VerifyReport,
} from '@ghost-alpha/reelmcp-contracts';
import { ChaosEngine, diffTapes, verifyTape } from '@ghost-alpha/reelmcp-core';
import { NodeCryptoPrf } from '@ghost-alpha/reelmcp-transports';

const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 1 * 1024 * 1024;
const STUDIO_UI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../studio-ui');

const MIME_TYPES = new Map<string, string>([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
]);

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds ${MAX_BODY_BYTES} bytes`);
    this.name = 'PayloadTooLargeError';
  }
}

export interface StudioServerOptions {
  readonly tape: McpTapeV1;
  readonly baseTape?: McpTapeV1;
  readonly port?: number;
  readonly staticDir?: string;
}

export interface StudioServerHandle {
  readonly url: string;
  readonly baseUrl: string;
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  closeConnection = false,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    ...(closeConnection ? { Connection: 'close' } : {}),
  });
  if (closeConnection) {
    res.once('finish', () => {
      res.socket?.destroy();
    });
  }
  res.end(payload);
}

function constantTimeEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (hostHeader === undefined) return false;
  const lower = hostHeader.trim().toLowerCase();
  return lower === `127.0.0.1:${port}` || lower === `localhost:${port}`;
}

function isAllowedOrigin(originHeader: string | undefined, port: number): boolean {
  if (originHeader === undefined) return true;
  const lower = originHeader.trim().toLowerCase();
  return lower === `http://127.0.0.1:${port}` || lower === `http://localhost:${port}`;
}

function isAllowedFetchSite(header: string | string[] | undefined): boolean {
  if (header === undefined) return true;
  const value = (Array.isArray(header) ? header[0] : header)?.trim().toLowerCase();
  return value === 'same-origin' || value === 'none';
}

function hasUnsafeRawPath(rawUrl: string): boolean {
  const pathOnly = rawUrl.split('?')[0] ?? '/';
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return true;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return true;
  return decoded.split('/').some((segment) => segment === '..');
}

function resolveContainedExistingFile(staticRootReal: string, relPath: string): string | null {
  const prefix = staticRootReal.endsWith(sep) ? staticRootReal : `${staticRootReal}${sep}`;
  const candidate = resolve(staticRootReal, relPath);
  if (candidate !== staticRootReal && !candidate.startsWith(prefix)) return null;
  try {
    const candidateReal = realpathSync(candidate);
    if (candidateReal !== staticRootReal && !candidateReal.startsWith(prefix)) {
      return null;
    }
    if (!statSync(candidateReal).isFile()) {
      return null;
    }
    return candidateReal;
  } catch {
    return null;
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.pause();
      throw new PayloadTooLargeError();
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let exceeded = false;
  await new Promise<void>((resolvePromise, reject) => {
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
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
      if (!exceeded) resolvePromise();
    });
    req.on('error', (err) => {
      if (!exceeded) reject(err);
    });
  });
  return Buffer.concat(chunks).toString('utf8');
}

function parseJsonBody(
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch (err) {
    if (err instanceof SyntaxError) return { ok: false };
    throw err;
  }
}

export async function startStudioServer(options: StudioServerOptions): Promise<StudioServerHandle> {
  const crypto = new NodeCryptoPrf();
  const token = randomBytes(32).toString('hex');
  const staticDir = resolve(options.staticDir ?? STUDIO_UI_DIR);
  let staticRootReal = staticDir;
  try {
    staticRootReal = realpathSync(staticDir);
  } catch {
    staticRootReal = staticDir;
  }

  let boundPort = 0;

  const initialVerify: VerifyReport = verifyTape(options.tape, crypto);
  const initialDiff: SchemaDiffReport | null =
    options.baseTape !== undefined ? diffTapes(options.baseTape, options.tape) : null;
  const sessionPayloadBuffer = Buffer.from(
    JSON.stringify({
      tape: options.tape,
      baseTape: options.baseTape ?? null,
      verifyReport: initialVerify,
      diffReport: initialDiff,
    }),
    'utf8',
  );
  const exchangeEntries = options.tape.session.entries.filter((e) => e.kind === 'exchange');

  const server = createServer((req, res) => {
    void (async () => {
      if (!isAllowedHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { error: 'Forbidden Host header' });
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, boundPort)) {
        sendJson(res, 403, { error: 'Forbidden Origin header' });
        return;
      }

      const rawUrl = req.url ?? '/';
      if (hasUnsafeRawPath(rawUrl)) {
        sendJson(res, 403, { error: 'Forbidden request path' });
        return;
      }

      let reqUrl: URL;
      try {
        reqUrl = new URL(rawUrl, `http://${DEFAULT_HOST}:${boundPort}`);
      } catch {
        sendJson(res, 400, { error: 'Malformed request URL' });
        return;
      }

      if (reqUrl.pathname.startsWith('/api/')) {
        if (
          (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') &&
          !isAllowedFetchSite(req.headers['sec-fetch-site'])
        ) {
          sendJson(res, 403, { error: 'Cross-site API requests are forbidden' });
          return;
        }

        const providedHeader = req.headers['x-reelmcp-token'];
        const providedToken = typeof providedHeader === 'string' ? providedHeader : '';
        if (!constantTimeEquals(token, providedToken)) {
          sendJson(res, 401, { error: 'Invalid or missing session token' });
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/session') {
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': String(sessionPayloadBuffer.byteLength),
          });
          res.end(sessionPayloadBuffer);
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/verify') {
          const raw = await readBody(req);
          const parsedBody = parseJsonBody(raw);
          if (!parsedBody.ok) {
            sendJson(res, 400, { error: 'Malformed JSON body' });
            return;
          }
          const parsed = parsedBody.value;
          const canaries =
            typeof parsed === 'object' &&
            parsed !== null &&
            Array.isArray((parsed as Record<string, unknown>)['canaries'])
              ? ((parsed as Record<string, unknown>)['canaries'] as unknown[]).filter(
                  (c): c is string => typeof c === 'string',
                )
              : [];
          const report = verifyTape(options.tape, crypto, { canaries });
          sendJson(res, 200, report);
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/chaos-simulate') {
          const raw = await readBody(req);
          const parsedBody = parseJsonBody(raw);
          if (!parsedBody.ok) {
            sendJson(res, 400, { error: 'Malformed JSON body' });
            return;
          }
          const parsedChaos = parseChaosConfig(parsedBody.value);
          if (!parsedChaos.ok) {
            sendJson(res, 400, { error: parsedChaos.error.message });
            return;
          }
          const engine = new ChaosEngine(parsedChaos.value, crypto);
          const callCounts = new Map<string, number>();
          const outcomes = exchangeEntries.map((entry) => {
            const key =
              entry.toolName !== undefined ? `${entry.method}:${entry.toolName}` : entry.method;
            const callIndex = callCounts.get(key) ?? 0;
            callCounts.set(key, callIndex + 1);
            const decision = engine.evaluate(entry.method, entry.toolName, callIndex);
            if (decision.kind === 'inject') {
              return {
                seq: entry.seq,
                method: entry.method,
                toolName: entry.toolName ?? null,
                callIndex,
                injected: true,
                ruleId: decision.ruleId,
                fault: decision.fault,
                resolvedLatencyMs: decision.resolvedLatencyMs ?? null,
              };
            }
            return {
              seq: entry.seq,
              method: entry.method,
              toolName: entry.toolName ?? null,
              callIndex,
              injected: false,
              ruleId: null,
              fault: null,
              resolvedLatencyMs: null,
            };
          });
          sendJson(res, 200, { seed: parsedChaos.value.seed, outcomes });
          return;
        }

        sendJson(res, 404, { error: 'API endpoint not found' });
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }

      const relPath = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
      const contained = resolveContainedExistingFile(staticRootReal, relPath);
      if (contained !== null) {
        const content = await readFile(contained);
        const mime = MIME_TYPES.get(extname(contained)) ?? 'application/octet-stream';
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': mime });
        res.end(req.method === 'HEAD' ? undefined : content);
        return;
      }

      if (extname(relPath) !== '') {
        sendJson(res, 404, { error: 'Asset not found' });
        return;
      }

      const fallback = resolveContainedExistingFile(staticRootReal, 'index.html');
      if (fallback === null) {
        sendJson(res, 404, { error: 'Studio UI bundle not found. Run pnpm run build first.' });
        return;
      }
      const html = await readFile(fallback);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
      });
      res.end(req.method === 'HEAD' ? undefined : html);
    })().catch((err: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: err.message }, true);
        return;
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 4343, DEFAULT_HOST, () => {
      server.removeListener('error', reject);
      boundPort = (server.address() as AddressInfo).port;
      resolvePromise();
    });
  });

  const baseUrl = `http://${DEFAULT_HOST}:${boundPort}`;

  return {
    url: `${baseUrl}/#token=${token}`,
    baseUrl,
    port: boundPort,
    token,
    close: () => {
      server.closeIdleConnections();
      return new Promise<void>((resolvePromise, reject) => {
        server.close((err) => (err ? reject(err) : resolvePromise()));
      });
    },
  };
}
