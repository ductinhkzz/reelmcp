#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { asSha256Hex } from '../../../packages/contracts/dist/index.js';
import {
  TapeRecorderSession,
  WireFramer,
  diffCapabilities,
  redactValue,
} from '../../../packages/core/dist/index.js';
import { AtomicTapeStore } from '../../../packages/transports/dist/index.js';

const assertBudgets = process.argv.includes('--assert-budgets');
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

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

const failures = [];
function checkBudget(label, actual, limit, unit) {
  if (assertBudgets && actual > limit) {
    failures.push(`${label}: ${actual.toFixed(2)} ${unit} exceeded budget ${limit} ${unit}`);
  }
}

function benchSchemaDiff() {
  console.log('\n=== Suite 1: Structural JSON Schema AST Diff (Cyclic $ref Tools) ===');
  let lastMs = 0;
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
    lastMs = ms;
    console.log(
      `  ${String(count).padStart(4)} tools | ${ms.toFixed(2).padStart(6)} ms | ${report.breakingCount} breaking | ${report.nonBreakingCount} non-breaking`,
    );
  }
  checkBudget('1k cyclic schema diff', lastMs, 120, 'ms');
}

function benchReplayIsolatedRss() {
  console.log('\n=== Suite 2: O(1) Replay Matcher (Isolated Subprocess RSS) ===');
  const script = `
    import { createHash, createHmac } from 'node:crypto';
    import { asSha256Hex } from ${JSON.stringify(join(REPO_ROOT, 'packages/contracts/dist/index.js'))};
    import { ReplayMatcher, computeMatchKey, computeTapeDigest } from ${JSON.stringify(join(REPO_ROOT, 'packages/core/dist/index.js'))};
    const crypto = {
      sha256Hex: (d) => asSha256Hex(createHash('sha256').update(d).digest('hex')),
      hmacSha256: (k, m) => new Uint8Array(createHmac('sha256', k).update(m).digest()),
    };
    const count = 10_000;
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
      redaction: { enabled: false, policyVersion: '1', mode: 'hmac-sha256', redactedCount: 0 },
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
    const mem = process.memoryUsage();
    console.log(JSON.stringify({
      indexMs: t1 - t0,
      matchMs: t2 - t1,
      matchesPerSec: Math.round(count / ((t2 - t1) / 1000)),
      rssMb: mem.rss / (1024 * 1024),
      heapMb: mem.heapUsed / (1024 * 1024),
    }));
  `;
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  }).trim();
  const data = JSON.parse(raw);
  console.log(
    `  10,000 entries | index ${data.indexMs.toFixed(2)} ms | match ${data.matchMs.toFixed(2)} ms | ${data.matchesPerSec.toLocaleString()} matches/s | standalone RSS ${data.rssMb.toFixed(1)} MB (heap ${data.heapMb.toFixed(1)} MB)`,
  );
  checkBudget('10k standalone RSS', data.rssMb, 180, 'MB');
  checkBudget('10k index time', data.indexMs, 150, 'ms');
  checkBudget('10k match time', data.matchMs, 150, 'ms');
}

function benchRedaction() {
  console.log('\n=== Suite 3: 3-Layer Redaction & 100 KB Hostile ReDoS Resilience ===');
  const key = new TextEncoder().encode('bench-secret-key');
  const hostile = {
    bearerSpam: `Bearer ${'A'.repeat(100_000)}`,
    jwtSpam: `eyJ${'a'.repeat(50_000)}.${'b'.repeat(50_000)}`,
    urlSpam: `postgres://${'u'.repeat(100_000)}`,
    skSpam: ['sk', `-${'x'.repeat(100_000)}`].join(''),
  };
  const t0 = performance.now();
  const res = redactValue(hostile, crypto, key);
  const ms = performance.now() - t0;
  console.log(
    `  100 KB hostile payload | ${ms.toFixed(2)} ms | redacted ${res.summary.redactedCount} matches`,
  );
  checkBudget('100 KB hostile redaction', ms, 120, 'ms');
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
  checkBudget('5k mixed WireFramer', ms, 180, 'ms');
}

async function benchRecorderAndStore() {
  console.log('\n=== Suite 5: Streaming Notifications (O(1) tail) & Single-Pass Pretty Write ===');
  let now = 0;
  const clock = {
    nowMs: () => ++now,
    isoNow: () => '2027-01-01T00:00:00.000Z',
    sleep: async () => {},
  };
  const rec = new TapeRecorderSession({ transport: 'stdio', clock });
  const t0 = performance.now();
  for (let i = 0; i < 100; i++) {
    rec.onClientMessage({
      jsonrpc: '2.0',
      id: i,
      method: 'tools/call',
      params: { name: 'stream' },
    });
  }
  for (let n = 0; n < 5_000; n++) {
    rec.onServerMessage({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progress: n },
    });
  }
  for (let i = 0; i < 100; i++) {
    rec.onServerMessage({ jsonrpc: '2.0', id: i, result: { ok: true } });
  }
  const tape = rec.finalize(crypto, new TextEncoder().encode('bench'), { enabled: false });
  const t1 = performance.now();

  const dir = mkdtempSync(join(tmpdir(), 'reelmcp-bench-'));
  try {
    const out = join(dir, 'bench.mcp-tape.json');
    await new AtomicTapeStore().writeTapeAtomic(out, tape, new AbortController().signal);
    const t2 = performance.now();
    console.log(
      `  5,000 notifications + 100 reqs | record ${(t1 - t0).toFixed(2)} ms | atomic pretty write ${(t2 - t1).toFixed(2)} ms`,
    );
    checkBudget('5k notifications record', t1 - t0, 200, 'ms');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function benchStudioBundle() {
  console.log('\n=== Suite 6: CLI Studio Bundle Size & Zero-Zod Guard ===');
  const assetsDir = join(REPO_ROOT, 'apps/cli/dist/studio-ui/assets');
  const jsFiles = readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
  let rawBytes = 0;
  let gzBytes = 0;
  let zodHits = 0;
  for (const file of jsFiles) {
    const buf = readFileSync(join(assetsDir, file));
    rawBytes += buf.byteLength;
    gzBytes += gzipSync(buf).byteLength;
    if (/zod/i.test(buf.toString('utf8'))) zodHits += 1;
  }
  const rawKb = rawBytes / 1024;
  const gzKb = gzBytes / 1024;
  console.log(
    `  ${jsFiles.length} JS bundle(s) | ${rawKb.toFixed(2)} KB raw | ${gzKb.toFixed(2)} KB gzip | zodRefs=${zodHits}`,
  );
  checkBudget('CLI Studio gzip bundle', gzKb, 80, 'KB');
  if (assertBudgets && zodHits > 0) {
    failures.push(`CLI Studio bundle contains unexpected Zod references (${zodHits} file(s))`);
  }
}

console.log(
  `reelmcp benchmark suite — Node ${process.version} (${process.platform}-${process.arch})`,
);
benchSchemaDiff();
benchReplayIsolatedRss();
benchRedaction();
benchWireFramer();
await benchRecorderAndStore();
benchStudioBundle();

if (failures.length > 0) {
  console.error('\nBUDGET VIOLATIONS:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
if (assertBudgets) {
  console.log('\nALL PERFORMANCE & BUNDLE BUDGETS PASSED.');
}
