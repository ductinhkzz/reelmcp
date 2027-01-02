import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

function buildTape(
  required: readonly string[],
  extraOptional: boolean,
  description = 'search',
): McpTapeV1 {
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
          description,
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

    const bloatedPath = join(dir, 'bloated.json');
    await store.writeTapeAtomic(
      bloatedPath,
      buildTape(['query'], false, 'b'.repeat(800)),
      ac.signal,
    );

    const toolDeltaPass = await runCaptured([
      'diff',
      '--base',
      basePath,
      '--candidate',
      bloatedPath,
      '--max-tool-token-delta',
      '500',
    ]);
    expect(toolDeltaPass.code).toBe(0);

    const toolDeltaFail = await runCaptured([
      'diff',
      '--base',
      basePath,
      '--candidate',
      bloatedPath,
      '--max-tool-token-delta',
      '50',
      '--format',
      'json',
    ]);
    expect(toolDeltaFail.code).toBe(3);
    expect(toolDeltaFail.out).toContain('TOOL_TOKEN_DELTA_EXCEEDED');

    const toolCapFail = await runCaptured([
      'diff',
      '--base',
      basePath,
      '--candidate',
      bloatedPath,
      '--max-tool-tokens',
      '100',
      '--format',
      'json',
    ]);
    expect(toolCapFail.code).toBe(3);
    expect(toolCapFail.out).toContain('TOOL_TOKEN_BUDGET_EXCEEDED');
  });

  it('enforces injection-safe composite GitHub Action manifest invariants and executes cleanly', async () => {
    const content = readFileSync(ACTION_YML, 'utf8');
    expect(content).toContain("using: 'composite'");
    const descMatch = /^description:\s*'([^']+)'$/m.exec(content);
    expect(descMatch).not.toBeNull();
    expect((descMatch?.[1] ?? '').length).toBeLessThanOrEqual(125);
    expect(content).toContain('branding:');
    expect(content).toContain("icon: 'shield'");
    expect(content).toContain("color: 'green'");
    const runIdx = content.indexOf('run: |');
    expect(runIdx).toBeGreaterThan(-1);
    const runBlock = content.slice(runIdx);
    expect(runBlock).not.toContain('${{');
    expect(content).toContain('node --input-type=module -e');
    expect(content).toContain('new Map([');
    expect(content).toContain('EOF_${randomBytes(16).toString("hex")}');
    expect(content).toContain('runNpx(');
    expect(content).toContain('REELMCP_CANARIES: canariesEnv');

    const dir = await makeTempDir();
    const fakeBin = join(dir, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    const shimPath = join(fakeBin, process.platform === 'win32' ? 'npx.cmd' : 'npx');
    const shimScript = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('verify')) {
  const hasLeadingDash = (process.env.REELMCP_CANARIES || '').includes('-dash-canary');
  console.log(JSON.stringify({ passed: !hasLeadingDash, actualDigest: '${'a'.repeat(64)}', canaryLeakCount: hasLeadingDash ? 1 : 0, residualSecretCount: 0 }));
  process.exit(hasLeadingDash ? 2 : 0);
}
if (args.includes('diff')) {
  const hasPerToolFlags =
    args.includes('--max-tool-token-delta') &&
    args.includes('150') &&
    args.includes('--max-tool-tokens') &&
    args.includes('900');
  if (args.includes('markdown')) {
    console.log('### MCP Schema Diff: **PASS**');
  } else {
    console.log(JSON.stringify({ hasBreaking: !hasPerToolFlags, breakingCount: hasPerToolFlags ? 0 : 1 }));
  }
  process.exit(0);
}
`;
    writeFileSync(shimPath, shimScript, 'utf8');
    chmodSync(shimPath, 0o755);

    const scriptMatch = /node --input-type=module -e '([\s\S]+)'\s*$/.exec(content);
    expect(scriptMatch).not.toBeNull();
    const inlineCode = scriptMatch?.[1] ?? '';
    const ghOut = join(dir, 'gh_out.txt');
    const ghSum = join(dir, 'gh_sum.md');
    writeFileSync(ghOut, '', 'utf8');
    writeFileSync(ghSum, '', 'utf8');

    const okRun = spawnSync(process.execPath, ['--input-type=module', '-e', inlineCode], {
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env['PATH'] ?? ''}`,
        INPUT_VERSION: '0.1.0',
        INPUT_COMMAND: 'verify-and-diff',
        INPUT_TAPE: join(dir, 't.json'),
        INPUT_BASE_TAPE: join(dir, 'b.json'),
        INPUT_MAX_TOOL_TOKEN_DELTA: '150',
        INPUT_MAX_TOOL_TOKENS: '900',
        INPUT_CANARIES: 'safe-canary',
        GITHUB_OUTPUT: ghOut,
        GITHUB_STEP_SUMMARY: ghSum,
      },
      encoding: 'utf8',
    });
    expect(okRun.status).toBe(0);
    expect(readFileSync(ghSum, 'utf8')).toContain('PASS');

    const badToolDelta = spawnSync(process.execPath, ['--input-type=module', '-e', inlineCode], {
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env['PATH'] ?? ''}`,
        INPUT_VERSION: '0.1.0',
        INPUT_COMMAND: 'diff',
        INPUT_TAPE: join(dir, 't.json'),
        INPUT_BASE_TAPE: join(dir, 'b.json'),
        INPUT_MAX_TOOL_TOKEN_DELTA: '100;id',
      },
      encoding: 'utf8',
    });
    expect(badToolDelta.status).not.toBe(0);

    const badToolCap = spawnSync(process.execPath, ['--input-type=module', '-e', inlineCode], {
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env['PATH'] ?? ''}`,
        INPUT_VERSION: '0.1.0',
        INPUT_COMMAND: 'diff',
        INPUT_TAPE: join(dir, 't.json'),
        INPUT_BASE_TAPE: join(dir, 'b.json'),
        INPUT_MAX_TOOL_TOKENS: '900;id',
      },
      encoding: 'utf8',
    });
    expect(badToolCap.status).not.toBe(0);

    const dashRun = spawnSync(process.execPath, ['--input-type=module', '-e', inlineCode], {
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env['PATH'] ?? ''}`,
        INPUT_VERSION: '0.1.0',
        INPUT_COMMAND: 'verify',
        INPUT_TAPE: join(dir, 't.json'),
        INPUT_CANARIES: '-dash-canary',
        GITHUB_OUTPUT: ghOut,
      },
      encoding: 'utf8',
    });
    expect(dashRun.status).toBe(2);

    const badVer = spawnSync(process.execPath, ['--input-type=module', '-e', inlineCode], {
      env: { ...process.env, INPUT_VERSION: '0.1.0;id', INPUT_COMMAND: 'verify', INPUT_TAPE: 'x' },
      encoding: 'utf8',
    });
    expect(badVer.status).not.toBe(0);
  });
});
