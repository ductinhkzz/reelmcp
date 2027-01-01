import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { asSha256Hex, type CapabilitiesSnapshot } from '@ghost-alpha/reelmcp-contracts';
import {
  ChaosEngine,
  WireFramer,
  WireFramerError,
  canonicalJson,
  diffCapabilities,
  redactValue,
  scanResidualSecrets,
  stripVolatilePaths,
} from '../src/index.js';

const testCrypto = {
  sha256Hex: (data: Uint8Array) => asSha256Hex(createHash('sha256').update(data).digest('hex')),
  hmacSha256: (key: Uint8Array, msg: Uint8Array) =>
    new Uint8Array(createHmac('sha256', key).update(msg).digest()),
};

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function shuffleKeys(value: unknown, rng: () => number): unknown {
  if (Array.isArray(value)) return value.map((item) => shuffleKeys(item, rng));
  if (typeof value !== 'object' || value === null) return value;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  for (let i = keys.length - 1; i > 0; i--) {
    const j = randInt(rng, 0, i);
    const tmp = keys[i];
    keys[i] = keys[j] ?? '';
    keys[j] = tmp ?? '';
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(out, key, {
      value: shuffleKeys(rec[key], rng),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function randomJson(rng: () => number, depth = 0): unknown {
  if (depth >= 4) {
    const kind = randInt(rng, 0, 4);
    if (kind === 0) return null;
    if (kind === 1) return rng() > 0.5;
    if (kind === 2) return randInt(rng, -1000, 1000);
    if (kind === 3) return `v_${randInt(rng, 0, 999)}`;
    return rng() > 0.5 ? -0 : 0;
  }
  const kind = randInt(rng, 0, 5);
  if (kind <= 2) return randomJson(rng, 4);
  if (kind === 3) {
    const len = randInt(rng, 0, 4);
    return Array.from({ length: len }, () => randomJson(rng, depth + 1));
  }
  const obj: Record<string, unknown> = {};
  const keyCount = randInt(rng, 0, 5);
  for (let i = 0; i < keyCount; i++) {
    const k = `k${randInt(rng, 0, 20)}_${i}`;
    obj[k] = randomJson(rng, depth + 1);
  }
  return obj;
}

const SEED = Number(process.env['FUZZ_SEED'] ?? '20270101');
const ITERATIONS = Number(process.env['FUZZ_ITERATIONS'] ?? '200');
const ENCODER = new TextEncoder();

describe(`Tier 2 property & fuzz invariants (seed=${SEED}, iterations=${ITERATIONS})`, () => {
  it('WireFramer produces identical frames regardless of random chunk splitting', () => {
    const rng = createRng(SEED);
    for (let iter = 0; iter < Math.min(ITERATIONS, 150); iter++) {
      const msgCount = randInt(rng, 1, 12);
      const chunks: Uint8Array[] = [];
      for (let m = 0; m < msgCount; m++) {
        const json = JSON.stringify({
          jsonrpc: '2.0',
          id: m,
          method: 'tools/call',
          params: { text: `héllo-🔑-${iter}-${m}` },
        });
        if (rng() > 0.5) {
          chunks.push(ENCODER.encode(`${json}\n`));
        } else {
          const body = ENCODER.encode(json);
          chunks.push(ENCODER.encode(`Content-Length: ${body.byteLength}\r\n\r\n`), body);
        }
      }
      const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const full = new Uint8Array(totalLen);
      let off = 0;
      for (const c of chunks) {
        full.set(c, off);
        off += c.byteLength;
      }

      const single = new WireFramer();
      const expected = [...single.push(full), ...single.flush()];

      const fragmented = new WireFramer();
      const actual = [];
      let cursor = 0;
      while (cursor < full.byteLength) {
        const step = randInt(rng, 1, 17);
        const end = Math.min(full.byteLength, cursor + step);
        actual.push(...fragmented.push(full.subarray(cursor, end)));
        cursor = end;
      }
      actual.push(...fragmented.flush());
      expect(actual).toEqual(expected);
    }
  });

  it('WireFramer never throws unexpected error types on random bytes', () => {
    const rng = createRng(SEED + 1);
    for (let i = 0; i < ITERATIONS; i++) {
      const len = randInt(rng, 0, 128);
      const buf = new Uint8Array(len);
      for (let b = 0; b < len; b++) buf[b] = randInt(rng, 0, 255);
      const framer = new WireFramer({ maxFrameBytes: 64, maxHeaderBytes: 64 });
      try {
        framer.push(buf);
        framer.flush();
      } catch (err) {
        expect(err).toBeInstanceOf(WireFramerError);
      }
    }
  });

  it('canonicalJson is idempotent and invariant to nested key permutations', () => {
    const rng = createRng(SEED + 2);
    for (let i = 0; i < ITERATIONS; i++) {
      const sample = randomJson(rng);
      const c1 = canonicalJson(sample);
      const c2 = canonicalJson(JSON.parse(c1) as unknown);
      expect(c2).toBe(c1);
      expect(canonicalJson(shuffleKeys(sample, rng))).toBe(c1);
      const s1 = stripVolatilePaths(sample, ['k0_0', 'k1_0.k2_1']);
      const s2 = stripVolatilePaths(s1, ['k0_0', 'k1_0.k2_1']);
      expect(canonicalJson(s2)).toBe(canonicalJson(s1));
    }
  });

  it('SchemaDiffer satisfies reflexivity, polarity duality, and cyclic termination', () => {
    const rng = createRng(SEED + 3);
    for (let i = 0; i < Math.min(ITERATIONS, 100); i++) {
      const minA = randInt(rng, 1, 10);
      const minB = minA + randInt(rng, 1, 10);
      const inputSnap: CapabilitiesSnapshot = {
        tools: [
          {
            name: `t_${i}`,
            inputSchema: {
              type: 'object',
              properties: {
                x: { type: 'number', minimum: minA },
                node: { $ref: '#/$defs/N' },
              },
              $defs: { N: { type: 'object', properties: { next: { $ref: '#/$defs/N' } } } },
            },
          },
        ],
        resources: [],
        prompts: [],
      };
      const tighterInputSnap: CapabilitiesSnapshot = {
        tools: [
          {
            name: `t_${i}`,
            inputSchema: {
              type: 'object',
              properties: {
                x: { type: 'number', minimum: minB },
                node: { $ref: '#/$defs/N' },
              },
              $defs: { N: { type: 'object', properties: { next: { $ref: '#/$defs/N' } } } },
            },
          },
        ],
        resources: [],
        prompts: [],
      };

      expect(diffCapabilities(inputSnap, inputSnap).changes).toHaveLength(0);
      expect(diffCapabilities(inputSnap, tighterInputSnap).hasBreaking).toBe(true);
      expect(diffCapabilities(tighterInputSnap, inputSnap).hasBreaking).toBe(false);

      const outputBase: CapabilitiesSnapshot = {
        tools: [
          {
            name: `t_${i}`,
            inputSchema: { type: 'object' },
            outputSchema: inputSnap.tools[0]?.inputSchema,
          },
        ],
        resources: [],
        prompts: [],
      };
      const outputTighter: CapabilitiesSnapshot = {
        tools: [
          {
            name: `t_${i}`,
            inputSchema: { type: 'object' },
            outputSchema: tighterInputSnap.tools[0]?.inputSchema,
          },
        ],
        resources: [],
        prompts: [],
      };
      expect(diffCapabilities(outputBase, outputTighter).hasBreaking).toBe(false);
      expect(diffCapabilities(outputTighter, outputBase).hasBreaking).toBe(true);
    }
  });

  it('Redactor is idempotent and leaves zero residual secrets across randomized payloads', () => {
    const key = ENCODER.encode('fuzz-redactor-key');
    const rng = createRng(SEED + 4);
    for (let i = 0; i < Math.min(ITERATIONS, 100); i++) {
      const payload = {
        email: `user${randInt(rng, 1, 999)}@example.org`,
        secret: `tok_${randInt(rng, 100000, 999999)}`,
        apiKey: ['sk', 'live', `FuzzKey${String(randInt(rng, 10000000, 99999999))}abcdefghij`].join(
          '_',
        ),
        pin: randInt(rng, 100000, 999999),
        benign: '2027-01-01T00:00:00.000Z',
        uuid: '550e8400-e29b-41d4-a716-446655440000',
      };
      const r1 = redactValue(payload, testCrypto, key);
      const r2 = redactValue(r1.value, testCrypto, key);
      // Only `pin` (randomized HMAC number) re-runs under hmac-sha256; all string secrets are 100% idempotent.
      expect(r2.value.email).toBe(r1.value.email);
      expect(r2.value.secret).toBe(r1.value.secret);
      expect(r2.value.apiKey).toBe(r1.value.apiKey);
      expect(scanResidualSecrets(r1.value)).toHaveLength(0);

      const s1 = redactValue(payload, testCrypto, key, { mode: 'static-mask' });
      const s2 = redactValue(s1.value, testCrypto, key, { mode: 'static-mask' });
      expect(s2.summary.redactedCount).toBe(0);
      expect(s2.value).toEqual(s1.value);
    }
  });

  it('ChaosEngine is strictly deterministic and converges empirically to configured probability', () => {
    const engineA = new ChaosEngine(
      {
        seed: String(SEED),
        rules: [
          {
            id: 'prob-40',
            method: 'tools/call',
            probability: 0.4,
            fault: { kind: 'tool_error', message: 'boom' },
          },
        ],
      },
      testCrypto,
    );
    const engineB = new ChaosEngine(
      {
        seed: String(SEED),
        rules: [
          {
            id: 'prob-40',
            method: 'tools/call',
            probability: 0.4,
            fault: { kind: 'tool_error', message: 'boom' },
          },
        ],
      },
      testCrypto,
    );
    let injected = 0;
    const total = 1_000;
    for (let i = 0; i < total; i++) {
      const a = engineA.evaluate('tools/call', 'demo', i);
      const b = engineB.evaluate('tools/call', 'demo', i);
      expect(a).toEqual(b);
      if (a.kind === 'inject') injected += 1;
    }
    const ratio = injected / total;
    expect(ratio).toBeGreaterThan(0.32);
    expect(ratio).toBeLessThan(0.48);
  });
});
