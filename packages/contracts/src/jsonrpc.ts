import { z } from 'zod';
import { err, ok, type Result } from './result.js';

const JsonRpcIdSchema = z.union([z.string(), z.number().int(), z.null()]);

export const JsonRpcErrorObjectSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});

const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: JsonRpcIdSchema,
  method: z.string().min(1),
  params: z.unknown().optional(),
});

const JsonRpcNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

const JsonRpcResponseSchema = z.union([
  z.object({
    jsonrpc: z.literal('2.0'),
    id: JsonRpcIdSchema,
    result: z.unknown(),
  }),
  z.object({
    jsonrpc: z.literal('2.0'),
    id: JsonRpcIdSchema,
    error: JsonRpcErrorObjectSchema,
  }),
]);

const JsonRpcMessageSchema = z.union([
  JsonRpcResponseSchema,
  JsonRpcRequestSchema,
  JsonRpcNotificationSchema,
]);

export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;
export type JsonRpcErrorObject = z.infer<typeof JsonRpcErrorObjectSchema>;
export type JsonRpcMessage = z.infer<typeof JsonRpcMessageSchema>;

export interface SchemaValidationError {
  readonly code: 'VALIDATION_ERROR';
  readonly message: string;
  readonly issues: readonly { readonly path: string; readonly message: string }[];
}

export function parseJsonRpcMessage(raw: unknown): Result<JsonRpcMessage, SchemaValidationError> {
  const parsed = JsonRpcMessageSchema.safeParse(raw);
  if (!parsed.success) {
    return err({
      code: 'VALIDATION_ERROR',
      message: 'Invalid JSON-RPC 2.0 message',
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return ok(parsed.data);
}
