import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { asSha256Hex, type McpTapeV1 } from '@ghost-alpha/reelmcp-contracts';
import {
  ChaosEngine,
  ReplayMatcher,
  canonicalJson,
  computeMatchKey,
  computeTapeDigest,
  diffCapabilities,
  redactTapeSession,
  redactValue,
  scanResidualSecrets,
  stripVolatilePaths,
  verifyTape,
} from '../src/index.js';

const testCrypto = {
  sha256Hex: (data: Uint8Array) => asSha256Hex(createHash('sha256').update(data).digest('hex')),
  hmacSha256: (key: Uint8Array, msg: Uint8Array) =>
    new Uint8Array(createHmac('sha256', key).update(msg).digest()),
};
const KEY = new TextEncoder().encode('sec-regression-key');

describe('Tier 3 adversarial security regressions', () => {
  it('H-01: blocks synthetic-marker smuggling and sensitive-key partial-match leaks', () => {
    const liveKey = ['sk', 'live', 'RealBypassSecret0123456789abcd'].join('_');
    const payload = {
      cookie: 'session=LIVE_COOKIE_VAL; note=redacted_v1',
      password: 'alice@acme.io RealSuperSecretPassword99',
      note: `Bearer ${liveKey}_redacted_bypass`,
      dsn: 'postgres://admin:RealProdPass@db.redacted.internal/prod',
    };
    const res = redactValue(payload, testCrypto, KEY);
    const out = res.value;
    expect(out.cookie).not.toContain('LIVE_COOKIE_VAL');
    expect(out.password).not.toContain('RealSuperSecretPassword99');
    expect(out.note).not.toContain(liveKey);
    expect(out.dsn).not.toContain('RealProdPass');
    expect(scanResidualSecrets(out)).toHaveLength(0);
  });

  it('H-02: redacts & detects secrets in object keys, nested sensitive objects, camelCase keys, serverInfo, and telemetry', () => {
    const secretKeyName = ['sk', 'live', 'ObjectKeySecret0123456789abcdef'].join('_');
    const payload = {
      tokens: { [secretKeyName]: true },
      secret: { nestedVal: 'MUST_BE_REDACTED_123' },
      accessToken: 'raw_access_token_xyz',
      clientSecret: 'raw_client_secret_xyz',
      privateKey: 'raw_private_key_xyz',
    };
    const red = redactValue(payload, testCrypto, KEY);
    const serialized = JSON.stringify(red.value);
    expect(serialized).not.toContain(secretKeyName);
    expect(serialized).not.toContain('MUST_BE_REDACTED_123');
    expect(serialized).not.toContain('raw_access_token_xyz');
    expect(serialized).not.toContain('raw_client_secret_xyz');
    expect(serialized).not.toContain('raw_private_key_xyz');
    expect(scanResidualSecrets(red.value)).toHaveLength(0);

    // ServerInfo redaction
    const rawSession = {
      protocolVersion: '2025-11-25',
      transport: 'stdio' as const,
      serverInfo: { name: 'ops@acme.io-server', version: '1.0.0' },
      capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
      redaction: {
        enabled: true,
        policyVersion: '1' as const,
        mode: 'hmac-sha256' as const,
        redactedCount: 0,
      },
      entries: [],
    };
    const redSession = redactTapeSession(rawSession, testCrypto, KEY);
    expect(redSession.session.serverInfo.name).not.toContain('ops@acme.io');

    // Telemetry canary leak detection even when session digest is valid
    const canary = 'CANARY_TELEMETRY_LEAK_777';
    const tamperedTape: McpTapeV1 = {
      schemaVersion: '1.0',
      digest: computeTapeDigest(redSession.session, testCrypto),
      session: redSession.session,
      telemetry: {
        recordedAt: `2027-01-01T00:00:00.000Z`,
        totalDurationMs: 1,
        entryTimings: { [canary]: { startOffsetMs: 0, durationMs: 1 } },
      },
    };
    const report = verifyTape(tamperedTape, testCrypto, { canaries: [canary] });
    expect(report.passed).toBe(false);
    expect(report.canaryLeakCount).toBeGreaterThanOrEqual(1);
  });

  it('H-05: resists __proto__ mutation and Object.prototype schema property bypasses', () => {
    const rawObj = JSON.parse('{"__proto__":{"polluted":"yes"},"a":1,"ts":99}') as Record<
      string,
      unknown
    >;
    const stripped = stripVolatilePaths(rawObj, ['ts']) as Record<string, unknown>;
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.hasOwn(stripped, '__proto__')).toBe(true);

    const red = redactValue(rawObj, testCrypto, KEY).value as Record<string, unknown>;
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.hasOwn(red, '__proto__')).toBe(true);

    const diff = diffCapabilities(
      {
        tools: [
          {
            name: 'proto_tool',
            inputSchema: {
              type: 'object',
              properties: { constructor: { type: 'string' }, toString: { type: 'string' } },
            },
          },
        ],
        resources: [],
        prompts: [],
      },
      {
        tools: [{ name: 'proto_tool', inputSchema: { type: 'object', properties: {} } }],
        resources: [],
        prompts: [],
      },
    );
    expect(diff.hasBreaking).toBe(true);
    expect(diff.breakingCount).toBe(2);

    // ReplayMatcher must not throw or treat Object.prototype keys as present
    const matcher = new ReplayMatcher(
      {
        schemaVersion: '1.0',
        digest: asSha256Hex('0'.repeat(64)),
        session: {
          protocolVersion: '2025-11-25',
          transport: 'stdio',
          serverInfo: { name: 't', version: '1' },
          capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
          redaction: {
            enabled: false,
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
              toolName: 'x',
              matchKey: computeMatchKey('tools/call', {
                name: 'x',
                arguments: { toString: 'abc' },
              }),
              request: { params: { name: 'x', arguments: { toString: 'abc' } } },
              response: { status: 'result', result: { ok: true } },
              emittedNotifications: [],
            },
          ],
        },
        telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 0, entryTimings: {} },
      },
      { matchMode: 'fuzzy-subset' },
    );
    expect(matcher.match('tools/call', { name: 'x', arguments: {} }).matched).toBe(false);
  });

  it('H-06: neutralizes ReDoS patterns and handles 5,000-level deep JSON without stack overflow', () => {
    const t0 = performance.now();
    const hostile = {
      pem: '-----BEGIN PRIVATE KEY-----'.repeat(10_000),
      url: 'postgres://'.repeat(15_000),
    };
    redactValue(hostile, testCrypto, KEY);
    const engine = new ChaosEngine(
      {
        seed: '1',
        rules: [
          {
            toolPattern: 'a*a*a*a*a*a*a*a*a*a*b',
            fault: { kind: 'tool_error', message: 'x' },
          },
        ],
      },
      testCrypto,
    );
    expect(engine.evaluate('tools/call', 'a'.repeat(50_000), 0).kind).toBe('pass');
    expect(performance.now() - t0).toBeLessThan(150);

    // Build 5,000-level deep object iteratively
    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 5_000; i++) deep = { next: deep };
    expect(() => canonicalJson(deep)).not.toThrow();
    expect(() => stripVolatilePaths(deep, ['ts'])).not.toThrow();
    expect(() => redactValue(deep, testCrypto, KEY)).not.toThrow();
    expect(() => scanResidualSecrets(deep)).not.toThrow();
  });
});
