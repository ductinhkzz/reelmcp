import type { TapeSession } from '@ghost-alpha/reelmcp-contracts';
import { asMatchKey, type MatchKey, type Sha256Hex } from '@ghost-alpha/reelmcp-contracts/brand';
import type { CryptoPrfPort } from './ports.js';

const TAPE_DIGEST_PREFIX = 'reelmcp:tape:v1\0';
const UTF8_ENCODER = new TextEncoder();
const FAST_RECURSION_DEPTH_LIMIT = 64;

export class CanonicalJsonError extends Error {
  constructor(
    readonly code: 'NON_FINITE_NUMBER' | 'CIRCULAR_REFERENCE' | 'UNSUPPORTED_VALUE',
    message: string,
  ) {
    super(message);
    this.name = 'CanonicalJsonError';
  }
}

interface ObjectFrame {
  readonly kind: 'object';
  readonly record: Record<string, unknown>;
  readonly keys: readonly string[];
  index: number;
  emittedCount: number;
}

interface ArrayFrame {
  readonly kind: 'array';
  readonly items: readonly unknown[];
  index: number;
}

type CanonicalFrame = ObjectFrame | ArrayFrame;

function compareUtf16(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatPrimitive(value: unknown, fromArray: boolean): string | null {
  if (value === null) return 'null';
  if (value === undefined) {
    if (fromArray) return 'null';
    throw new CanonicalJsonError(
      'UNSUPPORTED_VALUE',
      'Top-level undefined is not valid canonical JSON',
    );
  }
  const valueType = typeof value;
  if (valueType === 'boolean') return value ? 'true' : 'false';
  if (valueType === 'number') {
    const num = value as number;
    if (!Number.isFinite(num)) {
      throw new CanonicalJsonError(
        'NON_FINITE_NUMBER',
        `Canonical JSON rejects non-finite number: ${String(num)}`,
      );
    }
    return Object.is(num, -0) ? '0' : String(num);
  }
  if (valueType === 'string') return JSON.stringify(value);
  if (valueType !== 'object') {
    throw new CanonicalJsonError(
      'UNSUPPORTED_VALUE',
      `Canonical JSON cannot serialize value of type ${valueType}`,
    );
  }
  return null;
}

function canonicalJsonIterative(
  root: unknown,
  active: Set<object>,
  indentUnit: string | null,
  startDepth: number,
): string {
  const parts: string[] = [];
  const stack: CanonicalFrame[] = [];

  const pushContainer = (obj: object): void => {
    if (active.has(obj)) {
      throw new CanonicalJsonError(
        'CIRCULAR_REFERENCE',
        'Canonical JSON rejects circular object references',
      );
    }
    active.add(obj);
    if (Array.isArray(obj)) {
      parts.push('[');
      stack.push({ kind: 'array', items: obj, index: 0 });
      return;
    }
    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record).toSorted(compareUtf16);
    parts.push('{');
    stack.push({ kind: 'object', record, keys, index: 0, emittedCount: 0 });
  };

  const prim = formatPrimitive(root, false);
  if (prim !== null) return prim;
  pushContainer(root as object);

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) break;

    if (frame.kind === 'array') {
      if (frame.index >= frame.items.length) {
        if (indentUnit !== null && frame.items.length > 0) {
          parts.push(`\n${indentUnit.repeat(startDepth + stack.length - 1)}`);
        }
        parts.push(']');
        active.delete(frame.items);
        stack.pop();
        continue;
      }

      const item = frame.items[frame.index];
      if (frame.index > 0) parts.push(',');
      if (indentUnit !== null) {
        parts.push(`\n${indentUnit.repeat(startDepth + stack.length)}`);
      }
      frame.index += 1;

      const itemPrim = formatPrimitive(item, true);
      if (itemPrim !== null) {
        parts.push(itemPrim);
      } else {
        pushContainer(item as object);
      }
      continue;
    }

    // Object frame: skip undefined property values cleanly without extra array allocation.
    while (frame.index < frame.keys.length) {
      const key = frame.keys[frame.index];
      if (key !== undefined && frame.record[key] !== undefined) break;
      frame.index += 1;
    }

    if (frame.index >= frame.keys.length) {
      if (indentUnit !== null && frame.emittedCount > 0) {
        parts.push(`\n${indentUnit.repeat(startDepth + stack.length - 1)}`);
      }
      parts.push('}');
      active.delete(frame.record);
      stack.pop();
      continue;
    }

    const key = frame.keys[frame.index];
    frame.index += 1;
    if (key === undefined) continue;
    const val = frame.record[key];
    if (frame.emittedCount > 0) parts.push(',');
    if (indentUnit !== null) {
      parts.push(`\n${indentUnit.repeat(startDepth + stack.length)}${JSON.stringify(key)}: `);
    } else {
      parts.push(`${JSON.stringify(key)}:`);
    }
    frame.emittedCount += 1;

    const valPrim = formatPrimitive(val, false);
    if (valPrim !== null) {
      parts.push(valPrim);
    } else {
      pushContainer(val as object);
    }
  }

  return parts.join('');
}

function canonicalJsonFast(
  value: unknown,
  fromArray: boolean,
  active: Set<object>,
  depth: number,
): string {
  const prim = formatPrimitive(value, fromArray);
  if (prim !== null) return prim;

  if (depth >= FAST_RECURSION_DEPTH_LIMIT) {
    return canonicalJsonIterative(value, active, null, depth);
  }

  const obj = value as object;
  if (active.has(obj)) {
    throw new CanonicalJsonError(
      'CIRCULAR_REFERENCE',
      'Canonical JSON rejects circular object references',
    );
  }
  active.add(obj);

  try {
    if (Array.isArray(obj)) {
      const len = obj.length;
      if (len === 0) return '[]';
      let out = '[';
      for (let i = 0; i < len; i++) {
        if (i > 0) out += ',';
        out += canonicalJsonFast(obj[i], true, active, depth + 1);
      }
      return `${out}]`;
    }

    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record).toSorted(compareUtf16);
    let out = '{';
    let emitted = 0;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === undefined) continue;
      const val = record[key];
      if (val === undefined) continue;
      if (emitted > 0) out += ',';
      out += `${JSON.stringify(key)}:${canonicalJsonFast(val, false, active, depth + 1)}`;
      emitted += 1;
    }
    return `${out}}`;
  } finally {
    active.delete(obj);
  }
}

/**
 * Hybrid RFC-8785-compatible JSON canonicalizer (`O(N)` over AST nodes).
 * Uses a fast bounded-depth recursive path (`depth <= 64`) and switches seamlessly
 * to an explicit container-frame stack so deeply nested payloads never overflow the call stack.
 */
export function canonicalJson(root: unknown): string {
  return canonicalJsonFast(root, false, new Set<object>(), 0);
}

/**
 * Single-pass deterministic pretty-printed canonical JSON serializer.
 * Avoids `canonicalJson -> JSON.parse -> JSON.stringify` peak-memory duplication.
 */
export function canonicalJsonPretty(root: unknown, indent = 2): string {
  const indentUnit = indent > 0 ? ' '.repeat(indent) : null;
  return canonicalJsonIterative(root, new Set<object>(), indentUnit, 0);
}

export interface CompiledIgnoreTrie {
  readonly dropAll: boolean;
  readonly children: ReadonlyMap<string, CompiledIgnoreTrie>;
}

const EMPTY_TRIE: CompiledIgnoreTrie = {
  dropAll: false,
  children: new Map<string, CompiledIgnoreTrie>(),
};

function splitPath(raw: string): readonly string[] {
  return raw
    .split('.')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/**
 * Precompiles dot-delimited volatile ignore paths once into a lookup trie.
 */
export function compileIgnorePaths(ignorePaths: readonly string[]): CompiledIgnoreTrie {
  if (ignorePaths.length === 0) return EMPTY_TRIE;

  interface MutableNode {
    dropAll: boolean;
    children: Map<string, MutableNode>;
  }
  const root: MutableNode = { dropAll: false, children: new Map() };
  let hasAny = false;

  for (const raw of ignorePaths) {
    const segments = splitPath(raw);
    if (segments.length === 0) continue;
    hasAny = true;
    let cursor = root;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg === undefined) continue;
      let next = cursor.children.get(seg);
      if (next === undefined) {
        next = { dropAll: false, children: new Map() };
        cursor.children.set(seg, next);
      }
      if (i === segments.length - 1) {
        next.dropAll = true;
      }
      cursor = next;
    }
  }

  return hasAny ? root : EMPTY_TRIE;
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

interface StripFrame {
  readonly node: Record<string, unknown> | unknown[];
  readonly trie: CompiledIgnoreTrie;
  readonly keys: readonly string[] | null;
  index: number;
  changed: boolean;
  copy: Record<string, unknown> | unknown[] | null;
  pendingKey: string | number | null;
}

/**
 * Iterative copy-on-write stripper for dot-delimited volatile fields.
 * Safe against `__proto__` prototype mutation and 5,000+ level nested JSON payloads.
 */
export function stripVolatilePaths(
  value: unknown,
  ignore: readonly string[] | CompiledIgnoreTrie,
): unknown {
  const trie = Array.isArray(ignore) ? compileIgnorePaths(ignore) : (ignore as CompiledIgnoreTrie);
  if (trie.children.size === 0 || (!isPlainRecord(value) && !Array.isArray(value))) {
    return value;
  }

  const stack: StripFrame[] = [
    {
      node: value,
      trie,
      keys: Array.isArray(value) ? null : Object.keys(value),
      index: 0,
      changed: false,
      copy: null,
      pendingKey: null,
    },
  ];
  let lastResult: unknown = value;

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) break;

    if (frame.pendingKey !== null) {
      const key = frame.pendingKey;
      frame.pendingKey = null;
      const origVal = Array.isArray(frame.node)
        ? frame.node[key as number]
        : frame.node[key as string];
      if (!Object.is(lastResult, origVal) || frame.changed) {
        if (!frame.changed) {
          frame.changed = true;
          if (Array.isArray(frame.node)) {
            frame.copy = frame.node.slice(0, key as number);
          } else {
            const clone: Record<string, unknown> = {};
            const allKeys = frame.keys ?? [];
            for (let k = 0; k < frame.index - 1; k++) {
              const prevKey = allKeys[k];
              if (prevKey !== undefined && !frame.trie.children.get(prevKey)?.dropAll) {
                defineOwnDataProperty(clone, prevKey, frame.node[prevKey]);
              }
            }
            frame.copy = clone;
          }
        }
        if (Array.isArray(frame.copy)) {
          frame.copy.push(lastResult);
        } else if (frame.copy !== null) {
          defineOwnDataProperty(frame.copy, key as string, lastResult);
        }
      }
    }

    if (Array.isArray(frame.node)) {
      if (frame.index >= frame.node.length) {
        lastResult = frame.changed && frame.copy !== null ? frame.copy : frame.node;
        stack.pop();
        continue;
      }
      const idx = frame.index;
      frame.index += 1;
      const item = frame.node[idx];
      if (isPlainRecord(item) || Array.isArray(item)) {
        frame.pendingKey = idx;
        stack.push({
          node: item,
          trie: frame.trie,
          keys: Array.isArray(item) ? null : Object.keys(item),
          index: 0,
          changed: false,
          copy: null,
          pendingKey: null,
        });
      } else if (frame.changed && Array.isArray(frame.copy)) {
        frame.copy.push(item);
      }
      continue;
    }

    const keys = frame.keys ?? [];
    if (frame.index >= keys.length) {
      lastResult = frame.changed && frame.copy !== null ? frame.copy : frame.node;
      stack.pop();
      continue;
    }
    const key = keys[frame.index];
    frame.index += 1;
    if (key === undefined) continue;
    const childTrie = frame.trie.children.get(key);
    if (childTrie?.dropAll === true) {
      if (!frame.changed) {
        frame.changed = true;
        const clone: Record<string, unknown> = {};
        for (let k = 0; k < frame.index - 1; k++) {
          const prevKey = keys[k];
          if (prevKey !== undefined && frame.trie.children.get(prevKey)?.dropAll !== true) {
            defineOwnDataProperty(clone, prevKey, frame.node[prevKey]);
          }
        }
        frame.copy = clone;
      }
      continue;
    }

    const val = frame.node[key];
    if (
      childTrie !== undefined &&
      childTrie.children.size > 0 &&
      (isPlainRecord(val) || Array.isArray(val))
    ) {
      frame.pendingKey = key;
      stack.push({
        node: val,
        trie: childTrie,
        keys: Array.isArray(val) ? null : Object.keys(val),
        index: 0,
        changed: false,
        copy: null,
        pendingKey: null,
      });
    } else if (frame.changed && frame.copy !== null && !Array.isArray(frame.copy)) {
      defineOwnDataProperty(frame.copy, key, val);
    }
  }

  return lastResult;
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
  ignorePaths: readonly string[] | CompiledIgnoreTrie = [],
): MatchKey {
  const normalizedParams = stripVolatilePaths(params ?? null, ignorePaths);
  return asMatchKey(
    `{"method":${JSON.stringify(method)},"params":${canonicalJson(normalizedParams)}}`,
  );
}
