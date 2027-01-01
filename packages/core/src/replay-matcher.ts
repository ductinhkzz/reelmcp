import type {
  ExhaustionPolicy,
  JsonRpcErrorObject,
  MatchKey,
  McpTapeV1,
  RecordedNotification,
  RedactionPolicy,
  ReplayMatchMode,
  ReplayOptions,
  ReplayStats,
  TapeExchangeEntry,
} from '@ghost-alpha/reelmcp-contracts';
import {
  canonicalJson,
  compileIgnorePaths,
  computeMatchKey,
  type CompiledIgnoreTrie,
} from './canonical.js';
import type { CryptoPrfPort } from './ports.js';
import { isRedactedPlaceholder, redactValue } from './redactor.js';

/**
 * Head-cursor queue providing `O(1)` enqueue/dequeue while preserving all items
 * so `exhaustionPolicy: 'cycle'` works deterministically even for > 64 duplicates.
 */
class RingQueue<T> {
  private readonly items: T[] = [];
  private head = 0;

  enqueue(item: T): void {
    this.items.push(item);
  }

  dequeue(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const item = this.items[this.head];
    this.head += 1;
    return item;
  }

  last(): T | undefined {
    return this.items[this.items.length - 1];
  }

  reset(): void {
    this.head = 0;
  }
}

type IndexSlot = TapeExchangeEntry | RingQueue<TapeExchangeEntry>;

interface BucketState {
  readonly entries: TapeExchangeEntry[];
  firstUnconsumed: number;
}

export interface ReplayRedactionConfig {
  readonly crypto: CryptoPrfPort;
  readonly secretKey: Uint8Array;
  readonly policy?: RedactionPolicy;
}

export interface ReplayMatcherOptions extends ReplayOptions {
  readonly redaction?: ReplayRedactionConfig;
}

export type ReplayMatchResult =
  | {
      readonly matched: true;
      readonly entry: TapeExchangeEntry;
      readonly response: TapeExchangeEntry['response'];
      readonly emittedNotifications: readonly RecordedNotification[];
      readonly synthetic: boolean;
    }
  | {
      readonly matched: false;
      readonly error: JsonRpcErrorObject;
    };

const LIFECYCLE_MATCH_KEYS: Readonly<Record<string, MatchKey>> = {
  initialize: computeMatchKey('initialize', null),
  'tools/list': computeMatchKey('tools/list', null),
  'resources/list': computeMatchKey('resources/list', null),
  'prompts/list': computeMatchKey('prompts/list', null),
  ping: computeMatchKey('ping', null),
};

const SENSITIVE_KEY_NORM = new Set([
  'authorization',
  'xapikey',
  'apikey',
  'cookie',
  'setcookie',
  'password',
  'passwd',
  'pwd',
  'pin',
  'passcode',
  'otp',
  'cvv',
  'ssn',
  'secret',
  'clientsecret',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'privatekey',
  'credential',
  'credentials',
  'bearer',
  'session',
  'sessionid',
  'jwt',
  'dsn',
  'auth',
  'connectionstring',
  'databaseurl',
]);

function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[-_]/g, '');
}

function isRingQueue(slot: IndexSlot): slot is RingQueue<TapeExchangeEntry> {
  return slot instanceof RingQueue;
}

function extractToolName(method: string, params: unknown): string | undefined {
  if (method !== 'tools/call') return undefined;
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return undefined;
  const name = (params as Record<string, unknown>)['name'];
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const ka = Object.keys(ra);
  const kb = Object.keys(rb);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const key = ka[i];
    if (key === undefined || !Object.hasOwn(rb, key)) return false;
    if (!deepEqual(ra[key], rb[key])) return false;
  }
  return true;
}

/**
 * Iterative deep subset matcher (stack-safe and prototype-safe via `Object.hasOwn`).
 */
function isDeepSubsetIterative(subsetRoot: unknown, supersetRoot: unknown): boolean {
  const stack: readonly [unknown, unknown][] = [[subsetRoot, supersetRoot]];
  const work: [unknown, unknown][] = [...stack];

  while (work.length > 0) {
    const pair = work.pop();
    if (pair === undefined) break;
    const [subset, superset] = pair;
    if (Object.is(subset, superset)) continue;
    if (Array.isArray(subset)) {
      if (!Array.isArray(superset) || subset.length > superset.length) return false;
      for (let i = 0; i < subset.length; i++) {
        work.push([subset[i], superset[i]]);
      }
      continue;
    }
    if (isPlainObject(subset) && isPlainObject(superset)) {
      const keys = Object.keys(subset);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key === undefined || !Object.hasOwn(superset, key)) return false;
        work.push([subset[key], superset[key]]);
      }
      continue;
    }
    return false;
  }
  return true;
}

/**
 * Redaction-tolerant equality: non-redacted fields match strictly while fields containing
 * genuine redactor placeholders (or sensitive-key numeric values) match any live value of the same kind.
 */
function matchesRedactedTemplate(recordedRoot: unknown, liveRoot: unknown): boolean {
  const work: [unknown, unknown, boolean][] = [[recordedRoot, liveRoot, false]];

  while (work.length > 0) {
    const item = work.pop();
    if (item === undefined) break;
    const [rec, live, sensitive] = item;

    if (typeof rec === 'string' && isRedactedPlaceholder(rec)) {
      if (typeof live !== 'string') return false;
      continue;
    }
    if (typeof rec === 'number' && sensitive) {
      if (typeof live !== 'number') return false;
      continue;
    }
    if (Object.is(rec, live)) continue;

    if (Array.isArray(rec) && Array.isArray(live)) {
      if (rec.length !== live.length) return false;
      for (let i = 0; i < rec.length; i++) {
        work.push([rec[i], live[i], sensitive]);
      }
      continue;
    }
    if (isPlainObject(rec) && isPlainObject(live)) {
      const recKeys = Object.keys(rec);
      const liveKeys = Object.keys(live);
      if (recKeys.length !== liveKeys.length) return false;
      for (let i = 0; i < recKeys.length; i++) {
        const rk = recKeys[i];
        if (rk === undefined) return false;
        if (!Object.hasOwn(live, rk)) return false;
        const childSensitive = sensitive || SENSITIVE_KEY_NORM.has(normalizeKey(rk));
        work.push([rec[rk], live[rk], childSensitive]);
      }
      continue;
    }
    return false;
  }
  return true;
}

function computeArgDiff(expected: unknown, actual: unknown): Record<string, unknown> {
  if (!isPlainObject(expected) || !isPlainObject(actual)) {
    return { expected: expected ?? null, actual: actual ?? null };
  }
  const missing: string[] = [];
  const changed: Record<string, { expected: unknown; actual: unknown }> = {};
  const extra: string[] = [];

  for (const key of Object.keys(expected)) {
    if (!Object.hasOwn(actual, key)) {
      missing.push(key);
    } else if (!deepEqual(expected[key], actual[key])) {
      defineOwnDataProperty(changed, key, { expected: expected[key], actual: actual[key] });
    }
  }
  for (const key of Object.keys(actual)) {
    if (!Object.hasOwn(expected, key)) {
      extra.push(key);
    }
  }
  return { missing, changed, extra };
}

function makeToolBucketKey(method: string, toolName: string | undefined): string {
  return toolName !== undefined ? `${method}:${toolName}` : method;
}

/**
 * Memory-lean `O(1)` amortized exact/canonical/redaction-aware replay matcher.
 * - Avoids `RingQueue` allocation for unique lookup keys.
 * - Uses a compact `Uint8Array` bitset for consumed entry tracking (`1.25 KB` for 10,000 entries).
 * - Supports optional Agent Retry-Loop Guard (`-32009 LOOP_GUARD_EXCEEDED`).
 */
export class ReplayMatcher {
  private readonly matchMode: ReplayMatchMode;
  private readonly exhaustionPolicy: ExhaustionPolicy;
  private readonly ignoreTrie: CompiledIgnoreTrie;
  private readonly hasIgnorePaths: boolean;
  private readonly redactionConfig: ReplayRedactionConfig | undefined;
  private readonly maxConsecutiveIdenticalCalls: number | undefined;
  private readonly maxTotalCalls: number | undefined;

  private readonly exactIndex = new Map<MatchKey, IndexSlot>();
  private readonly consumedSingleSeqs = new Set<number>();
  private readonly firstByBucket = new Map<string, TapeExchangeEntry>();
  private readonly toolBuckets: Map<string, BucketState> | null;
  private readonly orderedExchanges: TapeExchangeEntry[] | null;
  private readonly totalExchanges: number;
  private readonly consumedBits: Uint8Array;
  private uniqueConsumedCount = 0;

  private sequenceCursor = 0;
  private matchedCount = 0;
  private missCount = 0;
  private totalCalls = 0;
  private chaosInjectedCount = 0;
  private lastCallFingerprint: string | null = null;
  private consecutiveIdenticalCount = 0;

  constructor(
    private readonly tape: McpTapeV1,
    options: ReplayMatcherOptions = {},
  ) {
    this.matchMode = options.matchMode ?? 'canonical-args';
    this.exhaustionPolicy = options.exhaustionPolicy ?? 'error-miss';
    const rawIgnorePaths = options.ignoreArgPaths ?? [];
    this.hasIgnorePaths = rawIgnorePaths.length > 0;
    this.ignoreTrie = compileIgnorePaths(rawIgnorePaths);
    this.redactionConfig = options.redaction;
    this.maxConsecutiveIdenticalCalls = options.maxConsecutiveIdenticalCalls;
    this.maxTotalCalls = options.maxTotalCalls;

    const needFullBuckets =
      this.matchMode === 'fuzzy-subset' ||
      (tape.session.redaction.enabled && this.redactionConfig === undefined);
    this.toolBuckets = needFullBuckets ? new Map<string, BucketState>() : null;
    this.orderedExchanges = this.matchMode === 'sequence' ? [] : null;

    let maxSeq = 0;
    let exchangeCount = 0;

    for (const entry of tape.session.entries) {
      if (entry.kind !== 'exchange') continue;
      exchangeCount += 1;
      if (entry.seq > maxSeq) maxSeq = entry.seq;

      if (this.orderedExchanges !== null) {
        this.orderedExchanges.push(entry);
      }

      // Reuse precomputed `entry.matchKey` when no volatile ignore overrides are provided.
      const indexKey =
        this.matchMode === 'exact' || !this.hasIgnorePaths
          ? entry.matchKey
          : computeMatchKey(entry.method, entry.request.params, this.ignoreTrie);

      const existingSlot = this.exactIndex.get(indexKey);
      if (existingSlot === undefined) {
        this.exactIndex.set(indexKey, entry);
      } else if (isRingQueue(existingSlot)) {
        existingSlot.enqueue(entry);
      } else {
        const queue = new RingQueue<TapeExchangeEntry>();
        queue.enqueue(existingSlot);
        queue.enqueue(entry);
        this.exactIndex.set(indexKey, queue);
      }

      const bucketKey = makeToolBucketKey(entry.method, entry.toolName);
      if (!this.firstByBucket.has(bucketKey)) {
        this.firstByBucket.set(bucketKey, entry);
      }
      if (this.toolBuckets !== null) {
        const state = this.toolBuckets.get(bucketKey);
        if (state !== undefined) {
          state.entries.push(entry);
        } else {
          this.toolBuckets.set(bucketKey, { entries: [entry], firstUnconsumed: 0 });
        }
      }
    }

    this.totalExchanges = exchangeCount;
    this.consumedBits = new Uint8Array(Math.ceil((maxSeq + 1) / 8));
  }

  recordChaosInjection(): void {
    this.chaosInjectedCount += 1;
  }

  reset(): void {
    this.consumedBits.fill(0);
    this.consumedSingleSeqs.clear();
    this.uniqueConsumedCount = 0;
    this.sequenceCursor = 0;
    this.matchedCount = 0;
    this.missCount = 0;
    this.totalCalls = 0;
    this.chaosInjectedCount = 0;
    this.lastCallFingerprint = null;
    this.consecutiveIdenticalCount = 0;
    for (const slot of this.exactIndex.values()) {
      if (isRingQueue(slot)) slot.reset();
    }
    if (this.toolBuckets !== null) {
      for (const state of this.toolBuckets.values()) {
        state.firstUnconsumed = 0;
      }
    }
  }

  match(method: string, params: unknown): ReplayMatchResult {
    this.totalCalls += 1;

    if (this.maxTotalCalls !== undefined && this.totalCalls > this.maxTotalCalls) {
      this.missCount += 1;
      return {
        matched: false,
        error: {
          code: -32009,
          message: `LOOP_GUARD_EXCEEDED: Total calls (${this.totalCalls}) exceeded limit (${this.maxTotalCalls})`,
          data: { reason: 'maxTotalCalls', totalCalls: this.totalCalls, limit: this.maxTotalCalls },
        },
      };
    }

    if (this.maxConsecutiveIdenticalCalls !== undefined) {
      const fingerprint = this.computeFingerprintSafe(method, params);
      if (fingerprint === this.lastCallFingerprint) {
        this.consecutiveIdenticalCount += 1;
      } else {
        this.lastCallFingerprint = fingerprint;
        this.consecutiveIdenticalCount = 1;
      }
      if (this.consecutiveIdenticalCount > this.maxConsecutiveIdenticalCalls) {
        this.missCount += 1;
        return {
          matched: false,
          error: {
            code: -32009,
            message: `LOOP_GUARD_EXCEEDED: ${this.consecutiveIdenticalCount} consecutive identical calls to "${method}" (limit: ${this.maxConsecutiveIdenticalCalls})`,
            data: {
              reason: 'maxConsecutiveIdenticalCalls',
              method,
              consecutiveCount: this.consecutiveIdenticalCount,
              limit: this.maxConsecutiveIdenticalCalls,
            },
          },
        };
      }
    }

    const toolName = extractToolName(method, params);
    const matchedEntry = this.findEntry(method, toolName, params);

    if (matchedEntry !== undefined) {
      this.matchedCount += 1;
      this.markConsumed(matchedEntry.seq);
      return {
        matched: true,
        entry: matchedEntry,
        response: matchedEntry.response,
        emittedNotifications: matchedEntry.emittedNotifications,
        synthetic: false,
      };
    }

    const synthetic = this.synthesizeLifecycle(method);
    if (synthetic !== undefined) {
      this.matchedCount += 1;
      return synthetic;
    }

    this.missCount += 1;
    const nearest = this.firstByBucket.get(makeToolBucketKey(method, toolName));
    return {
      matched: false,
      error: {
        code: -32004,
        message: `TAPE_MISS: No recorded exchange matched "${method}"${toolName !== undefined ? ` (tool "${toolName}")` : ''}`,
        data: {
          method,
          ...(toolName !== undefined ? { toolName } : {}),
          matchMode: this.matchMode,
          ...(nearest !== undefined
            ? {
                nearestSeq: nearest.seq,
                nearestArgsDiff: computeArgDiff(nearest.request.params, params),
              }
            : {}),
        },
      },
    };
  }

  getStats(): ReplayStats {
    return {
      matchedCount: this.matchedCount,
      missCount: this.missCount,
      chaosInjectedCount: this.chaosInjectedCount,
      remainingExchanges: Math.max(0, this.totalExchanges - this.uniqueConsumedCount),
    };
  }

  private computeFingerprintSafe(method: string, params: unknown): string {
    try {
      return `${method}:${canonicalJson(params ?? null)}`;
    } catch {
      return `${method}:${String(params)}`;
    }
  }

  private isConsumed(seq: number): boolean {
    const byteIdx = seq >>> 3;
    const mask = 1 << (seq & 7);
    return ((this.consumedBits[byteIdx] ?? 0) & mask) !== 0;
  }

  private markConsumed(seq: number): void {
    const byteIdx = seq >>> 3;
    const mask = 1 << (seq & 7);
    const cur = this.consumedBits[byteIdx] ?? 0;
    if ((cur & mask) === 0) {
      this.consumedBits[byteIdx] = cur | mask;
      this.uniqueConsumedCount += 1;
    }
  }

  private clearConsumed(seq: number): void {
    const byteIdx = seq >>> 3;
    const mask = 1 << (seq & 7);
    const cur = this.consumedBits[byteIdx] ?? 0;
    if ((cur & mask) !== 0) {
      this.consumedBits[byteIdx] = cur & ~mask;
      this.uniqueConsumedCount = Math.max(0, this.uniqueConsumedCount - 1);
    }
  }

  private findEntry(
    method: string,
    toolName: string | undefined,
    params: unknown,
  ): TapeExchangeEntry | undefined {
    if (this.matchMode === 'sequence') {
      return this.matchSequence();
    }
    if (this.matchMode === 'fuzzy-subset') {
      return this.matchFuzzySubset(method, toolName, params);
    }
    return this.matchIndexedKey(method, toolName, params);
  }

  private consumeFromSlot(slot: IndexSlot): TapeExchangeEntry | undefined {
    if (!isRingQueue(slot)) {
      if (!this.consumedSingleSeqs.has(slot.seq)) {
        this.consumedSingleSeqs.add(slot.seq);
        return slot;
      }
      if (this.exhaustionPolicy === 'repeat-last' || this.exhaustionPolicy === 'cycle') {
        return slot;
      }
      return undefined;
    }

    const next = slot.dequeue();
    if (next !== undefined) return next;
    if (this.exhaustionPolicy === 'repeat-last') {
      return slot.last();
    }
    if (this.exhaustionPolicy === 'cycle') {
      slot.reset();
      return slot.dequeue();
    }
    return undefined;
  }

  private matchIndexedKey(
    method: string,
    toolName: string | undefined,
    params: unknown,
  ): TapeExchangeEntry | undefined {
    const key =
      this.matchMode === 'exact'
        ? computeMatchKey(method, params)
        : computeMatchKey(method, params, this.ignoreTrie);
    const directSlot = this.exactIndex.get(key);
    if (directSlot !== undefined) {
      return this.consumeFromSlot(directSlot);
    }

    // P0 round-trip fix for redacted tapes:
    if (this.tape.session.redaction.enabled) {
      if (this.redactionConfig !== undefined) {
        const { value: redactedParams } = redactValue(
          params,
          this.redactionConfig.crypto,
          this.redactionConfig.secretKey,
          this.redactionConfig.policy,
        );
        const redactedKey =
          this.matchMode === 'exact'
            ? computeMatchKey(method, redactedParams)
            : computeMatchKey(method, redactedParams, this.ignoreTrie);
        const slot = this.exactIndex.get(redactedKey);
        if (slot !== undefined) {
          return this.consumeFromSlot(slot);
        }
      } else if (this.toolBuckets !== null) {
        const state = this.toolBuckets.get(makeToolBucketKey(method, toolName));
        if (state !== undefined) {
          for (let i = state.firstUnconsumed; i < state.entries.length; i++) {
            const entry = state.entries[i];
            if (entry === undefined || this.isConsumed(entry.seq)) {
              if (i === state.firstUnconsumed) state.firstUnconsumed = i + 1;
              continue;
            }
            if (matchesRedactedTemplate(entry.request.params, params)) {
              return entry;
            }
          }
          if (this.exhaustionPolicy === 'repeat-last') {
            for (let i = state.entries.length - 1; i >= 0; i--) {
              const entry = state.entries[i];
              if (entry !== undefined && matchesRedactedTemplate(entry.request.params, params)) {
                return entry;
              }
            }
          }
          if (this.exhaustionPolicy === 'cycle') {
            for (const entry of state.entries) this.clearConsumed(entry.seq);
            state.firstUnconsumed = 0;
            for (const entry of state.entries) {
              if (matchesRedactedTemplate(entry.request.params, params)) return entry;
            }
          }
        }
      }
    }

    return undefined;
  }

  private matchSequence(): TapeExchangeEntry | undefined {
    const ordered = this.orderedExchanges;
    if (ordered === null || ordered.length === 0) return undefined;
    const entry = ordered[this.sequenceCursor];
    if (entry !== undefined) {
      this.sequenceCursor += 1;
      return entry;
    }
    if (this.exhaustionPolicy === 'repeat-last') {
      return ordered[ordered.length - 1];
    }
    if (this.exhaustionPolicy === 'cycle') {
      this.sequenceCursor = 1;
      return ordered[0];
    }
    return undefined;
  }

  private matchFuzzySubset(
    method: string,
    toolName: string | undefined,
    params: unknown,
  ): TapeExchangeEntry | undefined {
    const state = this.toolBuckets?.get(makeToolBucketKey(method, toolName));
    if (state === undefined || state.entries.length === 0) return undefined;

    for (let i = state.firstUnconsumed; i < state.entries.length; i++) {
      const entry = state.entries[i];
      if (entry === undefined) continue;
      if (this.isConsumed(entry.seq)) {
        if (i === state.firstUnconsumed) state.firstUnconsumed = i + 1;
        continue;
      }
      if (isDeepSubsetIterative(entry.request.params, params)) {
        return entry;
      }
    }

    if (this.exhaustionPolicy === 'repeat-last') {
      for (let i = state.entries.length - 1; i >= 0; i--) {
        const entry = state.entries[i];
        if (entry !== undefined && isDeepSubsetIterative(entry.request.params, params)) {
          return entry;
        }
      }
    }
    if (this.exhaustionPolicy === 'cycle') {
      for (const entry of state.entries) {
        this.clearConsumed(entry.seq);
      }
      state.firstUnconsumed = 0;
      for (const entry of state.entries) {
        if (isDeepSubsetIterative(entry.request.params, params)) {
          return entry;
        }
      }
    }
    return undefined;
  }

  private synthesizeLifecycle(method: string): ReplayMatchResult | undefined {
    const { capabilitiesSnapshot, protocolVersion, serverInfo } = this.tape.session;
    let result: unknown;
    switch (method) {
      case 'initialize':
        result = {
          protocolVersion,
          capabilities: {
            tools: capabilitiesSnapshot.tools.length > 0 ? {} : undefined,
            resources: capabilitiesSnapshot.resources.length > 0 ? {} : undefined,
            prompts: capabilitiesSnapshot.prompts.length > 0 ? {} : undefined,
          },
          serverInfo,
        };
        break;
      case 'tools/list':
        result = { tools: capabilitiesSnapshot.tools };
        break;
      case 'resources/list':
        result = { resources: capabilitiesSnapshot.resources };
        break;
      case 'prompts/list':
        result = { prompts: capabilitiesSnapshot.prompts };
        break;
      case 'ping':
        result = {};
        break;
      default:
        return undefined;
    }

    return {
      matched: true,
      synthetic: true,
      emittedNotifications: [],
      response: { status: 'result', result },
      entry: {
        kind: 'exchange',
        seq: -1,
        direction: 'client->server',
        method,
        matchKey: LIFECYCLE_MATCH_KEYS[method] ?? computeMatchKey(method, null),
        request: {},
        response: { status: 'result', result },
        emittedNotifications: [],
      },
    };
  }
}
