import type {
  ExhaustionPolicy,
  JsonRpcErrorObject,
  MatchKey,
  McpTapeV1,
  RecordedNotification,
  ReplayMatchMode,
  ReplayOptions,
  ReplayStats,
  TapeExchangeEntry,
} from '@ghost-alpha/mcp-replay-contracts';
import { computeMatchKey } from './canonical.js';

/**
 * Head-cursor queue providing `O(1)` amortized enqueue/dequeue without `Array.shift()`.
 */
class RingQueue<T> {
  private readonly items: T[] = [];
  private head = 0;

  get size(): number {
    return this.items.length - this.head;
  }

  enqueue(item: T): void {
    this.items.push(item);
  }

  dequeue(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const item = this.items[this.head];
    this.head += 1;
    if (this.head > 64 && this.head * 2 >= this.items.length) {
      this.items.splice(0, this.head);
      this.head = 0;
    }
    return item;
  }

  last(): T | undefined {
    return this.items[this.items.length - 1];
  }

  reset(): void {
    this.head = 0;
  }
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

function extractToolName(method: string, params: unknown): string | undefined {
  if (method !== 'tools/call') return undefined;
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return undefined;
  const name = (params as Record<string, unknown>)['name'];
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Deep subset test: every key present in `subset` must exist in `superset` with equal value.
 */
function isDeepSubset(subset: unknown, superset: unknown): boolean {
  if (Object.is(subset, superset)) return true;
  if (Array.isArray(subset)) {
    if (!Array.isArray(superset) || subset.length > superset.length) return false;
    for (let i = 0; i < subset.length; i++) {
      if (!isDeepSubset(subset[i], superset[i])) return false;
    }
    return true;
  }
  if (isPlainObject(subset) && isPlainObject(superset)) {
    for (const key of Object.keys(subset)) {
      if (!(key in superset)) return false;
      if (!isDeepSubset(subset[key], superset[key])) return false;
    }
    return true;
  }
  return false;
}

function computeArgDiff(expected: unknown, actual: unknown): Record<string, unknown> {
  if (!isPlainObject(expected) || !isPlainObject(actual)) {
    return { expected: expected ?? null, actual: actual ?? null };
  }
  const missing: string[] = [];
  const changed: Record<string, { expected: unknown; actual: unknown }> = {};
  const extra: string[] = [];

  for (const key of Object.keys(expected)) {
    if (!(key in actual)) {
      missing.push(key);
    } else if (JSON.stringify(expected[key]) !== JSON.stringify(actual[key])) {
      changed[key] = { expected: expected[key], actual: actual[key] };
    }
  }
  for (const key of Object.keys(actual)) {
    if (!(key in expected)) {
      extra.push(key);
    }
  }
  return { missing, changed, extra };
}

function makeToolBucketKey(method: string, toolName: string | undefined): string {
  return toolName !== undefined ? `${method}:${toolName}` : method;
}

/**
 * Deterministic `O(1)` amortized exact/canonical replay matcher backed by `Map<MatchKey, RingQueue>`.
 */
export class ReplayMatcher {
  private readonly matchMode: ReplayMatchMode;
  private readonly exhaustionPolicy: ExhaustionPolicy;
  private readonly ignoreArgPaths: readonly string[];
  private readonly exactIndex = new Map<MatchKey, RingQueue<TapeExchangeEntry>>();
  private readonly toolBucketIndex = new Map<string, TapeExchangeEntry[]>();
  private readonly consumedSeqs = new Set<number>();
  private readonly orderedExchanges: TapeExchangeEntry[] = [];
  private sequenceCursor = 0;
  private matchedCount = 0;
  private missCount = 0;
  private chaosInjectedCount = 0;

  constructor(
    private readonly tape: McpTapeV1,
    options: ReplayOptions = {},
  ) {
    this.matchMode = options.matchMode ?? 'canonical-args';
    this.exhaustionPolicy = options.exhaustionPolicy ?? 'error-miss';
    this.ignoreArgPaths = options.ignoreArgPaths ?? [];

    for (const entry of tape.session.entries) {
      if (entry.kind !== 'exchange') continue;
      this.orderedExchanges.push(entry);

      const indexKey =
        this.matchMode === 'exact'
          ? entry.matchKey
          : computeMatchKey(entry.method, entry.request.params, this.ignoreArgPaths);

      const queue = this.exactIndex.get(indexKey);
      if (queue !== undefined) {
        queue.enqueue(entry);
      } else {
        const nextQueue = new RingQueue<TapeExchangeEntry>();
        nextQueue.enqueue(entry);
        this.exactIndex.set(indexKey, nextQueue);
      }

      const bucketKey = makeToolBucketKey(entry.method, entry.toolName);
      const bucket = this.toolBucketIndex.get(bucketKey);
      if (bucket !== undefined) {
        bucket.push(entry);
      } else {
        this.toolBucketIndex.set(bucketKey, [entry]);
      }
    }
  }

  recordChaosInjection(): void {
    this.chaosInjectedCount += 1;
  }

  match(method: string, params: unknown): ReplayMatchResult {
    const toolName = extractToolName(method, params);
    const matchedEntry = this.findEntry(method, toolName, params);

    if (matchedEntry !== undefined) {
      this.matchedCount += 1;
      this.consumedSeqs.add(matchedEntry.seq);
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
    const bucket = this.toolBucketIndex.get(makeToolBucketKey(method, toolName));
    const nearest = bucket?.[0];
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
    const remainingExchanges = Math.max(0, this.orderedExchanges.length - this.consumedSeqs.size);
    return {
      matchedCount: this.matchedCount,
      missCount: this.missCount,
      chaosInjectedCount: this.chaosInjectedCount,
      remainingExchanges,
    };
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
    return this.matchIndexedKey(method, params);
  }

  private matchIndexedKey(method: string, params: unknown): TapeExchangeEntry | undefined {
    const key =
      this.matchMode === 'exact'
        ? computeMatchKey(method, params, [])
        : computeMatchKey(method, params, this.ignoreArgPaths);
    const queue = this.exactIndex.get(key);
    if (queue === undefined) return undefined;

    const next = queue.dequeue();
    if (next !== undefined) return next;

    if (this.exhaustionPolicy === 'repeat-last') {
      return queue.last();
    }
    if (this.exhaustionPolicy === 'cycle') {
      queue.reset();
      return queue.dequeue();
    }
    return undefined;
  }

  private matchSequence(): TapeExchangeEntry | undefined {
    if (this.orderedExchanges.length === 0) return undefined;
    const entry = this.orderedExchanges[this.sequenceCursor];
    if (entry !== undefined) {
      this.sequenceCursor += 1;
      return entry;
    }
    if (this.exhaustionPolicy === 'repeat-last') {
      return this.orderedExchanges[this.orderedExchanges.length - 1];
    }
    if (this.exhaustionPolicy === 'cycle') {
      this.sequenceCursor = 1;
      return this.orderedExchanges[0];
    }
    return undefined;
  }

  private matchFuzzySubset(
    method: string,
    toolName: string | undefined,
    params: unknown,
  ): TapeExchangeEntry | undefined {
    const bucket = this.toolBucketIndex.get(makeToolBucketKey(method, toolName));
    if (bucket === undefined || bucket.length === 0) return undefined;

    for (const entry of bucket) {
      if (this.consumedSeqs.has(entry.seq)) continue;
      if (isDeepSubset(entry.request.params, params)) {
        return entry;
      }
    }

    if (this.exhaustionPolicy === 'repeat-last') {
      for (let i = bucket.length - 1; i >= 0; i--) {
        const entry = bucket[i];
        if (entry !== undefined && isDeepSubset(entry.request.params, params)) {
          return entry;
        }
      }
    }
    if (this.exhaustionPolicy === 'cycle') {
      for (const entry of bucket) {
        if (isDeepSubset(entry.request.params, params)) {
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
        matchKey: computeMatchKey(method, null, []),
        request: {},
        response: { status: 'result', result },
        emittedNotifications: [],
      },
    };
  }
}
