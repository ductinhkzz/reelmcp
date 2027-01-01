import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyTape } from '@ghost-alpha/mcp-replay-core';
import {
  NodeCryptoPrf,
  createReplayHarness,
  recordStdioSession,
  serveStdioReplay,
  startHttpRecordProxy,
  startHttpReplayServer,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-replay-transport-'));
  tempDirs.push(dir);
  return dir;
}

describe('stdio, Streamable HTTP & harness', () => {
  it('records a real stdio child process, redacts secrets, verifies 0 leaks, and replays offline', async () => {
    const dir = await makeTempDir();
    const tapePath = join(dir, 'stdio.mcp-tape.json');
    const dummySecret = ['sk', 'proj', 'StdioDummyKey0123456789abcdefgh'].join('-');

    // Tiny inline mock MCP server executed directly with process.execPath (shell: false).
    const mockServerCode = `
      process.stdin.setEncoding('utf8');
      let buf = '';
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split('\\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', serverInfo: { name: 'mock-stdio', version: '1.0.0' } } }) + '\\n');
          } else if (msg.method === 'tools/list') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_secret', inputSchema: { type: 'object' } }] } }) + '\\n');
          } else if (msg.method === 'tools/call') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } }) + '\\n');
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'token=' + ${JSON.stringify(dummySecret)} }] } }) + '\\n');
          }
        }
      });
    `;

    const clientInput = new PassThrough();
    const clientOutput = new PassThrough();
    const ac = new AbortController();

    const recordPromise = recordStdioSession({
      command: process.execPath,
      args: ['-e', mockServerCode],
      tapePath,
      secretKey: new TextEncoder().encode('stdio-test-key'),
      clientInput,
      clientOutput,
      signal: ac.signal,
    });

    clientInput.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`,
    );
    clientInput.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
    );
    clientInput.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo_secret', arguments: { q: 'hi' } } })}\n`,
    );

    const clientLines: string[] = [];
    await new Promise<void>((resolve) => {
      let buf = '';
      clientOutput.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim().length > 0) clientLines.push(line);
        }
        if (clientLines.length >= 4) {
          resolve();
        }
      });
    });

    clientInput.end();
    const tape = await recordPromise;

    const verifyReport = verifyTape(tape, new NodeCryptoPrf(), { canaries: [dummySecret] });
    expect(verifyReport.passed).toBe(true);
    expect(verifyReport.canaryLeakCount).toBe(0);

    // Replay the redacted tape completely offline over stdio.
    const replayIn = new PassThrough();
    const replayOut = new PassThrough();
    const replayPromise = serveStdioReplay({
      tape,
      input: replayIn,
      output: replayOut,
      signal: new AbortController().signal,
    });

    replayIn.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'echo_secret', arguments: { q: 'hi' } } })}\n`,
    );
    replayIn.end();

    const replayedChunks: Buffer[] = [];
    replayOut.on('data', (chunk: Buffer) => replayedChunks.push(chunk));
    const stats = await replayPromise;

    expect(stats.matchedCount).toBe(1);
    const replayText = Buffer.concat(replayedChunks).toString('utf8');
    expect(replayText).toContain('notifications/progress');
    expect(replayText).toContain('"id":99');
    expect(replayText).not.toContain(dummySecret);
  });

  it('proxies Streamable HTTP MCP traffic, injects 429 Retry-After chaos, and supports harness retries', async () => {
    const dir = await makeTempDir();
    const tapePath = join(dir, 'http.mcp-tape.json');

    const upstream = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => {
        body += c.toString('utf8');
      });
      req.on('end', () => {
        const msg = JSON.parse(body) as { id: number; method: string };
        if (msg.method === 'tools/call') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`,
          );
          res.write(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, value: 42 } })}\n\n`,
          );
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-11-25',
              serverInfo: { name: 'http-mock', version: '1.0.0' },
            },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const upstreamAddr = upstream.address() as AddressInfo;

    const proxy = await startHttpRecordProxy({
      upstreamUrl: `http://127.0.0.1:${upstreamAddr.port}/mcp`,
      tapePath,
      secretKey: new TextEncoder().encode('http-test-key'),
    });

    try {
      const r1 = await fetch(proxy.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      expect(r1.status).toBe(200);

      const r2 = await fetch(proxy.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'compute', arguments: { x: 21 } },
        }),
      });
      expect(r2.status).toBe(200);
      await r2.text();
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }

    const tape = await proxy.close();
    expect(tape.session.entries).toHaveLength(2);

    // Replay HTTP server with chaos: call #0 returns 429 + Retry-After, retry #1 succeeds via SSE!
    const replay = await startHttpReplayServer({
      tape,
      replayOptions: {
        exhaustionPolicy: 'repeat-last',
        chaos: {
          seed: '42',
          rules: [
            {
              id: 'rate-limit-once',
              method: 'tools/call',
              toolPattern: 'compute',
              callIndices: [0],
              fault: { kind: 'http_status', status: 429, retryAfterSec: 1 },
            },
          ],
        },
      },
    });

    try {
      const attempt1 = await fetch(replay.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'compute', arguments: { x: 21 } },
        }),
      });
      expect(attempt1.status).toBe(429);
      expect(attempt1.headers.get('retry-after')).toBe('1');

      const attempt2 = await fetch(replay.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'compute', arguments: { x: 21 } },
        }),
      });
      expect(attempt2.status).toBe(200);
      const sseText = await attempt2.text();
      expect(sseText).toContain('notifications/progress');
      expect(sseText).toContain('"value":42');
      expect(replay.getStats().chaosInjectedCount).toBe(1);
    } finally {
      await replay.close();
    }

    // Programmatic harness demo
    const harness = await createReplayHarness(tapePath, {
      exhaustionPolicy: 'repeat-last',
      chaos: {
        seed: '99',
        rules: [
          {
            method: 'tools/call',
            callIndices: [0],
            fault: { kind: 'tool_error', message: 'Transient upstream error' },
          },
        ],
      },
    });
    const first = harness.callTool('compute', { x: 21 });
    expect(first.matched).toBe(true);
    if (first.matched && first.response.status === 'result') {
      expect((first.response.result as { isError?: boolean }).isError).toBe(true);
    }
    const retry = harness.callTool('compute', { x: 21 });
    expect(retry.matched).toBe(true);
    if (retry.matched && retry.response.status === 'result') {
      expect((retry.response.result as { value?: number }).value).toBe(42);
    }
    expect(harness.verify().passed).toBe(true);
  });
});
