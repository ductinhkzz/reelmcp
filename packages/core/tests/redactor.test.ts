import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  asMatchKey,
  asSha256Hex,
  type McpTapeV1,
  type TapeSession,
} from '@ghost-alpha/reelmcp-contracts';
import {
  redactTapeSession,
  redactValue,
  scanResidualSecrets,
  verifyTape,
  type CryptoPrfPort,
} from '../src/index.js';

const testCrypto: CryptoPrfPort = {
  sha256Hex(data: Uint8Array) {
    return asSha256Hex(createHash('sha256').update(data).digest('hex'));
  },
  hmacSha256(key: Uint8Array, message: Uint8Array) {
    return new Uint8Array(createHmac('sha256', key).update(message).digest());
  },
};

const SECRET_KEY = new TextEncoder().encode('unit-test-hmac-key-material-v1');

// 100% synthetic test-only dummy secrets assembled at runtime so static secret scanners do not false-positive.
const CANARIES = [
  [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiJ1c2VyXzEyMyIsInJvbGUiOiJhZG1pbiJ9',
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  ].join('.'),
  'Bearer tok_dummy_live_9876543210abcdef',
  'Basic dXNlcjpzdXBlcl9zZWNyZXQ=',
  ['sk', 'proj', 'DummyOpenAiKey0123456789abcdefgh'].join('-'),
  ['sk', 'ant', 'DummyAnthropicKey0123456789abcdef'].join('-'),
  ['sk', 'live', 'DummyStripeKey0123456789abcdef'].join('_'),
  ['ghp', 'DummyGitHubToken0123456789abcdef12'].join('_'),
  ['github', 'pat', 'DummyFineGrainedPat0123456789abcd'].join('_'),
  ['AKIA', 'IOSFODNN7EXAMPLE'].join(''),
  ['xoxb', '1234567890', '1234567890', 'DummySlackToken'].join('-'),
  ['AIza', 'SyDummyGoogleApiKey0123456789abcdef'].join(''),
  'postgres://appuser:SuperSecretPass!@db.internal:5432/prod',
  'mysql://root:MysqlSecret99@10.0.0.5:3306/app',
  'redis://default:RedisSecretToken@cache.internal:6379/0',
  'mongodb+srv://admin:MongoPass123@cluster.internal/app',
  'alice.customer@real-company.example',
  'support.lead@internal-corp.example',
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB',
  '4f9c2e8a7b1d6c3e5a0f9b8d7c6e5a4f3b2d1c0e',
  'q8X2mP9kL4vR7wT1zY6nB3cF5hJ0dS8u',
  'my-header-secret-value-42',
  'my-cookie-session-id-99',
  'db-password-value-777',
  'nested-token-value-555',
  'oauth-client-secret-888',
] as const;

function buildLeakySession(): TapeSession {
  const nestedJson = JSON.stringify({
    account: {
      email: CANARIES[16],
      password: CANARIES[22],
      dbUrl: CANARIES[13],
      access_token: CANARIES[23],
      apiKeyHex: CANARIES[18],
    },
    slack: CANARIES[9],
  });

  return {
    protocolVersion: '2025-11-25',
    transport: 'stdio',
    serverInfo: { name: 'leaky-mcp', version: '1.0.0' },
    capabilitiesSnapshot: {
      tools: [
        {
          name: 'fetch_account',
          description: `Contact ${CANARIES[15]} if needed`,
          inputSchema: { type: 'object' },
        },
      ],
      resources: [],
      prompts: [],
    },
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
        toolName: 'fetch_account',
        matchKey: asMatchKey('{"method":"tools/call","params":{"name":"fetch_account"}}'),
        request: {
          params: {
            headers: {
              Authorization: CANARIES[1],
              'x-api-key': CANARIES[20],
              Cookie: CANARIES[21],
              'client-secret': CANARIES[24],
            },
            jwt: CANARIES[0],
            basic: CANARIES[2],
            openai: CANARIES[3],
            anthropic: CANARIES[4],
            stripe: CANARIES[5],
            ghp: CANARIES[6],
            ghPat: CANARIES[7],
            aws: CANARIES[8],
            google: CANARIES[10],
            pg: CANARIES[11],
            mysql: CANARIES[12],
            mongo: CANARIES[14],
            pem: `-----BEGIN RSA PRIVATE KEY-----\n${CANARIES[17]}\n-----END RSA PRIVATE KEY-----`,
            entropyB64: CANARIES[19],
          },
        },
        response: {
          status: 'result',
          result: {
            content: [{ type: 'text', text: nestedJson }],
          },
        },
        emittedNotifications: [],
      },
    ],
  };
}

describe('redactor & verifyTape', () => {
  it('redacts 25+ secret formats including nested JSON-in-content[].text with 0 canary leaks', () => {
    const rawSession = buildLeakySession();
    const { session, digest, summary } = redactTapeSession(rawSession, testCrypto, SECRET_KEY, {
      keyLabel: 'ci-key-v1',
    });

    expect(summary.redactedCount).toBeGreaterThanOrEqual(24);
    expect(session.redaction.enabled).toBe(true);
    expect(session.redaction.keyFingerprint).toHaveLength(12);

    // Ensure nested JSON inside content[].text stays valid parseable JSON.
    const entry = session.entries[0];
    expect(entry?.kind).toBe('exchange');
    if (entry?.kind === 'exchange' && entry.response.status === 'result') {
      const result = entry.response.result as { content: { text: string }[] };
      const text = result.content[0]?.text ?? '';
      expect(() => JSON.parse(text) as unknown).not.toThrow();
    }

    const tape: McpTapeV1 = {
      schemaVersion: '1.0',
      digest,
      session,
      telemetry: {
        recordedAt: '2027-01-01T00:00:00.000Z',
        totalDurationMs: 12,
        entryTimings: {},
      },
    };

    const report = verifyTape(tape, testCrypto, { canaries: CANARIES });
    expect(report.passed).toBe(true);
    expect(report.digestValid).toBe(true);
    expect(report.residualSecretCount).toBe(0);
    expect(report.canaryLeakCount).toBe(0);
    expect(report.findings).toHaveLength(0);
  });

  it('produces deterministic replacements across repeated calls and preserves numeric types', () => {
    const input = {
      pin: 987654,
      email: 'bob.tester@example-corp.example',
      nested: { email: 'bob.tester@example-corp.example' },
    };
    const first = redactValue(input, testCrypto, SECRET_KEY);
    const second = redactValue(input, testCrypto, SECRET_KEY);

    expect(first.value).toEqual(second.value);
    expect(typeof first.value.pin).toBe('number');
    expect(first.value.pin).not.toBe(987654);
    expect(String(first.value.pin)).toHaveLength(6);
    expect(first.value.email).toBe(first.value.nested.email);
  });

  it('supports static-mask idempotency, caps >10KB self-re-redaction, and catches base64url/lowercase%xx canaries', () => {
    const raw = {
      pin: 123456,
      secret: 'my-secret',
      email: 'alice@example.org',
    };
    const m1 = redactValue(raw, testCrypto, SECRET_KEY, { mode: 'static-mask' });
    const m2 = redactValue(m1.value, testCrypto, SECRET_KEY, { mode: 'static-mask' });
    expect(m1.value.pin).toBe(999999);
    expect(m2.value).toEqual(m1.value);
    expect(m2.summary.redactedCount).toBe(0);

    // 10 KB hostile sk- token must produce exactly 1 redaction and 0 residual hits (no self-re-redaction amplification!)
    const giant = { token: ['sk', `-${'z'.repeat(10_000)}`].join('') };
    const redGiant = redactValue(giant, testCrypto, SECRET_KEY);
    expect(redGiant.summary.redactedCount).toBe(1);
    expect(scanResidualSecrets(redGiant.value)).toHaveLength(0);

    // Base64URL (unpadded) + lowercase %xx URL canary leaks
    const canary = 'jwt+secret/value=1';
    const lowerUrl = encodeURIComponent(canary).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    const b64Url = Buffer.from(canary, 'utf8')
      .toString('base64')
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '');
    const session = {
      ...buildLeakySession(),
      entries: [
        {
          kind: 'notification' as const,
          seq: 0,
          direction: 'server->client' as const,
          method: 'notifications/message',
          params: { lowerUrl, b64Url },
        },
      ],
      capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
    };
    const report = verifyTape(
      {
        schemaVersion: '1.0',
        digest: asSha256Hex('0'.repeat(64)),
        session,
        telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 0, entryTimings: {} },
      },
      testCrypto,
      { canaries: [canary], scanSecrets: false },
    );
    expect(report.passed).toBe(false);
    expect(report.canaryLeakCount).toBeGreaterThanOrEqual(2);
  });

  it('detects tampered digests, residual secrets, and raw/url/base64 canary leaks', () => {
    const secretEmail = 'canary.user@secret-org.example';
    const rawCanary = 'top-secret/value+1';
    const leakedSession = {
      ...buildLeakySession(),
      entries: [
        {
          kind: 'notification' as const,
          seq: 0,
          direction: 'server->client' as const,
          method: 'notifications/message',
          params: {
            email: secretEmail,
            urlForm: encodeURIComponent(rawCanary),
            b64Form: Buffer.from(rawCanary, 'utf8').toString('base64'),
          },
        },
      ],
      capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
    };

    expect(scanResidualSecrets(leakedSession).length).toBeGreaterThan(0);

    const tape: McpTapeV1 = {
      schemaVersion: '1.0',
      digest: asSha256Hex('0'.repeat(64)),
      session: leakedSession,
      telemetry: {
        recordedAt: '2027-01-01T00:00:00.000Z',
        totalDurationMs: 1,
        entryTimings: {},
      },
    };

    const report = verifyTape(tape, testCrypto, { canaries: [rawCanary] });
    expect(report.passed).toBe(false);
    expect(report.digestValid).toBe(false);
    expect(report.residualSecretCount).toBeGreaterThan(0);
    expect(report.canaryLeakCount).toBe(2);
  });

  it('handles 100 KB hostile strings without catastrophic regex backtracking', () => {
    const hostile = {
      bearerSpam: `Bearer ${'A'.repeat(100_000)}`,
      jwtSpam: `eyJ${'a'.repeat(50_000)}.${'b'.repeat(50_000)}`,
      urlSpam: `postgres://${'u'.repeat(100_000)}`,
      skSpam: `sk-${'x'.repeat(100_000)}`,
    };
    const start = performance.now();
    redactValue(hostile, testCrypto, SECRET_KEY);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(100);
  });
});
