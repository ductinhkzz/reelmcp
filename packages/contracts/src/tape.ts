import { z } from 'zod';
import { asMatchKey, asSha256Hex, type MatchKey, type Sha256Hex } from './brand.js';
import {
  getJsonRpcErrorObjectSchema,
  type JsonRpcErrorObject,
  type SchemaValidationError,
} from './jsonrpc.js';
import { err, ok, type Result } from './result.js';

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const NUMERIC_SEQ_KEY_PATTERN = /^\d+$/;

type McpEffectHint = 'none' | 'modifies' | 'consequential' | 'unknown';

interface McpToolAnnotations {
  readonly title?: string | undefined;
  readonly readOnlyHint?: boolean | undefined;
  readonly destructiveHint?: boolean | undefined;
  readonly idempotentHint?: boolean | undefined;
  readonly openWorldHint?: boolean | undefined;
  readonly effectHint?: McpEffectHint | undefined;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown> | undefined;
  readonly annotations?: McpToolAnnotations | undefined;
}

export interface McpResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly mimeType?: string | undefined;
}

interface McpPromptArgument {
  readonly name: string;
  readonly description?: string | undefined;
  readonly required?: boolean | undefined;
}

export interface McpPromptDefinition {
  readonly name: string;
  readonly description?: string | undefined;
  readonly arguments?: McpPromptArgument[] | undefined;
}

export interface CapabilitiesSnapshot {
  readonly tools: McpToolDefinition[];
  readonly resources: McpResourceDefinition[];
  readonly prompts: McpPromptDefinition[];
}

export interface RecordedNotification {
  readonly method: string;
  readonly direction: 'client->server' | 'server->client';
  readonly params?: unknown;
}

type TapeExchangeResponse =
  | { readonly status: 'result'; readonly result?: unknown }
  | { readonly status: 'error'; readonly error: JsonRpcErrorObject }
  | { readonly status: 'stream-abort'; readonly reason: string };

export interface TapeExchangeEntry {
  readonly kind: 'exchange';
  readonly seq: number;
  readonly direction: 'client->server' | 'server->client';
  readonly method: string;
  readonly toolName?: string | undefined;
  readonly matchKey: MatchKey;
  readonly request: { readonly params?: unknown };
  readonly response: TapeExchangeResponse;
  readonly emittedNotifications: RecordedNotification[];
}

interface TapeNotificationEntry {
  readonly kind: 'notification';
  readonly seq: number;
  readonly direction: 'client->server' | 'server->client';
  readonly method: string;
  readonly params?: unknown;
}

export type TapeEntry = TapeExchangeEntry | TapeNotificationEntry;

export interface TapeSession {
  readonly protocolVersion: string;
  readonly transport: 'stdio' | 'streamable-http';
  readonly serverInfo: {
    readonly name: string;
    readonly version: string;
  };
  readonly capabilitiesSnapshot: CapabilitiesSnapshot;
  readonly redaction: {
    readonly enabled: boolean;
    readonly policyVersion: '1';
    readonly mode: 'hmac-sha256' | 'static-mask';
    readonly redactedCount: number;
    readonly keyFingerprint?: string | undefined;
  };
  readonly entries: TapeEntry[];
}

interface TapeTelemetry {
  readonly recordedAt: string;
  readonly totalDurationMs: number;
  readonly entryTimings: Record<
    string,
    {
      readonly startOffsetMs: number;
      readonly durationMs: number;
    }
  >;
}

export interface McpTapeV1 {
  readonly schemaVersion: '1.0';
  readonly digest: Sha256Hex;
  readonly session: TapeSession;
  readonly telemetry: TapeTelemetry;
}

let cachedMcpTapeV1Schema: z.ZodType<McpTapeV1> | undefined;

function getMcpTapeV1Schema(): z.ZodType<McpTapeV1> {
  if (cachedMcpTapeV1Schema === undefined) {
    const sha256HexSchema = z
      .string()
      .regex(SHA256_HEX_PATTERN, 'Expected lowercase 64-char SHA-256 hex digest')
      .transform((value): Sha256Hex => asSha256Hex(value));

    const matchKeySchema = z
      .string()
      .min(1)
      .transform((value): MatchKey => asMatchKey(value));

    const toolAnnotationsSchema = z.object({
      title: z.string().optional(),
      readOnlyHint: z.boolean().optional(),
      destructiveHint: z.boolean().optional(),
      idempotentHint: z.boolean().optional(),
      openWorldHint: z.boolean().optional(),
      effectHint: z.enum(['none', 'modifies', 'consequential', 'unknown']).optional(),
    });

    const toolDefinitionSchema = z.object({
      name: z.string().min(1),
      description: z.string().optional(),
      inputSchema: z.record(z.string(), z.unknown()),
      outputSchema: z.record(z.string(), z.unknown()).optional(),
      annotations: toolAnnotationsSchema.optional(),
    });

    const resourceDefinitionSchema = z.object({
      uri: z.string().min(1),
      name: z.string().min(1),
      description: z.string().optional(),
      mimeType: z.string().optional(),
    });

    const promptDefinitionSchema = z.object({
      name: z.string().min(1),
      description: z.string().optional(),
      arguments: z
        .array(
          z.object({
            name: z.string().min(1),
            description: z.string().optional(),
            required: z.boolean().optional(),
          }),
        )
        .optional(),
    });

    const capabilitiesSnapshotSchema = z.object({
      tools: z.array(toolDefinitionSchema),
      resources: z.array(resourceDefinitionSchema),
      prompts: z.array(promptDefinitionSchema),
    });

    const recordedNotificationSchema = z.object({
      method: z.string().min(1),
      direction: z.enum(['client->server', 'server->client']),
      params: z.unknown().optional(),
    });

    const exchangeResponseSchema = z.discriminatedUnion('status', [
      z.object({ status: z.literal('result'), result: z.unknown() }),
      z.object({ status: z.literal('error'), error: getJsonRpcErrorObjectSchema() }),
      z.object({ status: z.literal('stream-abort'), reason: z.string().min(1) }),
    ]);

    const tapeEntrySchema = z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('exchange'),
        seq: z.number().int().nonnegative(),
        direction: z.enum(['client->server', 'server->client']),
        method: z.string().min(1),
        toolName: z.string().min(1).optional(),
        matchKey: matchKeySchema,
        request: z.object({ params: z.unknown().optional() }),
        response: exchangeResponseSchema,
        emittedNotifications: z.array(recordedNotificationSchema),
      }),
      z.object({
        kind: z.literal('notification'),
        seq: z.number().int().nonnegative(),
        direction: z.enum(['client->server', 'server->client']),
        method: z.string().min(1),
        params: z.unknown().optional(),
      }),
    ]);

    const tapeSessionSchema = z.object({
      protocolVersion: z.string().min(1),
      transport: z.enum(['stdio', 'streamable-http']),
      serverInfo: z.object({
        name: z.string().min(1),
        version: z.string().min(1),
      }),
      capabilitiesSnapshot: capabilitiesSnapshotSchema,
      redaction: z.object({
        enabled: z.boolean(),
        policyVersion: z.literal('1'),
        mode: z.enum(['hmac-sha256', 'static-mask']),
        redactedCount: z.number().int().nonnegative(),
        keyFingerprint: z.string().min(1).optional(),
      }),
      entries: z.array(tapeEntrySchema),
    });

    const tapeTelemetrySchema = z.object({
      recordedAt: z
        .string()
        .regex(ISO_TIMESTAMP_PATTERN, 'Expected ISO-8601 timestamp for telemetry.recordedAt'),
      totalDurationMs: z.number().nonnegative(),
      entryTimings: z.record(
        z.string().regex(NUMERIC_SEQ_KEY_PATTERN, 'Expected non-negative integer sequence key'),
        z.object({
          startOffsetMs: z.number().nonnegative(),
          durationMs: z.number().nonnegative(),
        }),
      ),
    });

    cachedMcpTapeV1Schema = z.object({
      schemaVersion: z.literal('1.0'),
      digest: sha256HexSchema,
      session: tapeSessionSchema,
      telemetry: tapeTelemetrySchema,
    });
  }
  return cachedMcpTapeV1Schema;
}

export function parseMcpTapeV1(raw: unknown): Result<McpTapeV1, SchemaValidationError> {
  const parsed = getMcpTapeV1Schema().safeParse(raw);
  if (!parsed.success) {
    return err({
      code: 'VALIDATION_ERROR',
      message: 'Invalid .mcp-tape.json v1 cassette',
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return ok(parsed.data);
}
