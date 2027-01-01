#!/usr/bin/env node
import { createHash, createHmac } from 'node:crypto';
import { asSha256Hex } from '../../../packages/contracts/dist/index.js';
import {
  ReplayMatcher,
  WireFramer,
  computeMatchKey,
  computeTapeDigest,
  diffCapabilities,
  redactValue,
} from '../../../packages/core/dist/index.js';

const crypto = {
  sha256Hex: (data) => asSha256Hex(createHash('sha256').update(data).digest('hex')),
  hmacSha256: (key, msg) => new Uint8Array(createHmac('sha256', key).update(msg).digest()),
};

function makeCyclicTool(index, mutated) {
  return {
    name: `tool_${String(index).padStart(4, '0')}`,
    description: `Benchmark tool ${index}`,
    inputSchema: {
      type: 'object',
      required: mutated ? ['query', 'tenantId'] : ['query'],
      properties: {
        query: { type: 'string', minLength: mutated ? 3 : 1 },
        tenantId: { type: 'string' },
        node: { $ref: '#/$defs/TreeNode' },
      },
      $defs: {
        TreeNode: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            children: { type: 'array', items: { $ref: '#/$defs/TreeNode' } },
          },
        },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        score: { type: 'number', minimum: 0, maximum: 100 },
      },
    },
  };
}

function benchSchemaDiff() {
  console.log('\n=== Suite 1: Structural JSON Schema AST Diff (Cyclic $ref Tools) ===');
  for (const count of [50, 200, 500, 1_000]) {
    const base = {
      tools: Array.from({ length: count }, (_, i) => makeCyclicTool(i, false)),
      resources: [],
      prompts: [],
    };
    const cand = {
      tools: Array.from({ length: count }, (_, i) => makeCyclicTool(i, i % 10 === 0)),
      resources: [],
      prompts: [],
    };
    const t0 = performance.now();
    const report = diffCapabilities(base, cand);
    const ms = performance.now() - t0;
    console.log(
      `  ${String(count).padStart(4)} tools | ${ms.toFixed(2).padStart(6)} ms | ${report.breakingCount} breaking | ${report.nonBreakingCount} non-breaking`,
    );
  }
}

function benchReplay() {
  console.log('\n=== Suite 2: O(1) Replay Matcher Scaling ===');
  for (const count of [1_000, 5_000, 10_000]) {
    const entries = Array.from({ length: count }, (_, i) => {
      const params = { name: 'lookup', arguments: { idx: i } };
      return {
        kind: 'exchange',
        seq: i,
        direction: 'client->server',
        method: 'tools/call',
        toolName: 'lookup',
        matchKey: computeMatchKey('tools/call', params),
        request: { params },
        response: { status: 'result', result: { ok: true, idx: i } },
        emittedNotifications: [],
      };
    });
    const session = {
      protocolVersion: '2025-11-25',
      transport: 'stdio',
      serverInfo: { name: 'bench', version: '1.0.0' },
      capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
      redaction: { enabled: true, policyVersion: '1', mode: 'hmac-sha256', redactedCount: 0 },
      entries,
    };
    const tape = {
      schemaVersion: '1.0',
      digest: computeTapeDigest(session, crypto),
      session,
      telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 0, entryTimings: {} },
    };

    const t0 = performance.now();
    const matcher = new ReplayMatcher(tape, { matchMode: 'canonical-args' });
    const t1 = performance.now();
    for (let i = 0; i < count; i++) {
      matcher.match('tools/call', { name: 'lookup', arguments: { idx: i } });
    }
    const t2 = performance.now();
    const matchMs = t2 - t1;
    const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
    console.log(
      `  ${String(count).padStart(6)} entries | index ${(t1 - t0).toFixed(2).padStart(5)} ms | match ${matchMs.toFixed(2).padStart(5)} ms | ${Math.round(count / (matchMs / 1000)).toLocaleString()} matches/s | RSS ${rssMb} MB`,
    );
  }
}

function benchRedaction() {
  console.log('\n=== Suite 3: 3-Layer Redaction & 100 KB Hostile ReDoS Resilience ===');
  const key = new TextEncoder().encode('bench-secret-key');
  const hostile = {
    bearerSpam: `Bearer ${'A'.repeat(100_000)}`,
    jwtSpam: `eyJ${'a'.repeat(50_000)}.${'b'.repeat(50_000)}`,
    urlSpam: `postgres://${'u'.repeat(100_000)}`,
    skSpam: `sk-${'x'.repeat(100_000)}`,
  };
  const t0 = performance.now();
  const res = redactValue(hostile, crypto, key);
  const ms = performance.now() - t0;
  console.log(
    `  100 KB hostile payload | ${ms.toFixed(2)} ms | redacted ${res.summary.redactedCount} matches`,
  );
}

function benchWireFramer() {
  console.log('\n=== Suite 4: Bounded Streaming WireFramer (5,000 mixed frames, 64B chunks) ===');
  const encoder = new TextEncoder();
  const parts = [];
  const totalFrames = 5_000;
  for (let i = 0; i < totalFrames; i++) {
    const json = JSON.stringify({ jsonrpc: '2.0', id: i, method: 'ping' });
    if (i % 2 === 0) {
      parts.push(encoder.encode(`${json}\n`));
    } else {
      const body = encoder.encode(json);
      const header = encoder.encode(`Content-Length: ${body.byteLength}\r\n\r\n`);
      parts.push(header, body);
    }
  }
  const totalLen = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const stream = new Uint8Array(totalLen);
  let offset = 0;
  for (const p of parts) {
    stream.set(p, offset);
    offset += p.byteLength;
  }

  const framer = new WireFramer();
  let count = 0;
  const t0 = performance.now();
  for (let i = 0; i < stream.byteLength; i += 64) {
    count += framer.push(stream.subarray(i, Math.min(i + 64, stream.byteLength))).length;
  }
  count += framer.flush().length;
  const ms = performance.now() - t0;
  console.log(
    `  ${count} frames | ${(totalLen / 1024).toFixed(1)} KB | ${ms.toFixed(2)} ms | ${Math.round(count / (ms / 1000)).toLocaleString()} frames/s`,
  );
}

console.log(
  `mcp-replay benchmark suite — Node ${process.version} (${process.platform}-${process.arch})`,
);
benchSchemaDiff();
benchReplay();
benchRedaction();
benchWireFramer();
