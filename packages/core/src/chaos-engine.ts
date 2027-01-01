import type { ChaosConfig, ChaosFault } from '@ghost-alpha/reelmcp-contracts';
import type { CryptoPrfPort } from './ports.js';

const UTF8_ENCODER = new TextEncoder();

export type ChaosDecision =
  | { readonly kind: 'pass' }
  | {
      readonly kind: 'inject';
      readonly ruleId: string;
      readonly fault: ChaosFault;
      readonly resolvedLatencyMs?: number;
    };

type GlobMatcher =
  | { readonly kind: 'any' }
  | { readonly kind: 'exact'; readonly value: string }
  | { readonly kind: 'prefix'; readonly value: string }
  | { readonly kind: 'suffix'; readonly value: string }
  | { readonly kind: 'glob'; readonly pattern: string };

interface CompiledChaosRule {
  readonly ruleId: string;
  readonly method: string | undefined;
  readonly toolMatcher: GlobMatcher | null;
  readonly callIndexSet: ReadonlySet<number> | null;
  readonly probability: number | undefined;
  readonly fault: ChaosFault;
}

/**
 * Deterministic `mulberry32` PRNG step returning a uniform float in `[0, 1)`.
 */
function mulberry32Next(seedState: number): number {
  let t = (seedState + 0x6d2b79f5) | 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
}

/**
 * Linear two-pointer wildcard matcher supporting `*` with zero regex backtracking.
 */
function matchGlob(pattern: string, value: string): boolean {
  let p = 0;
  let v = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (v < value.length) {
    if (p < pattern.length && pattern[p] === value[v]) {
      p += 1;
      v += 1;
    } else if (p < pattern.length && pattern[p] === '*') {
      starIdx = p;
      matchIdx = v;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      v = matchIdx;
    } else {
      return false;
    }
  }

  while (p < pattern.length && pattern[p] === '*') {
    p += 1;
  }
  return p === pattern.length;
}

function compileGlob(raw: string): GlobMatcher {
  if (raw === '*') return { kind: 'any' };
  const firstStar = raw.indexOf('*');
  if (firstStar === -1) return { kind: 'exact', value: raw };
  const lastStar = raw.lastIndexOf('*');
  if (firstStar === lastStar) {
    if (firstStar === raw.length - 1) return { kind: 'prefix', value: raw.slice(0, -1) };
    if (firstStar === 0) return { kind: 'suffix', value: raw.slice(1) };
  }
  return { kind: 'glob', pattern: raw };
}

function testGlob(matcher: GlobMatcher, value: string): boolean {
  switch (matcher.kind) {
    case 'any':
      return true;
    case 'exact':
      return value === matcher.value;
    case 'prefix':
      return value.startsWith(matcher.value);
    case 'suffix':
      return value.endsWith(matcher.value);
    case 'glob':
      return matchGlob(matcher.pattern, value);
  }
}

/**
 * Seeded deterministic chaos/fault injection engine for reproducible CI resilience testing.
 * Precompiles tool globs & call index sets and skips HMAC calls for unconditional rules.
 */
export class ChaosEngine {
  private readonly seedBytes: Uint8Array;
  private readonly rules: readonly CompiledChaosRule[];

  constructor(
    config: ChaosConfig,
    private readonly crypto: CryptoPrfPort,
  ) {
    this.seedBytes = UTF8_ENCODER.encode(config.seed);
    this.rules = config.rules.map((rule, i) => ({
      ruleId: rule.id ?? `rule-${i}`,
      method: rule.method,
      toolMatcher: rule.toolPattern !== undefined ? compileGlob(rule.toolPattern) : null,
      callIndexSet: rule.callIndices !== undefined ? new Set(rule.callIndices) : null,
      probability: rule.probability,
      fault: rule.fault,
    }));
  }

  evaluate(method: string, toolName: string | undefined, callIndex: number): ChaosDecision {
    for (let i = 0; i < this.rules.length; i++) {
      const rule = this.rules[i];
      if (rule === undefined) continue;
      if (rule.method !== undefined && rule.method !== method) continue;
      if (rule.toolMatcher !== null) {
        if (toolName === undefined || !testGlob(rule.toolMatcher, toolName)) continue;
      }
      if (rule.callIndexSet !== null && !rule.callIndexSet.has(callIndex)) continue;

      if (rule.probability !== undefined) {
        if (rule.probability <= 0) continue;
        if (rule.probability < 1) {
          const draw = this.deriveUnitFloat(rule.ruleId, method, toolName, callIndex);
          if (draw >= rule.probability) continue;
        }
      }

      if (rule.fault.kind === 'latency_spike') {
        const min = Math.min(rule.fault.minMs, rule.fault.maxMs);
        const max = Math.max(rule.fault.minMs, rule.fault.maxMs);
        if (min === max) {
          return { kind: 'inject', ruleId: rule.ruleId, fault: rule.fault, resolvedLatencyMs: min };
        }
        const latencyDraw = this.deriveUnitFloat(
          `${rule.ruleId}:latency`,
          method,
          toolName,
          callIndex,
        );
        const resolvedLatencyMs = min + Math.floor(latencyDraw * (max - min + 1));
        return { kind: 'inject', ruleId: rule.ruleId, fault: rule.fault, resolvedLatencyMs };
      }

      return { kind: 'inject', ruleId: rule.ruleId, fault: rule.fault };
    }

    return { kind: 'pass' };
  }

  private deriveUnitFloat(
    ruleId: string,
    method: string,
    toolName: string | undefined,
    callIndex: number,
  ): number {
    const label = `${ruleId}:${method}:${toolName ?? ''}:${callIndex}`;
    const mac = this.crypto.hmacSha256(this.seedBytes, UTF8_ENCODER.encode(label));
    const seedInt =
      (((mac[0] ?? 0) << 24) | ((mac[1] ?? 0) << 16) | ((mac[2] ?? 0) << 8) | (mac[3] ?? 0)) >>> 0;
    return mulberry32Next(seedInt);
  }
}
