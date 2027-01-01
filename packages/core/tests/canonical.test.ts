import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { asMatchKey, asSha256Hex, type TapeSession } from '@ghost-alpha/reelmcp-contracts';
import {
  CanonicalJsonError,
  canonicalJson,
  canonicalJsonPretty,
  computeMatchKey,
  computeTapeDigest,
  stripVolatilePaths,
  type CryptoPrfPort,
} from '../src/index.js';

const nodeCryptoAdapter: CryptoPrfPort = {
  sha256Hex(data: Uint8Array) {
    return asSha256Hex(createHash('sha256').update(data).digest('hex'));
  },
  hmacSha256(key: Uint8Array, message: Uint8Array) {
    return new Uint8Array(createHmac('sha256', key).update(message).digest());
  },
};

function makeSession(orderReversed: boolean): TapeSession {
  const entryParams = orderReversed ? { b: 2, a: 1 } : { a: 1, b: 2 };
  return {
    protocolVersion: '2025-11-25',
    transport: 'stdio',
    serverInfo: orderReversed
      ? { version: '1.0.0', name: 'demo-mcp' }
      : { name: 'demo-mcp', version: '1.0.0' },
    capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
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
        toolName: 'sum',
        matchKey: asMatchKey('{"method":"tools/call","params":{"a":1,"b":2}}'),
        request: { params: entryParams },
        response: { status: 'result', result: { sum: 3 } },
        emittedNotifications: [],
      },
    ],
  };
}

describe('canonicalJson & computeTapeDigest', () => {
  it('sorts object keys lexicographically and ignores undefined properties', () => {
    const a = canonicalJson({ z: 1, a: [true, undefined, -0], m: undefined, b: { y: 2, x: 3 } });
    const b = canonicalJson({ b: { x: 3, y: 2 }, a: [true, null, 0], z: 1 });
    expect(a).toBe('{"a":[true,null,0],"b":{"x":3,"y":2},"z":1}');
    expect(a).toBe(b);
  });

  it('produces identical SHA-256 digests regardless of key insertion order', () => {
    const d1 = computeTapeDigest(makeSession(false), nodeCryptoAdapter);
    const d2 = computeTapeDigest(makeSession(true), nodeCryptoAdapter);
    expect(d1).toMatch(/^[a-f0-9]{64}$/);
    expect(d1).toBe(d2);
  });

  it('rejects non-finite numbers and circular references with typed errors', () => {
    expect(() => canonicalJson({ x: Number.NaN })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson({ x: Number.POSITIVE_INFINITY })).toThrow(CanonicalJsonError);

    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(CanonicalJsonError);
  });

  it('handles 2,000-level nested objects iteratively without stack overflow', () => {
    let node: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 2_000; i++) {
      node = { child: node };
    }
    const serialized = canonicalJson(node);
    expect(serialized.endsWith('{"leaf":"ok"}' + '}'.repeat(2_000))).toBe(true);
  });

  it('strips dot-delimited volatile paths and computes deterministic match keys', () => {
    const stripped = stripVolatilePaths(
      { name: 'search', meta: { timestamp: 123, traceId: 't1', keep: true } },
      ['meta.timestamp', 'meta.traceId'],
    );
    expect(stripped).toEqual({ name: 'search', meta: { keep: true } });

    const k1 = computeMatchKey(
      'tools/call',
      { name: 'search', arguments: { q: 'mcp', reqId: '1' } },
      ['arguments.reqId'],
    );
    const k2 = computeMatchKey(
      'tools/call',
      { arguments: { reqId: '999', q: 'mcp' }, name: 'search' },
      ['arguments.reqId'],
    );
    expect(k1).toBe(k2);
  });

  it('produces deterministic canonicalJsonPretty output and handles shared DAG objects', () => {
    const shared = { x: 1, a: 2 };
    const dag = { z: shared, b: shared };
    const pretty = canonicalJsonPretty(dag, 2);
    expect(pretty).toBe(
      '{\n  "b": {\n    "a": 2,\n    "x": 1\n  },\n  "z": {\n    "a": 2,\n    "x": 1\n  }\n}',
    );
    expect(JSON.parse(pretty)).toEqual(dag);
  });
});
