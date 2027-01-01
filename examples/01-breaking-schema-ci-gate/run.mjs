#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeTapeDigest } from '../../packages/core/dist/index.js';
import { AtomicTapeStore, NodeCryptoPrf } from '../../packages/transports/dist/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = join(REPO_ROOT, 'apps/cli/dist/cli.js');
const crypto = new NodeCryptoPrf();
const store = new AtomicTapeStore();

function makeTape(version, tools) {
  const session = {
    protocolVersion: '2025-11-25',
    transport: 'stdio',
    serverInfo: { name: 'payments-mcp', version },
    capabilitiesSnapshot: { tools, resources: [], prompts: [] },
    redaction: { enabled: true, policyVersion: '1', mode: 'hmac-sha256', redactedCount: 0 },
    entries: [],
  };
  return {
    schemaVersion: '1.0',
    digest: computeTapeDigest(session, crypto),
    session,
    telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 0, entryTimings: {} },
  };
}

const dir = mkdtempSync(join(tmpdir(), 'reelmcp-demo-01-'));
try {
  const baseTools = [
    {
      name: 'billing_create_invoice',
      description: 'Create customer invoice',
      annotations: { readOnlyHint: false },
      inputSchema: {
        type: 'object',
        required: ['customer_id', 'amount_cents'],
        properties: {
          customer_id: { type: 'string', minLength: 3 },
          amount_cents: { type: 'integer', minimum: 50 },
          tree: { $ref: '#/$defs/InvoiceNode' },
        },
        $defs: {
          InvoiceNode: {
            type: 'object',
            properties: {
              sku: { type: 'string' },
              children: { type: 'array', items: { $ref: '#/$defs/InvoiceNode' } },
            },
          },
        },
      },
      outputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['draft', 'paid'] },
          total_cents: { type: 'integer', minimum: 0 },
        },
      },
    },
    {
      name: 'billing_lookup_customer',
      description: 'Read-only customer profile lookup',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        required: ['email'],
        properties: { email: { type: 'string' } },
      },
    },
  ];

  const safeTools = [
    baseTools[0],
    {
      ...baseTools[1],
      inputSchema: {
        type: 'object',
        required: ['email'],
        properties: { email: { type: 'string' }, include_balance: { type: 'boolean' } },
      },
    },
  ];

  const breakingTools = [
    {
      ...baseTools[0],
      inputSchema: {
        type: 'object',
        required: ['customer_id', 'amount_cents', 'idempotency_key'],
        properties: {
          customer_id: { type: 'string', minLength: 3 },
          amount_cents: { type: 'integer', minimum: 100 },
          idempotency_key: { type: 'string', minLength: 8 },
          tree: { $ref: '#/$defs/InvoiceNode' },
        },
        $defs: baseTools[0].inputSchema.$defs,
      },
      outputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['draft', 'paid', 'pending_review'] },
          total_cents: { type: 'number' },
        },
      },
    },
    { ...baseTools[1], annotations: {} },
  ];

  const ac = new AbortController().signal;
  const v1 = join(dir, 'v1.0.mcp-tape.json');
  const v11 = join(dir, 'v1.1.mcp-tape.json');
  const v2 = join(dir, 'v2.0.mcp-tape.json');
  await store.writeTapeAtomic(v1, makeTape('1.0.0', baseTools), ac);
  await store.writeTapeAtomic(v11, makeTape('1.1.0', safeTools), ac);
  await store.writeTapeAtomic(v2, makeTape('2.0.0', breakingTools), ac);

  console.log('\n=== Demo 1: Breaking MCP Schema CI Gate (v1.0 -> v1.1 vs v2.0) ===');
  const safeRes = spawnSync(process.execPath, [CLI, 'diff', '--base', v1, '--candidate', v11], {
    encoding: 'utf8',
  });
  console.log(`\n[v1.0 -> v1.1] exit=${safeRes.status}\n${safeRes.stdout.trim()}`);
  if (safeRes.status !== 0) process.exit(1);

  const breakRes = spawnSync(
    process.execPath,
    [CLI, 'diff', '--base', v1, '--candidate', v2, '--format', 'markdown'],
    { encoding: 'utf8' },
  );
  console.log(`\n[v1.0 -> v2.0] exit=${breakRes.status} (CI BLOCKED)\n${breakRes.stdout.trim()}`);
  if (breakRes.status !== 3) process.exit(1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
