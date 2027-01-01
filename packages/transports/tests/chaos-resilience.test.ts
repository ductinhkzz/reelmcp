import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { ChaosFault, McpTapeV1 } from '@ghost-alpha/reelmcp-contracts';
import { computeMatchKey, computeTapeDigest } from '@ghost-alpha/reelmcp-core';
import { NodeCryptoPrf, serveStdioReplay, startHttpReplayServer } from '../src/index.js';

function makeBaselineTape(): McpTapeV1 {
  const crypto = new NodeCryptoPrf();
  const params = { name: 'billing_charge', arguments: { amount: 100 } };
  const session = {
    protocolVersion: '2025-11-25',
    transport: 'streamable-http' as const,
    serverInfo: { name: 'billing', version: '1.0.0' },
    capabilitiesSnapshot: {
      tools: [{ name: 'billing_charge', inputSchema: { type: 'object' } }],
      resources: [],
      prompts: [],
    },
    redaction: {
      enabled: false,
      policyVersion: '1' as const,
      mode: 'hmac-sha256' as const,
      redactedCount: 0,
    },
    entries: [
      {
        kind: 'exchange' as const,
        seq: 0,
        direction: 'client->server' as const,
        method: 'tools/call',
        toolName: 'billing_charge',
        matchKey: computeMatchKey('tools/call', params),
        request: { params },
        response: { status: 'result' as const, result: { ok: true, id: 'ch_1' } },
        emittedNotifications: [],
      },
    ],
  };
  return {
    schemaVersion: '1.0',
    digest: computeTapeDigest(session, crypto),
    session,
    telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 0, entryTimings: {} },
  };
}

describe('Tier 4 real-transport 7-fault chaos resilience & agent retry loop', () => {
  const allFaults: readonly ChaosFault[] = [
    { kind: 'latency_spike', minMs: 30, maxMs: 40 },
    { kind: 'timeout_hang', hangMs: 120 },
    { kind: 'http_status', status: 429, retryAfterSec: 1, message: 'Rate limited' },
    { kind: 'jsonrpc_error', code: -32099, message: 'Injected RPC error' },
    { kind: 'tool_error', message: 'Ledger unavailable' },
    { kind: 'malformed_frame', payload: '{"broken":' },
    { kind: 'stream_truncate', emitCount: 2 },
  ];

  for (const fault of allFaults) {
    it(`HTTP replay injects ${fault.kind} faithfully`, async () => {
      const server = await startHttpReplayServer({
        tape: makeBaselineTape(),
        replayOptions: {
          exhaustionPolicy: 'repeat-last',
          chaos: {
            seed: 'chaos-7',
            rules: [
              {
                method: 'tools/call',
                toolPattern: 'billing_*',
                callIndices: [0],
                fault,
              },
            ],
          },
        },
      });
      try {
        const body = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'billing_charge', arguments: { amount: 100 } },
        });
        const t0 = performance.now();
        if (fault.kind === 'timeout_hang') {
          await expect(
            fetch(server.url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body,
              signal: AbortSignal.timeout(60),
            }),
          ).rejects.toThrow();
        } else if (fault.kind === 'stream_truncate') {
          await expect(
            fetch(server.url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
              body,
            }).then((r) => r.text()),
          ).rejects.toThrow();
        } else {
          const res = await fetch(server.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
          });
          if (fault.kind === 'latency_spike') {
            expect(performance.now() - t0).toBeGreaterThanOrEqual(20);
            expect(((await res.json()) as { result?: { ok?: boolean } }).result?.ok).toBe(true);
          } else if (fault.kind === 'http_status') {
            expect(res.status).toBe(429);
            expect(res.headers.get('retry-after')).toBe('1');
          } else if (fault.kind === 'jsonrpc_error') {
            const json = (await res.json()) as { error?: { code?: number } };
            expect(json.error?.code).toBe(-32099);
          } else if (fault.kind === 'tool_error') {
            const json = (await res.json()) as { result?: { isError?: boolean } };
            expect(json.result?.isError).toBe(true);
          } else if (fault.kind === 'malformed_frame') {
            expect(await res.text()).toBe('{"broken":');
          }
        }
        expect(server.getStats().chaosInjectedCount).toBe(1);
      } finally {
        await server.close();
      }
    });

    it(`Stdio replay injects ${fault.kind} faithfully`, async () => {
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: Buffer[] = [];
      output.on('data', (c: Buffer) => chunks.push(c));
      const controller = new AbortController();

      const replayPromise = serveStdioReplay({
        tape: makeBaselineTape(),
        input,
        output,
        signal: controller.signal,
        replayOptions: {
          exhaustionPolicy: 'repeat-last',
          chaos: {
            seed: 'chaos-stdio',
            rules: [
              {
                method: 'tools/call',
                toolPattern: 'billing_*',
                callIndices: [0],
                fault,
              },
            ],
          },
        },
      });

      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'billing_charge', arguments: { amount: 100 } },
        })}\n`,
      );

      if (fault.kind === 'timeout_hang') {
        await new Promise((r) => setTimeout(r, 40));
        controller.abort();
      } else if (fault.kind === 'stream_truncate') {
        // stream_truncate closes output cleanly after emitting exact emitCount notifications
      } else {
        input.end();
      }
      const stats = await replayPromise;
      const text = Buffer.concat(chunks).toString('utf8');
      expect(stats.chaosInjectedCount).toBe(1);

      if (fault.kind === 'stream_truncate') {
        const lines = text.trim().split('\n').filter(Boolean);
        expect(lines).toHaveLength(2);
      } else if (fault.kind === 'malformed_frame') {
        expect(text).toContain('{"broken":');
      } else if (fault.kind === 'http_status') {
        expect(text).toContain('-32429');
      } else if (fault.kind === 'jsonrpc_error') {
        expect(text).toContain('-32099');
      } else if (fault.kind === 'tool_error') {
        expect(text).toContain('"isError":true');
      } else if (fault.kind === 'latency_spike') {
        expect(text).toContain('"ok":true');
      }
    });
  }

  it('recovers via Resilient AI Agent retry policy where Naive Agent fails deterministically', async () => {
    const server = await startHttpReplayServer({
      tape: makeBaselineTape(),
      replayOptions: {
        exhaustionPolicy: 'repeat-last',
        chaos: {
          seed: 'ci-retry-42',
          rules: [
            {
              method: 'tools/call',
              toolPattern: 'billing_charge',
              callIndices: [0],
              fault: { kind: 'http_status', status: 429, retryAfterSec: 0 },
            },
          ],
        },
      },
    });
    try {
      const invoke = () =>
        fetch(server.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'billing_charge', arguments: { amount: 100 } },
          }),
        });

      // Naive agent fails on first 429.
      const naiveRes = await invoke();
      expect(naiveRes.status).toBe(429);

      // Resilient agent retries cleanly on call #1 and succeeds.
      const retryRes = await invoke();
      expect(retryRes.status).toBe(200);
      expect(((await retryRes.json()) as { result?: { ok?: boolean } }).result?.ok).toBe(true);
      expect(server.getStats().chaosInjectedCount).toBe(1);
    } finally {
      await server.close();
    }
  });
});
