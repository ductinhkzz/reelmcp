import { z } from 'zod';
import { asMatchKey, asSha256Hex, type MatchKey, type Sha256Hex } from './brand.js';
import { JsonRpcErrorObjectSchema, type SchemaValidationError } from './jsonrpc.js';
import { err, ok, type Result } from './result.js';

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

const Sha256HexSchema = z
  .string()
  .regex(SHA256_HEX_PATTERN, 'Expected lowercase 64-char SHA-256 hex digest')
  .transform((value): Sha256Hex => asSha256Hex(value));

const MatchKeySchema = z
  .string()
  .min(1)
  .transform((value): MatchKey => asMatchKey(value));

const McpToolAnnotationsSchema = z.object({
  title: z.string().optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
});

const McpToolDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  annotations: McpToolAnnotationsSchema.optional(),
});

const McpResourceDefinitionSchema = z.object({
  uri: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  mimeType: z.string().optional(),
});

const McpPromptDefinitionSchema = z.object({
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

const CapabilitiesSnapshotSchema = z.object({
  tools: z.array(McpToolDefinitionSchema),
  resources: z.array(McpResourceDefinitionSchema),
  prompts: z.array(McpPromptDefinitionSchema),
});

const RecordedNotificationSchema = z.object({
  method: z.string().min(1),
  direction: z.enum(['client->server', 'server->client']),
  params: z.unknown().optional(),
});

const TapeExchangeResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('result'), result: z.unknown() }),
  z.object({ status: z.literal('error'), error: JsonRpcErrorObjectSchema }),
  z.object({ status: z.literal('stream-abort'), reason: z.string().min(1) }),
]);

const TapeEntrySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('exchange'),
    seq: z.number().int().nonnegative(),
    direction: z.enum(['client->server', 'server->client']),
    method: z.string().min(1),
    toolName: z.string().min(1).optional(),
    matchKey: MatchKeySchema,
    request: z.object({ params: z.unknown().optional() }),
    response: TapeExchangeResponseSchema,
    emittedNotifications: z.array(RecordedNotificationSchema),
  }),
  z.object({
    kind: z.literal('notification'),
    seq: z.number().int().nonnegative(),
    direction: z.enum(['client->server', 'server->client']),
    method: z.string().min(1),
    params: z.unknown().optional(),
  }),
]);

const TapeSessionSchema = z.object({
  protocolVersion: z.string().min(1),
  transport: z.enum(['stdio', 'streamable-http']),
  serverInfo: z.object({
    name: z.string().min(1),
    version: z.string().min(1),
  }),
  capabilitiesSnapshot: CapabilitiesSnapshotSchema,
  redaction: z.object({
    enabled: z.boolean(),
    policyVersion: z.literal('1'),
    mode: z.enum(['hmac-sha256', 'static-mask']),
    redactedCount: z.number().int().nonnegative(),
    keyFingerprint: z.string().min(1).optional(),
  }),
  entries: z.array(TapeEntrySchema),
});

const TapeTelemetrySchema = z.object({
  recordedAt: z.string().min(1),
  totalDurationMs: z.number().nonnegative(),
  entryTimings: z.record(
    z.string(),
    z.object({
      startOffsetMs: z.number().nonnegative(),
      durationMs: z.number().nonnegative(),
    }),
  ),
});

const McpTapeV1Schema = z.object({
  schemaVersion: z.literal('1.0'),
  digest: Sha256HexSchema,
  session: TapeSessionSchema,
  telemetry: TapeTelemetrySchema,
});

export type McpToolDefinition = z.infer<typeof McpToolDefinitionSchema>;
export type McpResourceDefinition = z.infer<typeof McpResourceDefinitionSchema>;
export type McpPromptDefinition = z.infer<typeof McpPromptDefinitionSchema>;
export type CapabilitiesSnapshot = z.infer<typeof CapabilitiesSnapshotSchema>;
export type RecordedNotification = z.infer<typeof RecordedNotificationSchema>;
export type TapeEntry = z.infer<typeof TapeEntrySchema>;
export type TapeExchangeEntry = Extract<TapeEntry, { readonly kind: 'exchange' }>;
export type TapeSession = z.infer<typeof TapeSessionSchema>;
export type McpTapeV1 = z.infer<typeof McpTapeV1Schema>;

export function parseMcpTapeV1(raw: unknown): Result<McpTapeV1, SchemaValidationError> {
  const parsed = McpTapeV1Schema.safeParse(raw);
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
