import type {
  ChaosConfig,
  ChaosFault,
  McpTapeV1,
  SchemaDiffReport,
  TapeSession,
  VerifyReport,
} from '@ghost-alpha/mcp-replay-contracts';
import {
  ChaosEngine,
  ReplayMatcher,
  computeMatchKey,
  computeTapeDigest,
  diffTapes,
  redactTapeSession,
  verifyTape,
} from '@ghost-alpha/mcp-replay-core';
import { BrowserCryptoPrf } from './browser-crypto';

export interface StudioSessionPayload {
  readonly tape: McpTapeV1;
  readonly baseTape: McpTapeV1 | null;
  readonly verifyReport: VerifyReport;
  readonly diffReport: SchemaDiffReport | null;
}

interface ChaosSimulationOutcome {
  readonly seq: number;
  readonly method: string;
  readonly toolName: string | null;
  readonly callIndex: number;
  readonly injected: boolean;
  readonly ruleId: string | null;
  readonly fault: ChaosFault | null;
  readonly resolvedLatencyMs: number | null;
}

export interface ChaosSimulationResponse {
  readonly seed: string;
  readonly outcomes: readonly ChaosSimulationOutcome[];
}

const DEMO_CRYPTO = new BrowserCryptoPrf();
const DEMO_KEY = new TextEncoder().encode('mcp-replay-browser-demo-key-v1');

function buildDemoPair(): { readonly baseTape: McpTapeV1; readonly tape: McpTapeV1 } {
  const baseSessionRaw: TapeSession = {
    protocolVersion: '2025-11-25',
    transport: 'streamable-http',
    serverInfo: { name: 'payments-mcp', version: '1.4.0' },
    capabilitiesSnapshot: {
      tools: [
        {
          name: 'billing_create_invoice',
          description: 'Creates a draft customer invoice with cyclic line-item tree',
          annotations: { readOnlyHint: false, destructiveHint: false },
          inputSchema: {
            type: 'object',
            required: ['customer_id', 'amount_cents'],
            properties: {
              customer_id: { type: 'string', minLength: 3 },
              amount_cents: { type: 'integer', minimum: 50, maximum: 1_000_000 },
              currency: { type: 'string', enum: ['USD', 'EUR', 'GBP'] },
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
              invoice_id: { type: 'string' },
              status: { type: 'string', enum: ['draft', 'paid'] },
              total_cents: { type: 'integer' },
            },
          },
        },
        {
          name: 'billing_lookup_customer',
          description: 'Read-only customer billing profile lookup',
          annotations: { readOnlyHint: true, destructiveHint: false },
          inputSchema: {
            type: 'object',
            required: ['email'],
            properties: { email: { type: 'string' } },
          },
        },
        {
          name: 'legacy_export_csv',
          description: 'Deprecated CSV export endpoint',
          inputSchema: { type: 'object' },
        },
      ],
      resources: [{ uri: 'billing://plans', name: 'Pricing Plans', mimeType: 'application/json' }],
      prompts: [
        {
          name: 'refund_review',
          description: 'Draft a customer refund review summary',
          arguments: [{ name: 'invoice_id', required: true }],
        },
      ],
    },
    redaction: { enabled: true, policyVersion: '1', mode: 'hmac-sha256', redactedCount: 0 },
    entries: [],
  };

  const candSessionRaw: TapeSession = {
    protocolVersion: '2025-11-25',
    transport: 'streamable-http',
    serverInfo: { name: 'payments-mcp', version: '2.0.0' },
    capabilitiesSnapshot: {
      tools: [
        {
          name: 'billing_create_invoice',
          description: 'Creates a customer invoice (v2 requires idempotency_key)',
          annotations: { readOnlyHint: false, destructiveHint: false },
          inputSchema: {
            type: 'object',
            required: ['customer_id', 'amount_cents', 'idempotency_key'],
            properties: {
              customer_id: { type: 'string', minLength: 3 },
              amount_cents: { type: 'integer', minimum: 100, maximum: 500_000 },
              idempotency_key: { type: 'string', minLength: 8 },
              currency: { type: 'string', enum: ['USD', 'EUR', 'GBP', 'JPY'] },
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
              invoice_id: { type: 'string' },
              status: { type: 'string', enum: ['draft', 'paid', 'pending_review'] },
              total_cents: { type: 'number' },
            },
          },
        },
        {
          name: 'billing_lookup_customer',
          description: 'Customer billing lookup (now logs audit events)',
          annotations: { readOnlyHint: false, destructiveHint: false },
          inputSchema: {
            type: 'object',
            required: ['email'],
            properties: { email: { type: 'string' }, include_balance: { type: 'boolean' } },
          },
        },
        {
          name: 'billing_refund_invoice',
          description: 'Issues a partial or full refund',
          annotations: { readOnlyHint: false, destructiveHint: true },
          inputSchema: {
            type: 'object',
            required: ['invoice_id'],
            properties: { invoice_id: { type: 'string' } },
          },
        },
      ],
      resources: [
        { uri: 'billing://plans', name: 'Pricing Plans', mimeType: 'application/json' },
        { uri: 'billing://audit-log', name: 'Audit Log', mimeType: 'application/x-ndjson' },
      ],
      prompts: [
        {
          name: 'refund_review',
          description: 'Draft a customer refund review summary',
          arguments: [
            { name: 'invoice_id', required: true },
            { name: 'reason', required: true },
          ],
        },
      ],
    },
    redaction: { enabled: true, policyVersion: '1', mode: 'hmac-sha256', redactedCount: 0 },
    entries: [
      {
        kind: 'exchange',
        seq: 0,
        direction: 'client->server',
        method: 'initialize',
        matchKey: computeMatchKey('initialize', {}),
        request: { params: {} },
        response: {
          status: 'result',
          result: {
            protocolVersion: '2025-11-25',
            serverInfo: { name: 'payments-mcp', version: '2.0.0' },
          },
        },
        emittedNotifications: [],
      },
      {
        kind: 'exchange',
        seq: 1,
        direction: 'client->server',
        method: 'tools/list',
        matchKey: computeMatchKey('tools/list', {}),
        request: { params: {} },
        response: {
          status: 'result',
          result: {
            toolCount: 3,
            tools: ['billing_create_invoice', 'billing_lookup_customer', 'billing_refund_invoice'],
          },
        },
        emittedNotifications: [],
      },
      {
        kind: 'exchange',
        seq: 2,
        direction: 'client->server',
        method: 'tools/call',
        toolName: 'billing_lookup_customer',
        matchKey: computeMatchKey('tools/call', {
          name: 'billing_lookup_customer',
          arguments: { email: 'alice.chen@acme.example' },
        }),
        request: {
          params: {
            name: 'billing_lookup_customer',
            arguments: { email: 'alice.chen@acme.example' },
            headers: { Authorization: 'Bearer tok_demo_stripe_998877665544' },
          },
        },
        response: {
          status: 'result',
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  customer_id: 'cus_01HV8DEMO',
                  email: 'alice.chen@acme.example',
                  dsn: 'postgres://billing:SuperDemoPass@db.internal:5432/payments',
                }),
              },
            ],
          },
        },
        emittedNotifications: [
          {
            method: 'notifications/progress',
            direction: 'server->client',
            params: { progress: 1, total: 1 },
          },
        ],
      },
      {
        kind: 'exchange',
        seq: 3,
        direction: 'client->server',
        method: 'tools/call',
        toolName: 'billing_create_invoice',
        matchKey: computeMatchKey('tools/call', {
          name: 'billing_create_invoice',
          arguments: { customer_id: 'cus_01HV8DEMO', amount_cents: 4900, currency: 'USD' },
        }),
        request: {
          params: {
            name: 'billing_create_invoice',
            arguments: {
              customer_id: 'cus_01HV8DEMO',
              amount_cents: 4900,
              currency: 'USD',
              idempotency_key: 'idem_2027_001',
            },
          },
        },
        response: {
          status: 'result',
          result: {
            invoice_id: 'inv_9001',
            status: 'draft',
            total_cents: 4900,
            apiKey: ['sk', 'live', 'DemoStripeKey0123456789abcdef'].join('_'),
          },
        },
        emittedNotifications: [
          {
            method: 'notifications/progress',
            direction: 'server->client',
            params: { progress: 1, total: 2 },
          },
          {
            method: 'notifications/progress',
            direction: 'server->client',
            params: { progress: 2, total: 2 },
          },
        ],
      },
      {
        kind: 'exchange',
        seq: 4,
        direction: 'client->server',
        method: 'tools/call',
        toolName: 'billing_create_invoice',
        matchKey: computeMatchKey('tools/call', {
          name: 'billing_create_invoice',
          arguments: { customer_id: 'cus_02NORTHWIND', amount_cents: 12000, currency: 'EUR' },
        }),
        request: {
          params: {
            name: 'billing_create_invoice',
            arguments: {
              customer_id: 'cus_02NORTHWIND',
              amount_cents: 12000,
              currency: 'EUR',
              idempotency_key: 'idem_2027_002',
            },
          },
        },
        response: {
          status: 'result',
          result: { invoice_id: 'inv_9002', status: 'pending_review', total_cents: 12000 },
        },
        emittedNotifications: [],
      },
      {
        kind: 'exchange',
        seq: 5,
        direction: 'client->server',
        method: 'tools/call',
        toolName: 'billing_refund_invoice',
        matchKey: computeMatchKey('tools/call', {
          name: 'billing_refund_invoice',
          arguments: { invoice_id: 'inv_9001' },
        }),
        request: {
          params: { name: 'billing_refund_invoice', arguments: { invoice_id: 'inv_9001' } },
        },
        response: {
          status: 'error',
          error: { code: -32002, message: 'Refund requires manager approval above $40' },
        },
        emittedNotifications: [],
      },
    ],
  };

  const baseDigest = computeTapeDigest(baseSessionRaw, DEMO_CRYPTO);
  const redacted = redactTapeSession(candSessionRaw, DEMO_CRYPTO, DEMO_KEY, {
    keyLabel: 'demo-session-key',
  });

  const baseTape: McpTapeV1 = {
    schemaVersion: '1.0',
    digest: baseDigest,
    session: baseSessionRaw,
    telemetry: { recordedAt: '2027-01-01T00:00:00.000Z', totalDurationMs: 0, entryTimings: {} },
  };

  const tape: McpTapeV1 = {
    schemaVersion: '1.0',
    digest: redacted.digest,
    session: redacted.session,
    telemetry: {
      recordedAt: '2027-01-01T12:00:00.000Z',
      totalDurationMs: 312,
      entryTimings: {
        '0': { startOffsetMs: 0, durationMs: 14 },
        '1': { startOffsetMs: 16, durationMs: 22 },
        '2': { startOffsetMs: 42, durationMs: 78 },
        '3': { startOffsetMs: 126, durationMs: 96 },
        '4': { startOffsetMs: 228, durationMs: 46 },
        '5': { startOffsetMs: 278, durationMs: 34 },
      },
    },
  };

  return { baseTape, tape };
}

let cachedPair: { readonly baseTape: McpTapeV1; readonly tape: McpTapeV1 } | null = null;

function getDemoPair(): { readonly baseTape: McpTapeV1; readonly tape: McpTapeV1 } {
  if (cachedPair === null) {
    cachedPair = buildDemoPair();
  }
  return cachedPair;
}

export function demoFetchSession(): StudioSessionPayload {
  const { baseTape, tape } = getDemoPair();
  return {
    tape,
    baseTape,
    verifyReport: verifyTape(tape, DEMO_CRYPTO),
    diffReport: diffTapes(baseTape, tape),
  };
}

export function demoVerifyCanaries(canaries: readonly string[]): VerifyReport {
  const { tape } = getDemoPair();
  return verifyTape(tape, DEMO_CRYPTO, { canaries });
}

export function demoSimulateChaos(config: ChaosConfig): ChaosSimulationResponse {
  const { tape } = getDemoPair();
  const engine = new ChaosEngine(config, DEMO_CRYPTO);
  const matcher = new ReplayMatcher(tape, { matchMode: 'canonical-args' });
  const callCounts = new Map<string, number>();

  const outcomes: ChaosSimulationOutcome[] = tape.session.entries
    .filter((entry) => entry.kind === 'exchange')
    .map((entry) => {
      const key = entry.toolName !== undefined ? `${entry.method}:${entry.toolName}` : entry.method;
      const callIndex = callCounts.get(key) ?? 0;
      callCounts.set(key, callIndex + 1);
      const decision = engine.evaluate(entry.method, entry.toolName, callIndex);
      if (decision.kind === 'inject') {
        matcher.recordChaosInjection();
        return {
          seq: entry.seq,
          method: entry.method,
          toolName: entry.toolName ?? null,
          callIndex,
          injected: true,
          ruleId: decision.ruleId,
          fault: decision.fault,
          resolvedLatencyMs: decision.resolvedLatencyMs ?? null,
        };
      }
      return {
        seq: entry.seq,
        method: entry.method,
        toolName: entry.toolName ?? null,
        callIndex,
        injected: false,
        ruleId: null,
        fault: null,
        resolvedLatencyMs: null,
      };
    });

  return { seed: config.seed, outcomes };
}
