import { z } from 'zod';
import { asSha256Hex, type Sha256Hex } from './brand.js';
import type { SchemaDiffReport } from './diff.js';
import type { SchemaValidationError } from './jsonrpc.js';
import { err, ok, type Result } from './result.js';
import type { CapabilitiesSnapshot } from './tape.js';

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export interface McpLockEntry {
  readonly name: string;
  readonly transport: 'stdio' | 'streamable-http';
  readonly serverInfo: {
    readonly name: string;
    readonly version: string;
  };
  readonly capabilityDigest: Sha256Hex;
  readonly estimatedTokens: number;
  readonly toolCount: number;
  readonly resourceCount: number;
  readonly promptCount: number;
  readonly capabilitiesSnapshot: CapabilitiesSnapshot;
}

export interface McpLockfileV1 {
  readonly lockfileVersion: '1.0';
  readonly servers: Readonly<Record<string, McpLockEntry>>;
}

type AuditSeverity = 'high' | 'medium' | 'low';

type AuditFindingKind =
  | 'poisoning-indicator'
  | 'tool-shadowing'
  | 'missing-annotations'
  | 'token-budget-exceeded'
  | 'tool-token-budget-exceeded'
  | 'server-error';

export interface AuditFinding {
  readonly severity: AuditSeverity;
  readonly kind: AuditFindingKind;
  readonly server: string;
  readonly tool?: string | undefined;
  readonly message: string;
}

export interface ToolTokenBreakdown {
  readonly server: string;
  readonly tool: string;
  readonly estimatedTokens: number;
  readonly hasReadOnlyHint: boolean;
  readonly hasDestructiveHint: boolean;
  readonly effectHint?: 'none' | 'modifies' | 'consequential' | 'unknown' | undefined;
}

export interface ServerAuditSummary {
  readonly name: string;
  readonly transport: 'stdio' | 'streamable-http';
  readonly serverInfo: {
    readonly name: string;
    readonly version: string;
  };
  readonly toolCount: number;
  readonly resourceCount: number;
  readonly promptCount: number;
  readonly estimatedTokens: number;
  readonly capabilityDigest?: Sha256Hex | undefined;
  readonly error?: string | undefined;
}

export interface McpAuditReport {
  readonly passed: boolean;
  readonly totalEstimatedTokens: number;
  readonly maxTotalTokens?: number | undefined;
  readonly maxToolTokens?: number | undefined;
  readonly servers: readonly ServerAuditSummary[];
  readonly topTools: readonly ToolTokenBreakdown[];
  readonly findings: readonly AuditFinding[];
}

export interface ServerLockCheckResult {
  readonly name: string;
  readonly status: 'unchanged' | 'changed' | 'breaking' | 'missing' | 'added' | 'error';
  readonly baseDigest?: Sha256Hex | undefined;
  readonly candidateDigest?: Sha256Hex | undefined;
  readonly tokenDelta: number;
  readonly breakingCount: number;
  readonly diffReport?: SchemaDiffReport | undefined;
  readonly error?: string | undefined;
}

export interface McpLockCheckReport {
  readonly passed: boolean;
  readonly hasBreaking: boolean;
  readonly breakingCount: number;
  readonly totalTokenDelta: number;
  readonly servers: readonly ServerLockCheckResult[];
}

let cachedLockfileSchema: z.ZodType<McpLockfileV1> | undefined;

function getMcpLockfileV1Schema(): z.ZodType<McpLockfileV1> {
  if (cachedLockfileSchema === undefined) {
    const sha256Schema = z
      .string()
      .regex(SHA256_HEX_PATTERN, 'Expected lowercase 64-char SHA-256 hex digest')
      .transform((value): Sha256Hex => asSha256Hex(value));

    const toolAnnotationsSchema = z.object({
      title: z.string().optional(),
      readOnlyHint: z.boolean().optional(),
      destructiveHint: z.boolean().optional(),
      idempotentHint: z.boolean().optional(),
      openWorldHint: z.boolean().optional(),
      effectHint: z.enum(['none', 'modifies', 'consequential', 'unknown']).optional(),
    });

    const toolSchema = z.object({
      name: z.string().min(1),
      description: z.string().optional(),
      inputSchema: z.record(z.string(), z.unknown()),
      outputSchema: z.record(z.string(), z.unknown()).optional(),
      annotations: toolAnnotationsSchema.optional(),
    });

    const resourceSchema = z.object({
      uri: z.string().min(1),
      name: z.string().min(1),
      description: z.string().optional(),
      mimeType: z.string().optional(),
    });

    const promptSchema = z.object({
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

    const entrySchema = z.object({
      name: z.string().min(1),
      transport: z.enum(['stdio', 'streamable-http']),
      serverInfo: z.object({
        name: z.string().min(1),
        version: z.string(),
      }),
      capabilityDigest: sha256Schema,
      estimatedTokens: z.number().int().nonnegative(),
      toolCount: z.number().int().nonnegative(),
      resourceCount: z.number().int().nonnegative(),
      promptCount: z.number().int().nonnegative(),
      capabilitiesSnapshot: z.object({
        tools: z.array(toolSchema),
        resources: z.array(resourceSchema),
        prompts: z.array(promptSchema),
      }),
    });

    cachedLockfileSchema = z.object({
      lockfileVersion: z.literal('1.0'),
      servers: z.record(z.string(), entrySchema),
    });
  }
  return cachedLockfileSchema;
}

/** Validates an unknown JSON payload as a canonical `reelmcp.lock.json` v1.0 document. */
export function parseMcpLockfileV1(raw: unknown): Result<McpLockfileV1, SchemaValidationError> {
  const parsed = getMcpLockfileV1Schema().safeParse(raw);
  if (!parsed.success) {
    return err({
      code: 'VALIDATION_ERROR',
      message: 'Invalid reelmcp lockfile',
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join('.') || 'root',
        message: i.message,
      })),
    });
  }
  return ok(parsed.data);
}
