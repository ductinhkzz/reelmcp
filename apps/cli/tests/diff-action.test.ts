import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { McpTapeV1 } from '@ghost-alpha/reelmcp-contracts';
import { computeTapeDigest } from '@ghost-alpha/reelmcp-core';
import { AtomicTapeStore, NodeCryptoPrf } from '@ghost-alpha/reelmcp-transports';
import { runCli } from '../src/cli.js';

const CLI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ACTION_YML = resolve(CLI_DIR, '../../action.yml');
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'reelmcp-diff-'));
  tempDirs.push(dir);
  return dir;
}

async function runCaptured(args: readonly string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const chunks: Buffer[] = [];
  stdout.on('data', (c: Buffer) => chunks.push(c));
  const code = await runCli(args, { stdin: new PassThrough(), stdout, stderr });
  return { code, out: Buffer.concat(chunks).toString('utf8') };
}

function buildTape(required: readonly string[], extraOptional: boolean): McpTapeV1 {
  const crypto = new NodeCryptoPrf();
  const properties: Record<string, unknown> = {
    query: { type: 'string' },
    ...(extraOptional ? { locale: { type: 'string' } } : {}),
  };
  const session: McpTapeV1['session'] = {
    protocolVersion: '2025-11-25',
    transport: 'stdio',
    serverInfo: { name: 'diff-srv', version: '1.0.0' },
    capabilitiesSnapshot: {
      tools: [
        {
          name: 'search',
          inputSchema: { type: 'object', required: [...required], properties },
        },
      ],
      resources: [],
      prompts: [],
    },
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

describe('CLI diff & action.yml security', () => {
  it('exits 0 on non-breaking diff and 3 on breaking diff across formats', async () => {
    const dir = await makeTempDir();
    const store = new AtomicTapeStore();
    const ac = new AbortController();
    const basePath = join(dir, 'base.json');
    const safePath = join(dir, 'safe.json');
    const breakPath = join(dir, 'break.json');

    await store.writeTapeAtomic(basePath, buildTape(['query'], false), ac.signal);
    await store.writeTapeAtomic(safePath, buildTape(['query'], true), ac.signal);
    await store.writeTapeAtomic(breakPath, buildTape(['query', 'locale'], true), ac.signal);

    const safeRes = await runCaptured(['diff', '--base', basePath, '--candidate', safePath]);
    expect(safeRes.code).toBe(0);
    expect(safeRes.out).toContain('PASS: 0 breaking');

    const breakJson = await runCaptured([
      'diff',
      '--base',
      basePath,
      '--candidate',
      breakPath,
      '--format',
      'json',
    ]);
    expect(breakJson.code).toBe(3);
    expect((JSON.parse(breakJson.out) as { hasBreaking: boolean }).hasBreaking).toBe(true);

    const breakMd = await runCaptured([
      'diff',
      '--base',
      basePath,
      '--candidate',
      breakPath,
      '--format',
      'markdown',
      '--no-fail-on-breaking',
    ]);
    expect(breakMd.code).toBe(0);
    expect(breakMd.out).toContain('BREAKING');
  });

  it('enforces injection-safe composite GitHub Action manifest invariants', () => {
    const content = readFileSync(ACTION_YML, 'utf8');
    expect(content).toContain("using: 'composite'");
    const runIdx = content.indexOf('run: |');
    expect(runIdx).toBeGreaterThan(-1);
    const runBlock = content.slice(runIdx);
    expect(runBlock).not.toContain('${{');
    expect(content).toContain('node --input-type=module -e');
    expect(content).toContain('new Map([');
    expect(content).toContain('EOF_${randomBytes(16).toString("hex")}');
    expect(content).toContain('spawnSync(npxCmd');
    expect(content).toContain('REELMCP_CANARIES: canariesEnv');
  });
});
