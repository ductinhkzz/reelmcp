import type { ChaosConfig, ChaosFault } from '@ghost-alpha/mcp-replay-contracts';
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

/**
 * Seeded deterministic chaos/fault injection engine for reproducible CI resilience testing.
 */
export class ChaosEngine {
  private readonly seedBytes: Uint8Array;

  constructor(
    private readonly config: ChaosConfig,
    private readonly crypto: CryptoPrfPort,
  ) {
    this.seedBytes = UTF8_ENCODER.encode(config.seed);
  }

  evaluate(method: string, toolName: string | undefined, callIndex: number): ChaosDecision {
    for (let i = 0; i < this.config.rules.length; i++) {
      const rule = this.config.rules[i];
      if (rule === undefined) continue;
      if (rule.method !== undefined && rule.method !== method) continue;
      if (rule.toolPattern !== undefined) {
        if (toolName === undefined || !matchGlob(rule.toolPattern, toolName)) continue;
      }
      if (rule.callIndices !== undefined && !rule.callIndices.includes(callIndex)) continue;

      const ruleId = rule.id ?? `rule-${i}`;
      const draw = this.deriveUnitFloat(ruleId, method, toolName, callIndex);
      if (rule.probability !== undefined && draw >= rule.probability) continue;

      if (rule.fault.kind === 'latency_spike') {
        const min = Math.min(rule.fault.minMs, rule.fault.maxMs);
        const max = Math.max(rule.fault.minMs, rule.fault.maxMs);
        const latencyDraw = this.deriveUnitFloat(`${ruleId}:latency`, method, toolName, callIndex);
        const resolvedLatencyMs = min + Math.floor(latencyDraw * (max - min + 1));
        return { kind: 'inject', ruleId, fault: rule.fault, resolvedLatencyMs };
      }

      return { kind: 'inject', ruleId, fault: rule.fault };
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
