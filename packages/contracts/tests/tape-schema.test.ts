import { describe, expect, it } from 'vitest';
import {
  asMatchKey,
  asSha256Hex,
  parseChaosConfig,
  parseJsonRpcMessage,
  parseMcpLockfileV1,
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
    expect(
      parseJsonRpcMessage({
        jsonrpc: '2.0',
        id: 1,
        result: {},
        error: { code: -32000, message: 'both' },
      }).ok,
    ).toBe(false);
    expect(parseJsonRpcMessage({ jsonrpc: '2.0', id: 1.5, method: 'ping' }).ok).toBe(false);
    expect(parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: '' }).ok).toBe(false);
  });

  it('validates parseChaosConfig boundaries across all 7 fault kinds', () => {
    const valid = parseChaosConfig({
      seed: 'seed-1',
      rules: [
        { fault: { kind: 'latency_spike', minMs: 0, maxMs: 50 } },
        { fault: { kind: 'timeout_hang' } },
        { fault: { kind: 'jsonrpc_error', code: -32001, message: 'err' } },
        { fault: { kind: 'tool_error', message: 'fail' } },
        { fault: { kind: 'http_status', status: 429, retryAfterSec: 1 } },
        { fault: { kind: 'malformed_frame' } },
        { fault: { kind: 'stream_truncate' } },
      ],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.rules[1]?.fault).toEqual({ kind: 'timeout_hang', hangMs: 30_000 });
      expect(valid.value.rules[6]?.fault).toEqual({ kind: 'stream_truncate', emitCount: 1 });
    }

    expect(
      parseChaosConfig({ seed: 'x', rules: [{ fault: { kind: 'http_status', status: 399 } }] }).ok,
    ).toBe(false);
    expect(
      parseChaosConfig({ seed: 'x', rules: [{ fault: { kind: 'http_status', status: 600 } }] }).ok,
    ).toBe(false);
    expect(
      parseChaosConfig({
        seed: 'x',
        rules: [{ probability: 1.1, fault: { kind: 'tool_error', message: 'x' } }],
      }).ok,
    ).toBe(false);
    expect(
      parseChaosConfig({
        seed: 'x',
        rules: [{ callIndices: [-1], fault: { kind: 'tool_error', message: 'x' } }],
      }).ok,
    ).toBe(false);
  });

  it('enforces strict telemetry ISO recordedAt and numeric entryTimings keys', () => {
    const badIso = {
      ...buildValidTape(),
      telemetry: { ...buildValidTape().telemetry, recordedAt: 'not-a-timestamp' },
    };
    expect(parseMcpTapeV1(badIso).ok).toBe(false);

    const badTimingKey = {
      ...buildValidTape(),
      telemetry: {
        ...buildValidTape().telemetry,
        entryTimings: { 'leaked-secret': { startOffsetMs: 0, durationMs: 1 } },
      },
    };
    expect(parseMcpTapeV1(badTimingKey).ok).toBe(false);

    const staticMode = {
      ...buildValidTape(),
      session: {
        ...buildValidTape().session,
        redaction: { ...buildValidTape().session.redaction, mode: 'static-mask' as const },
      },
    };
    expect(parseMcpTapeV1(staticMode).ok).toBe(true);
  });

  it('preserves valid WebMCP annotations.effectHint and rejects invalid values in tapes and lockfiles', () => {
    const baseTape = buildValidTape();
    const withValidEffect = (effectHint: 'none' | 'modifies' | 'consequential' | 'unknown') => ({
      ...baseTape,
      session: {
        ...baseTape.session,
        capabilitiesSnapshot: {
          ...baseTape.session.capabilitiesSnapshot,
          tools: [
            {
              ...baseTape.session.capabilitiesSnapshot.tools[0]!,
              annotations: { effectHint },
            },
          ],
        },
      },
    });

    for (const hint of ['none', 'modifies', 'consequential', 'unknown'] as const) {
      const tapeRes = parseMcpTapeV1(withValidEffect(hint));
      expect(tapeRes.ok).toBe(true);
      if (tapeRes.ok) {
        expect(tapeRes.value.session.capabilitiesSnapshot.tools[0]?.annotations?.effectHint).toBe(
          hint,
        );
      }

      const lockRes = parseMcpLockfileV1({
        lockfileVersion: '1.0',
        servers: {
          demo: {
            name: 'demo',
            transport: 'stdio',
            serverInfo: { name: 'demo', version: '1.0.0' },
            capabilityDigest: VALID_DIGEST,
            estimatedTokens: 42,
            toolCount: 1,
            resourceCount: 0,
            promptCount: 0,
            capabilitiesSnapshot: withValidEffect(hint).session.capabilitiesSnapshot,
          },
        },
      });
      expect(lockRes.ok).toBe(true);
      if (lockRes.ok) {
        expect(
          lockRes.value.servers['demo']?.capabilitiesSnapshot.tools[0]?.annotations?.effectHint,
        ).toBe(hint);
      }
    }

    const badTape = {
      ...baseTape,
      session: {
        ...baseTape.session,
        capabilitiesSnapshot: {
          ...baseTape.session.capabilitiesSnapshot,
          tools: [
            {
              ...baseTape.session.capabilitiesSnapshot.tools[0]!,
              annotations: { effectHint: 'invalid-effect' },
            },
          ],
        },
      },
    };
    expect(parseMcpTapeV1(badTape).ok).toBe(false);

    const badLock = parseMcpLockfileV1({
      lockfileVersion: '1.0',
      servers: {
        demo: {
          name: 'demo',
          transport: 'stdio',
          serverInfo: { name: 'demo', version: '1.0.0' },
          capabilityDigest: VALID_DIGEST,
          estimatedTokens: 42,
          toolCount: 1,
          resourceCount: 0,
          promptCount: 0,
          capabilitiesSnapshot: badTape.session.capabilitiesSnapshot,
        },
      },
    });
    expect(badLock.ok).toBe(false);
  });
});
