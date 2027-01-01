import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { McpTapeV1 } from '@ghost-alpha/reelmcp-contracts';
import { computeTapeDigest } from '@ghost-alpha/reelmcp-core';
import {
  NodeCryptoPrf,
  recordStdioSession,
  startHttpRecordProxy,
  startHttpReplayServer,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function emptyTape(): McpTapeV1 {
  const crypto = new NodeCryptoPrf();
  const session = {
    protocolVersion: '2025-11-25',
    transport: 'streamable-http' as const,
    serverInfo: { name: 'sec', version: '1.0.0' },
    capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
    redaction: {
      enabled: false,
      policyVersion: '1' as const,
      mode: 'hmac-sha256' as const,
      redactedCount: 0,
    },
    entries: [],
  };
  return {
    schemaVersion: '1.0',
    digest: computeTapeDigest(session, crypto),
    session,
    telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 0, entryTimings: {} },
  };
}

describe('Tier 3 transport security regressions', () => {
  it('blocks non-loopback bind, SSRF redirects, non-HTTP schemes, and returns 413 on oversized bodies', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reelmcp-sec-'));
    tempDirs.push(dir);
    const tapePath = join(dir, 'sec.mcp-tape.json');

    await expect(startHttpReplayServer({ tape: emptyTape(), host: '0.0.0.0' })).rejects.toThrow(
      /non-loopback/i,
    );

    await expect(
      startHttpRecordProxy({
        upstreamUrl: 'file:///etc/passwd',
        tapePath,
        secretKey: new TextEncoder().encode('k'),
      }),
    ).rejects.toThrow(/scheme/i);

    // Mock upstream returning 302 redirect to metadata IP + verify proxy blocks it.
    const redirectServer = createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    await new Promise<void>((r) => redirectServer.listen(0, '127.0.0.1', r));
    const redirectPort = (redirectServer.address() as AddressInfo).port;

    const proxy = await startHttpRecordProxy({
      upstreamUrl: `http://127.0.0.1:${redirectPort}/mcp`,
      tapePath,
      secretKey: new TextEncoder().encode('k'),
    });
    try {
      const redirRes = await fetch(proxy.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(redirRes.status).toBe(502);
      expect(await redirRes.text()).toContain('SSRF');

      // 413 Payload Too Large (> 16 MiB declared Content-Length fast-reject)
      const status413 = await new Promise<number>((resolve, reject) => {
        const u = new URL(proxy.url);
        const req = httpRequest(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': String(16 * 1024 * 1024 + 16),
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
      await proxy.close();
      await new Promise<void>((r) => redirectServer.close(() => r()));
    }
  });

  it('strips REELMCP_SECRET from child env and passes shell metacharacters literally (shell: false)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reelmcp-child-'));
    tempDirs.push(dir);
    const tapePath = join(dir, 'child.mcp-tape.json');

    const prevSecret = process.env['REELMCP_SECRET'];
    process.env['REELMCP_SECRET'] = 'SUPER_HOST_KEY_DO_NOT_LEAK';
    const childCode = `
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => {
        for (const line of d.split('\\n').filter(Boolean)) {
          const msg = JSON.parse(line);
          if (msg.id) {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                secretSeen: process.env.REELMCP_SECRET ?? null,
                argEcho: process.argv.slice(1)
              }
            }) + '\\n');
          }
        }
      });
    `;

    const clientInput = new PassThrough();
    const clientOutput = new PassThrough();
    let captured = '';
    clientOutput.on('data', (c: Buffer) => {
      captured += c.toString('utf8');
    });

    try {
      const recordPromise = recordStdioSession({
        command: process.execPath,
        args: ['-e', childCode, '; touch /tmp/should-not-run', '$(whoami)'],
        tapePath,
        secretKey: new TextEncoder().encode('SUPER_HOST_KEY_DO_NOT_LEAK'),
        clientInput,
        clientOutput,
        signal: new AbortController().signal,
      });

      clientInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
      clientInput.end();
      await recordPromise;

      const parsed = JSON.parse(captured.trim()) as {
        result: { secretSeen: string | null; argEcho: string[] };
      };
      expect(parsed.result.secretSeen).toBeNull();
      expect(parsed.result.argEcho).toEqual(['; touch /tmp/should-not-run', '$(whoami)']);
    } finally {
      if (prevSecret === undefined) delete process.env['REELMCP_SECRET'];
      else process.env['REELMCP_SECRET'] = prevSecret;
    }
  });

  it('supports IPv6 [::1] loopback HTTP replay server cleanly', async () => {
    try {
      const server = await startHttpReplayServer({ tape: emptyTape(), host: '::1' });
      try {
        expect(server.url).toContain('http://[::1]:');
        const res = await fetch(server.url.replace('/mcp', '/healthz'));
        expect(res.status).toBe(200);
      } finally {
        await server.close();
      }
    } catch (err) {
      // Some minimal IPv4-only CI containers disable ::1 loopback.
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('EADDRNOTAVAIL') && !msg.includes('EAFNOSUPPORT')) {
        throw err;
      }
    }
  });
});
