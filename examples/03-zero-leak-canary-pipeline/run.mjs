#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '../..');
const CLI = join(REPO_ROOT, 'apps/cli/dist/cli.js');
const MOCK_SERVER = join(DEMO_DIR, 'mock-crm-mcp.mjs');

const stripeCanary = ['sk', 'live', 'DemoCrmStripe0123456789abcdef'].join('_');
const dsnCanary = ['postgres', '://crm:DemoPass@db.internal:5432/crm'].join('');
const emailCanary = 'customer.vip@acme.example';
const secretEnv = { ...process.env, REELMCP_SECRET: 'demo-zero-leak-hmac-key' };

const dir = mkdtempSync(join(tmpdir(), 'reelmcp-demo-03-'));
try {
  const tapePath = join(dir, 'crm.mcp-tape.json');
  const tamperedPath = join(dir, 'crm-tampered.mcp-tape.json');

  const inputPayload =
    [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'lookup_customer', arguments: { email: emailCanary } },
      }),
    ].join('\n') + '\n';

  console.log('\n=== Demo 3: Zero-Leak Canary Pipeline & Offline Round-Trip Replay ===');

  const rec = spawnSync(
    process.execPath,
    [CLI, 'record', '--out', tapePath, '--zero-telemetry', '--', process.execPath, MOCK_SERVER],
    { input: inputPayload, encoding: 'utf8', env: secretEnv },
  );
  if (rec.status !== 0) throw new Error(`record failed: ${rec.stderr}`);
  const mode = (statSync(tapePath).mode & 0o777).toString(8);
  console.log(`  [record] ${rec.stderr.trim()} (mode=0o${mode})`);

  const ver = spawnSync(process.execPath, [CLI, 'verify', '--tape', tapePath, '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      REELMCP_CANARIES: [stripeCanary, dsnCanary, emailCanary].join('\n'),
    },
  });
  const verJson = JSON.parse(ver.stdout);
  console.log(
    `  [verify] exit=${ver.status} passed=${verJson.passed} residual=${verJson.residualSecretCount} canaries=${verJson.canaryLeakCount}`,
  );
  if (ver.status !== 0 || !verJson.passed) process.exit(1);

  // Offline round-trip replay using the redacted tape with server completely stopped!
  const replay = spawnSync(
    process.execPath,
    [CLI, 'replay', '--tape', tapePath, '--transport', 'stdio'],
    {
      input: `${JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'lookup_customer', arguments: { email: emailCanary } },
      })}\n`,
      encoding: 'utf8',
      env: secretEnv,
    },
  );
  if (replay.status !== 0 || !replay.stdout.includes('"id":99')) {
    throw new Error(`offline round-trip replay failed: ${replay.stdout} ${replay.stderr}`);
  }
  console.log(
    '  [replay] offline round-trip matched redacted email call -> id:99 OK (server stopped)',
  );

  // Tamper copy by injecting base64-encoded canary -> verify MUST exit 2!
  const tampered = JSON.parse(readFileSync(tapePath, 'utf8'));
  tampered.session.entries.push({
    kind: 'notification',
    seq: 99,
    direction: 'server->client',
    method: 'notifications/message',
    params: { debug: Buffer.from(stripeCanary, 'utf8').toString('base64') },
  });
  writeFileSync(tamperedPath, JSON.stringify(tampered), 'utf8');

  const badVer = spawnSync(
    process.execPath,
    [CLI, 'verify', '--tape', tamperedPath, '--canary', stripeCanary],
    { encoding: 'utf8' },
  );
  console.log(`  [tamper] exit=${badVer.status} (CAUGHT base64 canary + digest mismatch)`);
  if (badVer.status !== 2) process.exit(1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
