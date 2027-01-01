import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { asMatchKey, type McpTapeV1 } from '@ghost-alpha/reelmcp-contracts';
import { computeTapeDigest, verifyTape } from '@ghost-alpha/reelmcp-core';
import { AtomicTapeStore, NodeCryptoPrf, SystemClock, TapeStoreError } from '../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'reelmcp-store-'));
  tempDirs.push(dir);
  return dir;
}

describe('transports adapters', () => {
  it('computes known SHA-256 and HMAC-SHA256 vectors via NodeCryptoPrf', () => {
    const crypto = new NodeCryptoPrf();
    const enc = new TextEncoder();
    expect(crypto.sha256Hex(enc.encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const mac = crypto.hmacSha256(enc.encode('key'), enc.encode('value'));
    const macHex = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
    expect(macHex).toBe('90fbfcf15e74a36b89dbdb2a721d9aecffdfdddc5c83e27f7592594f71932481');
  });

  it('writes tapes atomically with 0o600 permissions and reads them back cleanly', async () => {
    const dir = await makeTempDir();
    const tapePath = join(dir, 'nested', 'session.mcp-tape.json');
    const crypto = new NodeCryptoPrf();
    const store = new AtomicTapeStore();
    const ac = new AbortController();

    const session: McpTapeV1['session'] = {
      protocolVersion: '2025-11-25',
      transport: 'stdio',
      serverInfo: { name: 'demo', version: '1.0.0' },
      capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
      redaction: { enabled: true, policyVersion: '1', mode: 'hmac-sha256', redactedCount: 0 },
      entries: [
        {
          kind: 'exchange',
          seq: 0,
          direction: 'client->server',
          method: 'ping',
          matchKey: asMatchKey('{"method":"ping","params":null}'),
          request: {},
          response: { status: 'result', result: {} },
          emittedNotifications: [],
        },
      ],
    };

    const tape: McpTapeV1 = {
      schemaVersion: '1.0',
      digest: computeTapeDigest(session, crypto),
      session,
      telemetry: {
        recordedAt: '2027-01-01T00:00:00.000Z',
        totalDurationMs: 5,
        entryTimings: {},
      },
    };

    await store.writeTapeAtomic(tapePath, tape, ac.signal);

    const fileStats = await stat(tapePath);
    expect(fileStats.mode & 0o777).toBe(0o600);

    const siblings = await readdir(join(dir, 'nested'));
    expect(siblings).toEqual(['session.mcp-tape.json']);

    const reloaded = await store.readTape(tapePath, ac.signal);
    expect(verifyTape(reloaded, crypto).passed).toBe(true);
  });

  it('throws TapeStoreError on invalid JSON, invalid tape schema, and aborted signal', async () => {
    const dir = await makeTempDir();
    const store = new AtomicTapeStore();
    const badJsonPath = join(dir, 'bad.json');
    await writeFile(badJsonPath, '{not json', 'utf8');

    await expect(store.readTape(badJsonPath, new AbortController().signal)).rejects.toThrow(
      TapeStoreError,
    );

    const badTapePath = join(dir, 'bad-tape.json');
    await writeFile(badTapePath, JSON.stringify({ schemaVersion: '9.9' }), 'utf8');
    await expect(store.readTape(badTapePath, new AbortController().signal)).rejects.toThrow(
      TapeStoreError,
    );

    const aborted = new AbortController();
    aborted.abort();
    await expect(store.readTape(badJsonPath, aborted.signal)).rejects.toThrow(TapeStoreError);
  });

  it('never follows pre-existing target symlinks on writeTapeAtomic and enforces maxTapeBytes', async () => {
    const dir = await makeTempDir();
    const victimPath = join(dir, 'victim.txt');
    const linkPath = join(dir, 'tape.mcp-tape.json');
    await writeFile(victimPath, 'KEEP_ME_SAFE', 'utf8');
    await symlink(victimPath, linkPath);

    const crypto = new NodeCryptoPrf();
    const session: McpTapeV1['session'] = {
      protocolVersion: '2025-11-25',
      transport: 'stdio',
      serverInfo: { name: 'sym', version: '1.0.0' },
      capabilitiesSnapshot: { tools: [], resources: [], prompts: [] },
      redaction: { enabled: false, policyVersion: '1', mode: 'hmac-sha256', redactedCount: 0 },
      entries: [],
    };
    const tape: McpTapeV1 = {
      schemaVersion: '1.0',
      digest: computeTapeDigest(session, crypto),
      session,
      telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 0, entryTimings: {} },
    };

    await new AtomicTapeStore().writeTapeAtomic(linkPath, tape, new AbortController().signal);
    expect(await readFile(victimPath, 'utf8')).toBe('KEEP_ME_SAFE');
    expect((await stat(linkPath)).mode & 0o777).toBe(0o600);

    const tinyStore = new AtomicTapeStore({ maxTapeBytes: 16 });
    await expect(tinyStore.readTape(linkPath, new AbortController().signal)).rejects.toThrow(
      /maxTapeBytes/i,
    );
  });

  it('supports abortable sleep in SystemClock', async () => {
    const clock = new SystemClock();
    expect(clock.nowMs()).toBeGreaterThan(0);
    expect(clock.isoNow()).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    await clock.sleep(5, new AbortController().signal);

    const ac = new AbortController();
    const sleepPromise = clock.sleep(5_000, ac.signal);
    ac.abort();
    await expect(sleepPromise).rejects.toThrow();
  });
});
