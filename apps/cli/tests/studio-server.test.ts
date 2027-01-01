import { request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { McpTapeV1 } from '@ghost-alpha/reelmcp-contracts';
import { computeMatchKey, computeTapeDigest } from '@ghost-alpha/reelmcp-core';
import { NodeCryptoPrf } from '@ghost-alpha/reelmcp-transports';
import { startStudioServer } from '../src/studio/server.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function makeSampleTape(secretLeak: string): McpTapeV1 {
  const crypto = new NodeCryptoPrf();
  const params = { name: 'charge', arguments: { amount: 500 } };
  const session: McpTapeV1['session'] = {
    protocolVersion: '2025-11-25',
    transport: 'stdio',
    serverInfo: { name: 'billing-mcp', version: '1.0.0' },
    capabilitiesSnapshot: {
      tools: [
        {
          name: 'charge',
          inputSchema: {
            type: 'object',
            required: ['amount'],
            properties: { amount: { type: 'integer' } },
          },
        },
      ],
      resources: [],
      prompts: [],
    },
    redaction: { enabled: true, policyVersion: '1', mode: 'hmac-sha256', redactedCount: 0 },
    entries: [
      {
        kind: 'exchange',
        seq: 0,
        direction: 'client->server',
        method: 'tools/call',
        toolName: 'charge',
        matchKey: computeMatchKey('tools/call', params),
        request: { params },
        response: { status: 'result', result: { status: 'ok', note: secretLeak } },
        emittedNotifications: [],
      },
    ],
  };
  return {
    schemaVersion: '1.0',
    digest: computeTapeDigest(session, crypto),
    session,
    telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 12, entryTimings: {} },
  };
}

function rawGet(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('hardened loopback Studio server', () => {
  it('enforces token auth, loopback Host/Origin checks, CSP headers, and live verify/chaos APIs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reelmcp-studio-srv-'));
    tempDirs.push(dir);
    await writeFile(join(dir, 'index.html'), '<!doctype html><title>Studio</title>', 'utf8');

    const canary = 'live-canary-9988';
    const handle = await startStudioServer({
      tape: makeSampleTape(canary),
      port: 0,
      staticDir: dir,
    });

    try {
      // Missing token -> 401
      const noToken = await fetch(`${handle.baseUrl}/api/session`);
      expect(noToken.status).toBe(401);

      // Invalid Host -> 403
      const badHost = await rawGet(handle.port, '/api/session', {
        Host: 'evil.example:9999',
        'X-ReelMcp-Token': handle.token,
      });
      expect(badHost).toBe(403);

      // Invalid Origin -> 403
      const badOrigin = await rawGet(handle.port, '/api/session', {
        Host: `127.0.0.1:${handle.port}`,
        Origin: 'https://evil.example',
        'X-ReelMcp-Token': handle.token,
      });
      expect(badOrigin).toBe(403);

      // Valid session request -> 200 + strict CSP header
      const okSession = await fetch(`${handle.baseUrl}/api/session`, {
        headers: { 'X-ReelMcp-Token': handle.token },
      });
      expect(okSession.status).toBe(200);
      expect(okSession.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(okSession.headers.get('x-frame-options')).toBe('DENY');

      // Cross-site Sec-Fetch-Site on POST -> 403
      const crossSite = await fetch(`${handle.baseUrl}/api/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'cross-site',
          'X-ReelMcp-Token': handle.token,
        },
        body: JSON.stringify({ canaries: [] }),
      });
      expect(crossSite.status).toBe(403);

      // Malformed JSON -> 400 (not 500)
      const badJson = await fetch(`${handle.baseUrl}/api/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ReelMcp-Token': handle.token,
        },
        body: '{not-valid-json',
      });
      expect(badJson.status).toBe(400);

      // Encoded traversal path -> 403
      const traversal = await rawGet(handle.port, '/%2e%2e/etc/passwd', {
        Host: `127.0.0.1:${handle.port}`,
      });
      expect(traversal).toBe(403);

      // Live canary verify endpoint detects leak
      const verifyRes = await fetch(`${handle.baseUrl}/api/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ReelMcp-Token': handle.token,
        },
        body: JSON.stringify({ canaries: [canary] }),
      });
      expect(verifyRes.status).toBe(200);
      const report = (await verifyRes.json()) as { canaryLeakCount: number; passed: boolean };
      expect(report.passed).toBe(false);
      expect(report.canaryLeakCount).toBe(1);

      // Live chaos simulation injects deterministic fault
      const chaosRes = await fetch(`${handle.baseUrl}/api/chaos-simulate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ReelMcp-Token': handle.token,
        },
        body: JSON.stringify({
          seed: '42',
          rules: [
            {
              id: 'rate-limit',
              method: 'tools/call',
              callIndices: [0],
              fault: { kind: 'http_status', status: 429, retryAfterSec: 2 },
            },
          ],
        }),
      });
      expect(chaosRes.status).toBe(200);
      const sim = (await chaosRes.json()) as { outcomes: { injected: boolean }[] };
      expect(sim.outcomes[0]?.injected).toBe(true);

      // Directory request -> SPA fallback 200 text/html (never 500 EISDIR)
      await mkdir(join(dir, 'assets'));
      const dirRes = await fetch(`${handle.baseUrl}/assets`);
      expect(dirRes.status).toBe(200);
      expect(dirRes.headers.get('content-type')).toContain('text/html');

      // Symlink escape inside staticDir -> 404
      const outside = await mkdtemp(join(tmpdir(), 'reelmcp-studio-outside-'));
      tempDirs.push(outside);
      const outsideFile = join(outside, 'secret.txt');
      await writeFile(outsideFile, 'TOP_SECRET', 'utf8');
      await symlink(outsideFile, join(dir, 'leak.txt'));
      expect(await fetch(`${handle.baseUrl}/leak.txt`).then((r) => r.status)).toBe(404);

      // Equal-length wrong token -> 401
      const wrongToken = handle.token.endsWith('0')
        ? `${handle.token.slice(0, -1)}1`
        : `${handle.token.slice(0, -1)}0`;
      expect(
        await fetch(`${handle.baseUrl}/api/session`, {
          headers: { 'X-ReelMcp-Token': wrongToken },
        }).then((r) => r.status),
      ).toBe(401);

      // Sec-Fetch-Site: same-site -> 403
      expect(
        await fetch(`${handle.baseUrl}/api/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Sec-Fetch-Site': 'same-site',
            'X-ReelMcp-Token': handle.token,
          },
          body: JSON.stringify({ canaries: [] }),
        }).then((r) => r.status),
      ).toBe(403);

      // Oversized body > 1 MiB -> 413 (via declared Content-Length to avoid undici EPIPE race)
      const status413 = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: handle.port,
            path: '/api/verify',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': String(1024 * 1024 + 64),
              'X-ReelMcp-Token': handle.token,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.flushHeaders();
      });
      expect(status413).toBe(413);
    } finally {
      await handle.close();
    }
  });
});
