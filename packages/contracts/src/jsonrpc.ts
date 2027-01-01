import { z } from 'zod';
import { err, ok, type Result } from './result.js';

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export type JsonRpcMessage =
  | {
      readonly jsonrpc: '2.0';
      readonly id: JsonRpcId;
      readonly result: unknown;
    }
  | {
      readonly jsonrpc: '2.0';
      readonly id: JsonRpcId;
      readonly error: JsonRpcErrorObject;
    }
  | {
      readonly jsonrpc: '2.0';
      readonly id: JsonRpcId;
      readonly method: string;
      readonly params?: unknown;
    }
  | {
      readonly jsonrpc: '2.0';
      readonly method: string;
      readonly params?: unknown;
    };

export interface SchemaValidationError {
  readonly code: 'VALIDATION_ERROR';
  readonly message: string;
  readonly issues: readonly { readonly path: string; readonly message: string }[];
}

let cachedErrorObjectSchema: z.ZodType<JsonRpcErrorObject> | undefined;
let cachedMessageSchema: z.ZodType<JsonRpcMessage> | undefined;

export function getJsonRpcErrorObjectSchema(): z.ZodType<JsonRpcErrorObject> {
  if (cachedErrorObjectSchema === undefined) {
    cachedErrorObjectSchema = z.object({
      code: z.number().int(),
      message: z.string(),
      data: z.unknown().optional(),
    });
  }
  return cachedErrorObjectSchema;
}

function getJsonRpcMessageSchema(): z.ZodType<JsonRpcMessage> {
  if (cachedMessageSchema === undefined) {
    const idSchema = z.union([z.string(), z.number().int(), z.null()]);
    const requestSchema = z.object({
      jsonrpc: z.literal('2.0'),
      id: idSchema,
      method: z.string().min(1),
      params: z.unknown().optional(),
    });
    const notificationSchema = z.object({
      jsonrpc: z.literal('2.0'),
      method: z.string().min(1),
      params: z.unknown().optional(),
    });
    const responseSchema = z.union([
      z.object({
        jsonrpc: z.literal('2.0'),
        id: idSchema,
        result: z.unknown(),
      }),
      z.object({
        jsonrpc: z.literal('2.0'),
        id: idSchema,
        error: getJsonRpcErrorObjectSchema(),
      }),
    ]);
    cachedMessageSchema = z.union([responseSchema, requestSchema, notificationSchema]);
  }
  return cachedMessageSchema;
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isInteger(value))
  );
}

function parseErrorObjectFast(raw: unknown): JsonRpcErrorObject | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const code = rec['code'];
  const message = rec['message'];
  if (typeof code !== 'number' || !Number.isInteger(code) || typeof message !== 'string') {
    return null;
  }
  if (Object.hasOwn(rec, 'data') && rec['data'] !== undefined) {
    return { code, message, data: rec['data'] };
  }
  return { code, message };
}

/**
 * Zero-allocation fast-path JSON-RPC 2.0 validator with strict mutual-exclusion checks,
 * falling back to Zod on invalid payloads for structured validation diagnostics.
 */
export function parseJsonRpcMessage(raw: unknown): Result<JsonRpcMessage, SchemaValidationError> {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj['jsonrpc'] === '2.0') {
      const hasMethod = Object.hasOwn(obj, 'method');
      const hasResult = Object.hasOwn(obj, 'result');
      const hasError = Object.hasOwn(obj, 'error');
      const hasId = Object.hasOwn(obj, 'id');

      if (hasResult && hasError) {
        return err({
          code: 'VALIDATION_ERROR',
          message: 'Invalid JSON-RPC 2.0 message',
          issues: [
            { path: '', message: 'JSON-RPC 2.0 response must not contain both result and error' },
          ],
        });
      }

      if (hasMethod) {
        if (hasResult || hasError) {
          return err({
            code: 'VALIDATION_ERROR',
            message: 'Invalid JSON-RPC 2.0 message',
            issues: [
              { path: '', message: 'JSON-RPC 2.0 request/notification cannot have result/error' },
            ],
          });
        }
        const method = obj['method'];
        if (typeof method === 'string' && method.length > 0) {
          const hasParams = Object.hasOwn(obj, 'params') && obj['params'] !== undefined;
          if (hasId) {
            const id = obj['id'];
            if (isValidJsonRpcId(id)) {
              return ok(
                hasParams
                  ? { jsonrpc: '2.0', id, method, params: obj['params'] }
                  : { jsonrpc: '2.0', id, method },
              );
            }
            return err({
              code: 'VALIDATION_ERROR',
              message: 'Invalid JSON-RPC 2.0 message',
              issues: [{ path: 'id', message: 'id must be a string, integer, or null' }],
            });
          }
          return ok(
            hasParams
              ? { jsonrpc: '2.0', method, params: obj['params'] }
              : { jsonrpc: '2.0', method },
          );
        }
      } else if (hasId && isValidJsonRpcId(obj['id'])) {
        const id = obj['id'];
        if (hasResult) {
          return ok({ jsonrpc: '2.0', id, result: obj['result'] });
        }
        if (hasError) {
          const parsedErr = parseErrorObjectFast(obj['error']);
          if (parsedErr !== null) {
            return ok({ jsonrpc: '2.0', id, error: parsedErr });
          }
        }
      }
    }
  }

  const parsed = getJsonRpcMessageSchema().safeParse(raw);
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
