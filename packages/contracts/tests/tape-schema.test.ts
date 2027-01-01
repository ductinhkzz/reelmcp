import { describe, expect, it } from 'vitest';
import {
  asMatchKey,
  asSha256Hex,
  parseJsonRpcMessage,
  parseMcpTapeV1,
  type McpTapeV1,
} from '../src/index.js';

const VALID_DIGEST = 'a'.repeat(64);

function buildValidTape(): McpTapeV1 {
  return {
    schemaVersion: '1.0',
    digest: asSha256Hex(VALID_DIGEST),
    session: {
      protocolVersion: '2025-11-25',
      transport: 'stdio',
      serverInfo: { name: 'demo-mcp', version: '1.0.0' },
      capabilitiesSnapshot: {
        tools: [
          {
            name: 'get_weather',
            description: 'Fetch weather by city',
            inputSchema: {
              type: 'object',
              required: ['city'],
              properties: { city: { type: 'string' } },
            },
            annotations: { readOnlyHint: true, destructiveHint: false },
          },
        ],
        resources: [{ uri: 'file:///notes.md', name: 'notes', mimeType: 'text/markdown' }],
        prompts: [{ name: 'summarize', arguments: [{ name: 'text', required: true }] }],
      },
      redaction: {
        enabled: true,
        policyVersion: '1',
        mode: 'hmac-sha256',
        redactedCount: 0,
      },
      entries: [
        {
          kind: 'exchange',
          seq: 0,
          direction: 'client->server',
          method: 'tools/call',
          toolName: 'get_weather',
          matchKey: asMatchKey('{"method":"tools/call","params":{"name":"get_weather"}}'),
          request: { params: { name: 'get_weather', arguments: { city: 'Austin' } } },
          response: {
            status: 'result',
            result: { content: [{ type: 'text', text: '72F sunny' }] },
          },
          emittedNotifications: [
            {
              method: 'notifications/progress',
              direction: 'server->client',
              params: { progress: 1, total: 1 },
            },
          ],
        },
        {
          kind: 'exchange',
          seq: 1,
          direction: 'client->server',
          method: 'tools/call',
          toolName: 'get_weather',
          matchKey: asMatchKey('{"method":"tools/call","params":{"name":"bad"}}'),
          request: { params: { name: 'get_weather', arguments: { city: '' } } },
          response: {
            status: 'error',
            error: { code: -32602, message: 'Invalid city' },
          },
          emittedNotifications: [],
        },
        {
          kind: 'exchange',
          seq: 2,
          direction: 'client->server',
          method: 'tools/call',
          toolName: 'get_weather',
          matchKey: asMatchKey('{"method":"tools/call","params":{"name":"abort"}}'),
          request: { params: { name: 'get_weather', arguments: { city: 'Timeout' } } },
          response: {
            status: 'stream-abort',
            reason: 'Client cancelled stream',
          },
          emittedNotifications: [],
        },
        {
          kind: 'notification',
          seq: 3,
          direction: 'client->server',
          method: 'notifications/initialized',
        },
      ],
    },
    telemetry: {
      recordedAt: '2027-01-01T00:00:00.000Z',
      totalDurationMs: 42,
      entryTimings: {
        '0': { startOffsetMs: 0, durationMs: 18 },
      },
    },
  };
}

describe('contracts', () => {
  it('accepts a complete .mcp-tape.json v1 cassette', () => {
    const parsed = parseMcpTapeV1(buildValidTape());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.schemaVersion).toBe('1.0');
      expect(parsed.value.session.entries).toHaveLength(4);
    }
  });

  it('rejects unsupported schemaVersion and malformed digest', () => {
    const badVersion = { ...buildValidTape(), schemaVersion: '2.0' };
    expect(parseMcpTapeV1(badVersion).ok).toBe(false);

    const badDigest = { ...buildValidTape(), digest: 'not-a-sha256' };
    expect(parseMcpTapeV1(badDigest).ok).toBe(false);
  });

  it('parses valid JSON-RPC 2.0 request, notification, and response messages', () => {
    expect(parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'ping' }).ok).toBe(true);
    expect(parseJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }).ok).toBe(
      true,
    );
    expect(parseJsonRpcMessage({ jsonrpc: '2.0', id: 'abc', result: {} }).ok).toBe(true);
    expect(
      parseJsonRpcMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse' } })
        .ok,
    ).toBe(true);
    expect(parseJsonRpcMessage({ jsonrpc: '1.0', id: 1, method: 'ping' }).ok).toBe(false);
  });
});
