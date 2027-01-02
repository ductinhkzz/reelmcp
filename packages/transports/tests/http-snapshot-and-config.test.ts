import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverMcpServers, snapshotHttpServer, snapshotStdioServer } from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'reelmcp-http-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('snapshotHttpServer, stdio stderr, and MCP config discovery', () => {
  it('snapshots a custom-path Streamable HTTP endpoint over SSE with auth and Mcp-Session-Id', async () => {
    const seenAuth: (string | undefined)[] = [];
    const seenSessions: (string | undefined)[] = [];

    const server = createServer((req, res) => {
      if (req.url !== '/custom/mcp-endpoint' || req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      seenAuth.push(req.headers.authorization);
      seenSessions.push(
        typeof req.headers['mcp-session-id'] === 'string'
          ? req.headers['mcp-session-id']
          : undefined,
      );
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number;
          method: string;
        };
        res.setHeader('mcp-session-id', 'sess-xyz');
        if (msg.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        let result: unknown = {};
        if (msg.method === 'initialize') {
          result = {
            protocolVersion: '2025-11-25',
            capabilities: {},
            serverInfo: { name: 'custom-http-mcp', version: '1.0.0' },
          };
        } else if (msg.method === 'tools/list') {
          result = {
            tools: [
              {
                name: 'ping_remote',
                description: 'Pings remote service',
                inputSchema: { type: 'object' },
              },
            ],
          };
        } else if (msg.method === 'resources/list') {
          result = { resources: [] };
        } else if (msg.method === 'prompts/list') {
          result = { prompts: [] };
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const tape = await snapshotHttpServer({
        url: `http://127.0.0.1:${port}/custom/mcp-endpoint`,
        headers: { authorization: 'Bearer tok_test_123' },
        secretKey: new Uint8Array(32),
      });
      expect(tape.session.capabilitiesSnapshot.tools.map((t) => t.name)).toEqual(['ping_remote']);
      expect(seenAuth.every((a) => a === 'Bearer tok_test_123')).toBe(true);
      expect(seenSessions.slice(1).every((s) => s === 'sess-xyz')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('surfaces child stderr when a stdio MCP server crashes before handshake', async () => {
    await expect(
      snapshotStdioServer({
        command: process.execPath,
        args: ['-e', 'console.error("missing API_KEY"); process.exit(1);'],
        secretKey: new Uint8Array(32),
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/missing API_KEY/);
  });

  it('discovers project-local .mcp.json and .vscode/mcp.json with env expansion', () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, '.vscode'), { recursive: true });
    writeFileSync(
      join(dir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          alpha: { command: 'node', args: ['./a.js'], env: { TOKEN: '${env:MY_TOK}' } },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(dir, '.vscode', 'mcp.json'),
      JSON.stringify({
        servers: {
          alpha: { command: 'should-be-shadowed' },
          beta: {
            url: 'https://mcp.example.test/api',
            headers: { Authorization: 'Bearer ${MY_TOK}' },
          },
        },
      }),
      'utf8',
    );

    const servers = discoverMcpServers({ cwd: dir, env: { MY_TOK: 'secret-val' } });
    expect(servers).toHaveLength(2);
    const alpha = servers.find((s) => s.name === 'alpha');
    const beta = servers.find((s) => s.name === 'beta');
    expect(alpha?.transport).toBe('stdio');
    if (alpha?.transport === 'stdio') {
      expect(alpha.env?.['TOKEN']).toBe('secret-val');
    }
    expect(beta?.transport).toBe('streamable-http');
    if (beta?.transport === 'streamable-http') {
      expect(beta.headers?.['Authorization']).toBe('Bearer secret-val');
    }
  });
});
