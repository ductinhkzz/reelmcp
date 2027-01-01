import {
  asMatchKey,
  type MatchKey,
  type Sha256Hex,
  type TapeSession,
} from '@ghost-alpha/mcp-replay-contracts';
import type { CryptoPrfPort } from './ports.js';

const TAPE_DIGEST_PREFIX = 'mcp-replay:tape:v1\0';
const UTF8_ENCODER = new TextEncoder();

export class CanonicalJsonError extends Error {
  constructor(
    readonly code: 'NON_FINITE_NUMBER' | 'CIRCULAR_REFERENCE' | 'UNSUPPORTED_VALUE',
    message: string,
  ) {
    super(message);
    this.name = 'CanonicalJsonError';
  }
}

type StackTask =
  | { readonly kind: 'value'; readonly value: unknown; readonly fromArray: boolean }
  | { readonly kind: 'emit'; readonly text: string }
  | { readonly kind: 'exit'; readonly container: object };

function compareUtf16(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Iterative RFC-8785-compatible JSON canonicalizer (`O(N)` over AST nodes).
 * Uses an explicit stack so deeply nested tool payloads never overflow the JS call stack.
 */
export function canonicalJson(root: unknown): string {
  const parts: string[] = [];
  const active = new Set<object>();
  const stack: StackTask[] = [{ kind: 'value', value: root, fromArray: false }];

  while (stack.length > 0) {
    const task = stack.pop();
    if (task === undefined) break;

    if (task.kind === 'emit') {
      parts.push(task.text);
      continue;
    }

    if (task.kind === 'exit') {
      active.delete(task.container);
      continue;
    }

    const { value, fromArray } = task;

    if (value === null) {
      parts.push('null');
      continue;
    }

    if (value === undefined) {
      if (fromArray) {
        parts.push('null');
        continue;
      }
      throw new CanonicalJsonError(
        'UNSUPPORTED_VALUE',
        'Top-level undefined is not valid canonical JSON',
      );
    }

    const valueType = typeof value;
    if (valueType === 'boolean') {
      parts.push(value ? 'true' : 'false');
      continue;
    }

    if (valueType === 'number') {
      const num = value as number;
      if (!Number.isFinite(num)) {
        throw new CanonicalJsonError(
          'NON_FINITE_NUMBER',
          `Canonical JSON rejects non-finite number: ${String(num)}`,
        );
      }
      parts.push(Object.is(num, -0) ? '0' : String(num));
      continue;
    }

    if (valueType === 'string') {
      parts.push(JSON.stringify(value));
      continue;
    }

    if (valueType !== 'object') {
      throw new CanonicalJsonError(
        'UNSUPPORTED_VALUE',
        `Canonical JSON cannot serialize value of type ${valueType}`,
      );
    }

    const obj = value as object;
    if (active.has(obj)) {
      throw new CanonicalJsonError(
        'CIRCULAR_REFERENCE',
        'Canonical JSON rejects circular object references',
      );
    }

    active.add(obj);
    stack.push({ kind: 'exit', container: obj });

    if (Array.isArray(obj)) {
      parts.push('[');
      stack.push({ kind: 'emit', text: ']' });
      for (let i = obj.length - 1; i >= 0; i--) {
        stack.push({ kind: 'value', value: obj[i], fromArray: true });
        if (i > 0) {
          stack.push({ kind: 'emit', text: ',' });
        }
      }
      continue;
    }

    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .toSorted(compareUtf16);

    parts.push('{');
    stack.push({ kind: 'emit', text: '}' });
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i];
      if (key === undefined) continue;
      stack.push({ kind: 'value', value: record[key], fromArray: false });
      stack.push({ kind: 'emit', text: `${JSON.stringify(key)}:` });
      if (i > 0) {
        stack.push({ kind: 'emit', text: ',' });
      }
    }
  }

  return parts.join('');
}

function splitPath(raw: string): readonly string[] {
  return raw
    .split('.')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/**
 * Removes dot-delimited volatile fields (e.g. `meta.timestamp`, `requestId`) immutably.
 */
export function stripVolatilePaths(value: unknown, ignorePaths: readonly string[]): unknown {
  if (ignorePaths.length === 0 || (!isPlainRecord(value) && !Array.isArray(value))) {
    return value;
  }

  const normalizedPaths = ignorePaths.map(splitPath).filter((segments) => segments.length > 0);
  if (normalizedPaths.length === 0) return value;

  const stripAt = (node: unknown, paths: readonly (readonly string[])[]): unknown => {
    if (Array.isArray(node)) {
      return node.map((item) => stripAt(item, paths));
    }
    if (!isPlainRecord(node)) {
      return node;
    }

    const dropKeys = new Set<string>();
    const nested = new Map<string, (readonly string[])[]>();

    for (const segments of paths) {
      const head = segments[0];
      if (head === undefined) continue;
      if (segments.length === 1) {
        dropKeys.add(head);
      } else {
        const tail = segments.slice(1);
        const list = nested.get(head);
        if (list !== undefined) {
          list.push(tail);
        } else {
          nested.set(head, [tail]);
        }
      }
    }

    const result: Record<string, unknown> = {};
    for (const key of Object.keys(node)) {
      if (dropKeys.has(key)) continue;
      const childPaths = nested.get(key);
      result[key] = childPaths !== undefined ? stripAt(node[key], childPaths) : node[key];
    }
    return result;
  };

  return stripAt(value, normalizedPaths);
}

/**
 * Domain-separated SHA-256 digest over canonical `session` (excludes volatile `telemetry`).
 */
export function computeTapeDigest(session: TapeSession, crypto: CryptoPrfPort): Sha256Hex {
  const canonicalPayload = `${TAPE_DIGEST_PREFIX}${canonicalJson(session)}`;
  return crypto.sha256Hex(UTF8_ENCODER.encode(canonicalPayload));
}

/**
 * Computes a deterministic replay lookup key after stripping configured volatile argument paths.
 */
export function computeMatchKey(
  method: string,
  params: unknown,
  ignorePaths: readonly string[] = [],
): MatchKey {
  const normalizedParams = stripVolatilePaths(params ?? null, ignorePaths);
  return asMatchKey(canonicalJson({ method, params: normalizedParams }));
}
