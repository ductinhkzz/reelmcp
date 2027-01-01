import { z } from 'zod';
import type { SchemaValidationError } from './jsonrpc.js';
import { err, ok, type Result } from './result.js';

export type ReplayMatchMode = 'canonical-args' | 'exact' | 'sequence' | 'fuzzy-subset';

export type ExhaustionPolicy = 'error-miss' | 'repeat-last' | 'cycle';

export type ChaosFault =
  | {
      readonly kind: 'latency_spike';
      readonly minMs: number;
      readonly maxMs: number;
    }
  | {
      readonly kind: 'timeout_hang';
      readonly hangMs: number;
    }
  | {
      readonly kind: 'jsonrpc_error';
      readonly code: number;
      readonly message: string;
      readonly data?: unknown;
    }
  | {
      readonly kind: 'tool_error';
      readonly message: string;
    }
  | {
      readonly kind: 'http_status';
      readonly status: number;
      readonly retryAfterSec?: number | undefined;
      readonly message?: string | undefined;
    }
  | {
      readonly kind: 'malformed_frame';
      readonly payload?: string | undefined;
    }
  | {
      readonly kind: 'stream_truncate';
      readonly emitCount: number;
    };

interface ChaosRule {
  readonly id?: string | undefined;
  readonly method?: string | undefined;
  readonly toolPattern?: string | undefined;
  readonly callIndices?: number[] | undefined;
  readonly probability?: number | undefined;
  readonly fault: ChaosFault;
}

export interface ChaosConfig {
  readonly seed: string;
  readonly rules: ChaosRule[];
}

export interface ReplayOptions {
  readonly matchMode?: ReplayMatchMode;
  readonly exhaustionPolicy?: ExhaustionPolicy;
  readonly ignoreArgPaths?: readonly string[];
  readonly chaos?: ChaosConfig;
  /** Abort with JSON-RPC `-32009 LOOP_GUARD_EXCEEDED` after N consecutive identical calls. */
  readonly maxConsecutiveIdenticalCalls?: number;
  /** Abort with JSON-RPC `-32009 LOOP_GUARD_EXCEEDED` after N total calls in a session. */
  readonly maxTotalCalls?: number;
}

export interface ReplayStats {
  readonly matchedCount: number;
  readonly missCount: number;
  readonly chaosInjectedCount: number;
  readonly remainingExchanges: number;
}

let cachedChaosConfigSchema: z.ZodType<ChaosConfig> | undefined;

function getChaosConfigSchema(): z.ZodType<ChaosConfig> {
  if (cachedChaosConfigSchema === undefined) {
    const chaosFaultSchema = z.discriminatedUnion('kind', [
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

    const chaosRuleSchema = z.object({
      id: z.string().min(1).optional(),
      method: z.string().min(1).optional(),
      toolPattern: z.string().min(1).optional(),
      callIndices: z.array(z.number().int().nonnegative()).optional(),
      probability: z.number().min(0).max(1).optional(),
      fault: chaosFaultSchema,
    });

    cachedChaosConfigSchema = z.object({
      seed: z.string().min(1),
      rules: z.array(chaosRuleSchema),
    });
  }
  return cachedChaosConfigSchema;
}

export function parseChaosConfig(raw: unknown): Result<ChaosConfig, SchemaValidationError> {
  const parsed = getChaosConfigSchema().safeParse(raw);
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
