import { z } from 'zod';
import type { SchemaValidationError } from './jsonrpc.js';
import { err, ok, type Result } from './result.js';

export type ReplayMatchMode = 'canonical-args' | 'exact' | 'sequence' | 'fuzzy-subset';

export type ExhaustionPolicy = 'error-miss' | 'repeat-last' | 'cycle';

const ChaosFaultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('latency_spike'),
    minMs: z.number().int().nonnegative(),
    maxMs: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('timeout_hang'),
    hangMs: z.number().int().nonnegative().default(30_000),
  }),
  z.object({
    kind: z.literal('jsonrpc_error'),
    code: z.number().int(),
    message: z.string().min(1),
    data: z.unknown().optional(),
  }),
  z.object({
    kind: z.literal('tool_error'),
    message: z.string().min(1),
  }),
  z.object({
    kind: z.literal('http_status'),
    status: z.number().int().min(400).max(599),
    retryAfterSec: z.number().int().nonnegative().optional(),
    message: z.string().optional(),
  }),
  z.object({
    kind: z.literal('malformed_frame'),
    payload: z.string().optional(),
  }),
  z.object({
    kind: z.literal('stream_truncate'),
    emitCount: z.number().int().nonnegative().default(1),
  }),
]);

const ChaosRuleSchema = z.object({
  id: z.string().min(1).optional(),
  method: z.string().min(1).optional(),
  toolPattern: z.string().min(1).optional(),
  callIndices: z.array(z.number().int().nonnegative()).optional(),
  probability: z.number().min(0).max(1).optional(),
  fault: ChaosFaultSchema,
});

const ChaosConfigSchema = z.object({
  seed: z.string().min(1),
  rules: z.array(ChaosRuleSchema),
});

export type ChaosFault = z.infer<typeof ChaosFaultSchema>;
export type ChaosConfig = z.infer<typeof ChaosConfigSchema>;

export interface ReplayOptions {
  readonly matchMode?: ReplayMatchMode;
  readonly exhaustionPolicy?: ExhaustionPolicy;
  readonly ignoreArgPaths?: readonly string[];
  readonly chaos?: ChaosConfig;
}

export interface ReplayStats {
  readonly matchedCount: number;
  readonly missCount: number;
  readonly chaosInjectedCount: number;
  readonly remainingExchanges: number;
}

export function parseChaosConfig(raw: unknown): Result<ChaosConfig, SchemaValidationError> {
  const parsed = ChaosConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return err({
      code: 'VALIDATION_ERROR',
      message: 'Invalid chaos configuration',
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return ok(parsed.data);
}
