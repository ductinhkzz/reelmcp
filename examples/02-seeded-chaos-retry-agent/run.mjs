#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeMatchKey, computeTapeDigest } from '../../packages/core/dist/index.js';
import { AtomicTapeStore, NodeCryptoPrf } from '../../packages/transports/dist/index.js';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '../..');
const CLI = join(REPO_ROOT, 'apps/cli/dist/cli.js');
const CHAOS_FILE = join(DEMO_DIR, 'chaos.json');
const crypto = new NodeCryptoPrf();

function buildTape() {
  const mkExchange = (seq, toolName, args, result) => {
    const params = { name: toolName, arguments: args };
    return {
      kind: 'exchange',
      seq,
      direction: 'client->server',
      method: 'tools/call',
      toolName,
      matchKey: computeMatchKey('tools/call', params),
      request: { params },
      response: { status: 'result', result },
      emittedNotifications: [],
    };
  };
  const session = {
    protocolVersion: '2025-11-25',
    transport: 'streamable-http',
    serverInfo: { name: 'payments-mcp', version: '1.0.0' },
    capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
    redaction: { enabled: false, policyVersion: '1', mode: 'hmac-sha256', redactedCount: 0 },
    entries: [
      mkExchange(0, 'billing_create_invoice', { amount: 4900 }, { invoice_id: 'inv_100' }),
      mkExchange(1, 'billing_lookup_customer', { id: 'cus_1' }, { tier: 'enterprise' }),
      mkExchange(2, 'billing_refund_invoice', { invoice_id: 'inv_100' }, { refunded: true }),
    ],
  };
  return {
    schemaVersion: '1.0',
    digest: computeTapeDigest(session, crypto),
    session,
    telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 0, entryTimings: {} },
  };
}

async function startReplayServer(tapePath) {
  const child = spawn(
    process.execPath,
    [
      CLI,
      'replay',
      '--tape',
      tapePath,
      '--transport',
      'http',
      '--port',
      '0',
      '--exhaustion',
      'repeat-last',
      '--chaos-config',
      CHAOS_FILE,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );

  const url = await new Promise((resolveUrl, reject) => {
    let stderr = '';
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for replay server: ${stderr}`)),
      5_000,
    );
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      const m = /http:\/\/127\.0\.0\.1:\d+\/mcp/.exec(stderr);
      if (m) {
        clearTimeout(timer);
        resolveUrl(m[0]);
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Replay server exited early (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
        ),
      );
    });
  });
  return { child, url };
}

async function stopReplayServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolveExit) => {
    child.once('close', () => resolveExit());
    child.kill('SIGTERM');
  });
}

async function callTool(url, name, args) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  if (res.status !== 200) {
    throw new Error(`HTTP ${res.status}`);
  }
  const text = await res.text();
  const json = JSON.parse(text);
  if (json.result?.isError) {
    throw new Error(`ToolError: ${json.result.content?.[0]?.text ?? 'error'}`);
  }
  return json.result;
}

const calls = [
  ['billing_create_invoice', { amount: 4900 }],
  ['billing_lookup_customer', { id: 'cus_1' }],
  ['billing_refund_invoice', { invoice_id: 'inv_100' }],
];

const dir = mkdtempSync(join(tmpdir(), 'reelmcp-demo-02-'));
try {
  const tapePath = join(dir, 'payments.mcp-tape.json');
  await new AtomicTapeStore().writeTapeAtomic(tapePath, buildTape(), new AbortController().signal);

  console.log('\n=== Demo 2: Seeded Chaos Retry Agent (seed="ci-payments-42") ===');

  const s1 = await startReplayServer(tapePath);
  try {
    let naiveFailures = 0;
    for (const [name, args] of calls) {
      try {
        await callTool(s1.url, name, args);
      } catch (err) {
        naiveFailures += 1;
        console.log(
          `  [Naive Agent]     ${name} -> FAIL (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }
    if (naiveFailures !== 3) throw new Error(`Expected 3 naive failures, got ${naiveFailures}`);
  } finally {
    await stopReplayServer(s1.child);
  }

  const s2 = await startReplayServer(tapePath);
  try {
    let recovered = 0;
    for (const [name, args] of calls) {
      try {
        await callTool(s2.url, name, args);
        throw new Error('Expected deterministic chaos fault on attempt #1');
      } catch (firstErr) {
        const res = await callTool(s2.url, name, args);
        recovered += 1;
        console.log(
          `  [Resilient Agent] ${name} -> RETRY OK (after ${firstErr instanceof Error ? firstErr.message : String(firstErr)}) => ${JSON.stringify(res)}`,
        );
      }
    }
    if (recovered !== 3) throw new Error('Expected 3/3 recovered');
    console.log('\nPASS: 3/3 tools recovered cleanly under identical deterministic chaos seed.');
  } finally {
    await stopReplayServer(s2.child);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
