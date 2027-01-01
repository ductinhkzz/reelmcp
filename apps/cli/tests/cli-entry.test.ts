import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { asMatchKey, type McpTapeV1 } from '@ghost-alpha/mcp-replay-contracts';
import { computeTapeDigest } from '@ghost-alpha/mcp-replay-core';
import { AtomicTapeStore, NodeCryptoPrf } from '@ghost-alpha/mcp-replay-transports';
import { runCli } from '../src/cli.js';

const CLI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_DIST = join(CLI_DIR, 'dist/cli.js');
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-replay-cli-'));
  tempDirs.push(dir);
  return dir;
}

async function runCaptured(args: readonly string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outBuf: Buffer[] = [];
  stdout.on('data', (c: Buffer) => outBuf.push(c));
  const code = await runCli(args, { stdin: new PassThrough(), stdout, stderr });
  return { code, out: Buffer.concat(outBuf).toString('utf8') };
}

describe('CLI entrypoint & commands', () => {
  it('executes cleanly through a symlink and matches package.json version', async () => {
    const dir = await makeTempDir();
    const binLink = join(dir, 'mcp-replay');
    await symlink(CLI_DIST, binLink);

    const pkgJson = JSON.parse(await readFile(join(CLI_DIR, 'package.json'), 'utf8')) as {
      version: string;
    };
    const stdout = execFileSync(process.execPath, [binLink, '--version'], { encoding: 'utf8' });
    expect(stdout.trim()).toBe(pkgJson.version);

    const help = execFileSync(process.execPath, [binLink, '--help'], { encoding: 'utf8' });
    expect(help).toContain('mcp-replay verify');
  });

  it('returns exit 0 for clean tape and exit 2 on canary leak via verify command', async () => {
    const dir = await makeTempDir();
    const tapePath = join(dir, 'sample.mcp-tape.json');
    const crypto = new NodeCryptoPrf();
    const canary = 'super-canary-token-xyz';

    const session: McpTapeV1['session'] = {
      protocolVersion: '2025-11-25',
      transport: 'stdio',
      serverInfo: { name: 'cli-test', version: '1.0.0' },
      capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
      redaction: { enabled: true, policyVersion: '1', mode: 'hmac-sha256', redactedCount: 0 },
      entries: [
        {
          kind: 'exchange',
          seq: 0,
          direction: 'client->server',
          method: 'tools/call',
          toolName: 'echo',
          matchKey: asMatchKey('{"method":"tools/call","params":{"name":"echo"}}'),
          request: { params: { name: 'echo' } },
          response: { status: 'result', result: { note: `leaked ${canary}` } },
          emittedNotifications: [],
        },
      ],
    };

    const tape: McpTapeV1 = {
      schemaVersion: '1.0',
      digest: computeTapeDigest(session, crypto),
      session,
      telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 1, entryTimings: {} },
    };
    await new AtomicTapeStore().writeTapeAtomic(tapePath, tape, new AbortController().signal);

    const cleanRes = await runCaptured(['verify', '--tape', tapePath, '--json']);
    expect(cleanRes.code).toBe(0);
    expect(JSON.parse(cleanRes.out).passed).toBe(true);

    const leakRes = await runCaptured(['verify', '--tape', tapePath, '--canary', canary, '--json']);
    expect(leakRes.code).toBe(2);
    expect(JSON.parse(leakRes.out).canaryLeakCount).toBe(1);
  });
});
