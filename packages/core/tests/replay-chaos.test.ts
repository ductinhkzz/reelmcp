import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  asMatchKey,
  asSha256Hex,
  type McpTapeV1,
  type TapeEntry,
} from '@ghost-alpha/reelmcp-contracts';
import {
  ChaosEngine,
  ReplayMatcher,
  TapeRecorderSession,
  computeMatchKey,
  computeTapeDigest,
  type ClockPort,
  type CryptoPrfPort,
} from '../src/index.js';

const testCrypto: CryptoPrfPort = {
  sha256Hex: (data) => asSha256Hex(createHash('sha256').update(data).digest('hex')),
  hmacSha256: (key, msg) => new Uint8Array(createHmac('sha256', key).update(msg).digest()),
};

const fakeClock: ClockPort = {
  nowMs: () => 1000,
  isoNow: () => '2027-01-01T00:00:00.000Z',
  sleep: () => Promise.resolve(),
};

function makeTape(entries: readonly TapeEntry[]): McpTapeV1 {
  const session: McpTapeV1['session'] = {
    protocolVersion: '2025-11-25',
    transport: 'stdio',
    serverInfo: { name: 'demo-mcp', version: '1.2.3' },
    capabilitiesSnapshot: {
      tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
      resources: [],
      prompts: [],
    },
    redaction: { enabled: true, policyVersion: '1', mode: 'hmac-sha256', redactedCount: 0 },
    entries,
  };
  return {
    schemaVersion: '1.0',
    digest: computeTapeDigest(session, testCrypto),
    session,
    telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 10, entryTimings: {} },
  };
}

describe('ReplayMatcher & ChaosEngine', () => {
  it('supports canonical-args, exact, sequence, fuzzy-subset, and exhaustion policies', () => {
    const entries: TapeEntry[] = [
      {
        kind: 'exchange',
        seq: 0,
        direction: 'client->server',
        method: 'tools/call',
        toolName: 'lookup',
        matchKey: computeMatchKey('tools/call', { name: 'lookup', arguments: { id: 1, ts: 10 } }),
        request: { params: { name: 'lookup', arguments: { id: 1, ts: 10 } } },
        response: { status: 'result', result: { v: 'first' } },
        emittedNotifications: [],
      },
      {
        kind: 'exchange',
        seq: 1,
        direction: 'client->server',
        method: 'tools/call',
        toolName: 'lookup',
        matchKey: computeMatchKey('tools/call', { name: 'lookup', arguments: { id: 2 } }),
        request: { params: { name: 'lookup', arguments: { id: 2 } } },
        response: { status: 'result', result: { v: 'second' } },
        emittedNotifications: [],
      },
    ];
    const tape = makeTape(entries);

    // canonical-args strips volatile path
    const canon = new ReplayMatcher(tape, {
      matchMode: 'canonical-args',
      ignoreArgPaths: ['arguments.ts'],
    });
    const m1 = canon.match('tools/call', { arguments: { ts: 999, id: 1 }, name: 'lookup' });
    expect(m1.matched).toBe(true);
    // exhausted with error-miss returns -32004 with nearestArgsDiff
    const miss = canon.match('tools/call', { name: 'lookup', arguments: { id: 1, ts: 999 } });
    expect(miss.matched).toBe(false);
    if (!miss.matched) {
      expect(miss.error.code).toBe(-32004);
    }

    // exact rejects volatile mismatch
    const exact = new ReplayMatcher(tape, { matchMode: 'exact' });
    expect(
      exact.match('tools/call', { name: 'lookup', arguments: { id: 1, ts: 999 } }).matched,
    ).toBe(false);
    expect(
      exact.match('tools/call', { name: 'lookup', arguments: { id: 1, ts: 10 } }).matched,
    ).toBe(true);

    // sequence + cycle
    const seq = new ReplayMatcher(tape, { matchMode: 'sequence', exhaustionPolicy: 'cycle' });
    const s0 = seq.match('tools/call', {});
    const s1 = seq.match('tools/call', {});
    const s2 = seq.match('tools/call', {});
    expect(s0.matched && s0.response.status === 'result' ? s0.response.result : null).toEqual({
      v: 'first',
    });
    expect(s1.matched && s1.response.status === 'result' ? s1.response.result : null).toEqual({
      v: 'second',
    });
    expect(s2.matched && s2.response.status === 'result' ? s2.response.result : null).toEqual({
      v: 'first',
    });

    // fuzzy-subset + repeat-last
    const fuzzy = new ReplayMatcher(tape, {
      matchMode: 'fuzzy-subset',
      exhaustionPolicy: 'repeat-last',
    });
    const f1 = fuzzy.match('tools/call', { name: 'lookup', arguments: { id: 2, extra: true } });
    const f2 = fuzzy.match('tools/call', { name: 'lookup', arguments: { id: 2, extra: 'again' } });
    expect(f1.matched).toBe(true);
    expect(f2.matched).toBe(true);

    // Lifecycle synthesis
    const toolsList = fuzzy.match('tools/list', {});
    expect(toolsList.matched).toBe(true);
    if (toolsList.matched) {
      expect(toolsList.synthetic).toBe(true);
    }
  });

  it('replays 10,000 entries in O(1) amortized time (< 250 ms)', () => {
    const count = 10_000;
    const entries: TapeEntry[] = Array.from({ length: count }, (_, i) => {
      const params = { name: 'lookup', arguments: { idx: i } };
      return {
        kind: 'exchange' as const,
        seq: i,
        direction: 'client->server' as const,
        method: 'tools/call',
        toolName: 'lookup',
        matchKey: computeMatchKey('tools/call', params),
        request: { params },
        response: { status: 'result' as const, result: { ok: true, idx: i } },
        emittedNotifications: [],
      };
    });

    const tape = makeTape(entries);
    const matcher = new ReplayMatcher(tape, { matchMode: 'canonical-args' });

    const start = performance.now();
    for (let i = 0; i < count; i++) {
      const res = matcher.match('tools/call', { name: 'lookup', arguments: { idx: i } });
      if (!res.matched) {
        throw new Error(`Unexpected miss at index ${i}`);
      }
    }
    const elapsedMs = performance.now() - start;

    expect(matcher.getStats().matchedCount).toBe(count);
    expect(matcher.getStats().remainingExchanges).toBe(0);
    expect(elapsedMs).toBeLessThan(250);
  });

  it('injects reproducible seeded chaos faults and records streaming notifications', () => {
    const chaosA = new ChaosEngine(
      {
        seed: '42',
        rules: [
          {
            id: 'retry-flake',
            method: 'tools/call',
            toolPattern: 'billing_*',
            callIndices: [0],
            fault: { kind: 'http_status', status: 429, retryAfterSec: 1 },
          },
          {
            id: 'prob-latency',
            method: 'tools/call',
            probability: 0.5,
            fault: { kind: 'latency_spike', minMs: 10, maxMs: 50 },
          },
        ],
      },
      testCrypto,
    );
    const chaosB = new ChaosEngine(
      {
        seed: '42',
        rules: [
          {
            id: 'retry-flake',
            method: 'tools/call',
            toolPattern: 'billing_*',
            callIndices: [0],
            fault: { kind: 'http_status', status: 429, retryAfterSec: 1 },
          },
          {
            id: 'prob-latency',
            method: 'tools/call',
            probability: 0.5,
            fault: { kind: 'latency_spike', minMs: 10, maxMs: 50 },
          },
        ],
      },
      testCrypto,
    );

    const first = chaosA.evaluate('tools/call', 'billing_charge', 0);
    expect(first.kind).toBe('inject');
    expect(first).toEqual(chaosB.evaluate('tools/call', 'billing_charge', 0));

    const second = chaosA.evaluate('tools/call', 'billing_charge', 1);
    expect(second).toEqual(chaosB.evaluate('tools/call', 'billing_charge', 1));

    // TapeRecorderSession correlates requests, notifications, metadata, and zeroes telemetry
    const recorder = new TapeRecorderSession({ transport: 'stdio', clock: fakeClock });
    recorder.onClientMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    recorder.onServerMessage({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-11-25', serverInfo: { name: 'srv', version: '2.0.0' } },
    });
    recorder.onClientMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'fetch', arguments: { email: 'alice@real.example' } },
    });
    recorder.onServerMessage({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progress: 1 },
    });
    recorder.onServerMessage({
      jsonrpc: '2.0',
      id: 2,
      result: { content: [{ type: 'text', text: 'done' }] },
    });

    const tape = recorder.finalize(
      testCrypto,
      new TextEncoder().encode('k'),
      {},
      {
        zeroTelemetry: true,
      },
    );
    expect(tape.session.serverInfo).toEqual({ name: 'srv', version: '2.0.0' });
    expect(tape.telemetry.totalDurationMs).toBe(0);
    // Redacts email once in request.params and recomputes canonical matchKey without double-counting.
    expect(tape.session.redaction.redactedCount).toBe(1);
    const ex = tape.session.entries[1];
    expect(ex?.kind === 'exchange' ? ex.emittedNotifications : []).toHaveLength(1);
  });

  it('supports redaction-aware round-trip replay (with and without shared key) and agent loop guard (-32009)', () => {
    const secretKey = new TextEncoder().encode('shared-key-123');
    const recorder = new TapeRecorderSession({ transport: 'stdio', clock: fakeClock });
    recorder.onClientMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'lookup_user',
        arguments: { email: 'alice@example.org', region: 'us-east' },
      },
    });
    // Server-initiated request sharing id:1 MUST NOT hijack pending client request id:1!
    recorder.onServerMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'sampling/createMessage',
      params: { prompt: 'hello' },
    });
    recorder.onServerMessage({
      jsonrpc: '2.0',
      id: 1,
      result: { found: true },
    });
    const tape = recorder.finalize(testCrypto, secretKey);

    // 1. With shared key -> O(1) exact redacted match
    const sharedMatcher = new ReplayMatcher(tape, {
      redaction: { crypto: testCrypto, secretKey },
    });
    const m1 = sharedMatcher.match('tools/call', {
      name: 'lookup_user',
      arguments: { email: 'alice@example.org', region: 'us-east' },
    });
    expect(m1.matched).toBe(true);
    if (m1.matched) expect(m1.response).toEqual({ status: 'result', result: { found: true } });

    // 2. Without shared key (ephemeral key) -> template fallback matches redacted email while enforcing region!
    const ephemeralMatcher = new ReplayMatcher(tape, { exhaustionPolicy: 'repeat-last' });
    expect(
      ephemeralMatcher.match('tools/call', {
        name: 'lookup_user',
        arguments: { email: 'alice@example.org', region: 'us-east' },
      }).matched,
    ).toBe(true);
    expect(
      ephemeralMatcher.match('tools/call', {
        name: 'lookup_user',
        arguments: { email: 'alice@example.org', region: 'eu-west' },
      }).matched,
    ).toBe(false);

    // 3. Agent Loop Guard trips -32009 on repeated identical calls
    const loopMatcher = new ReplayMatcher(tape, {
      exhaustionPolicy: 'repeat-last',
      maxConsecutiveIdenticalCalls: 2,
    });
    expect(loopMatcher.match('ping', {}).matched).toBe(true);
    expect(loopMatcher.match('ping', {}).matched).toBe(true);
    const tripped = loopMatcher.match('ping', {});
    expect(tripped.matched).toBe(false);
    if (!tripped.matched) expect(tripped.error.code).toBe(-32009);
  });

  it('cycles properly for > 80 duplicate keys in RingQueue and in fuzzy-subset mode', () => {
    const entries = Array.from({ length: 80 }, (_, i) => ({
      kind: 'exchange' as const,
      seq: i,
      direction: 'client->server' as const,
      method: 'tools/call',
      toolName: 'dup',
      matchKey: asMatchKey('{"method":"tools/call","params":{"name":"dup"}}'),
      request: { params: { name: 'dup' } },
      response: { status: 'result' as const, result: { n: i } },
      emittedNotifications: [],
    }));
    const tape = {
      schemaVersion: '1.0' as const,
      digest: asSha256Hex('0'.repeat(64)),
      session: {
        protocolVersion: '2025-11-25',
        transport: 'stdio' as const,
        serverInfo: { name: 's', version: '1' },
        capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
        redaction: {
          enabled: false,
          policyVersion: '1' as const,
          mode: 'hmac-sha256' as const,
          redactedCount: 0,
        },
        entries,
      },
      telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 0, entryTimings: {} },
    };

    const ringMatcher = new ReplayMatcher(tape, { exhaustionPolicy: 'cycle' });
    for (let i = 0; i < 80; i++) ringMatcher.match('tools/call', { name: 'dup' });
    const wrapped = ringMatcher.match('tools/call', { name: 'dup' });
    expect(wrapped.matched && wrapped.entry.seq === 0).toBe(true);

    const fuzzyMatcher = new ReplayMatcher(tape, {
      matchMode: 'fuzzy-subset',
      exhaustionPolicy: 'cycle',
    });
    for (let i = 0; i < 80; i++) fuzzyMatcher.match('tools/call', { name: 'dup' });
    const fuzzyWrapped = fuzzyMatcher.match('tools/call', { name: 'dup' });
    expect(fuzzyWrapped.matched && fuzzyWrapped.entry.seq === 0).toBe(true);
  });
});
