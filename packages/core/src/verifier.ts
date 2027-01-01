import type { McpTapeV1, VerifyFinding, VerifyReport } from '@ghost-alpha/mcp-replay-contracts';
import { computeTapeDigest } from './canonical.js';
import type { CryptoPrfPort } from './ports.js';
import { scanResidualSecrets } from './redactor.js';

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const UTF8_ENCODER = new TextEncoder();

export interface VerifyTapeOptions {
  readonly canaries?: readonly string[];
  readonly scanSecrets?: boolean;
}

/**
 * Pure, browser-portable RFC-4648 Base64 encoder for UTF-8 strings (zero `Buffer` dependency).
 */
function toBase64Utf8(text: string): string {
  const bytes = UTF8_ENCODER.encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >>> 18) & 0x3f] ?? '';
    out += BASE64_ALPHABET[(triple >>> 12) & 0x3f] ?? '';
    out += i + 1 < bytes.length ? (BASE64_ALPHABET[(triple >>> 6) & 0x3f] ?? '') : '=';
    out += i + 2 < bytes.length ? (BASE64_ALPHABET[triple & 0x3f] ?? '') : '=';
  }
  return out;
}

interface CanaryNeedle {
  readonly encoding: 'raw' | 'url' | 'base64';
  readonly value: string;
}

function expandCanaries(rawCanaries: readonly string[]): readonly CanaryNeedle[] {
  const needles: CanaryNeedle[] = [];
  const seen = new Set<string>();
  const add = (encoding: CanaryNeedle['encoding'], value: string): void => {
    if (value.length === 0) return;
    const key = `${encoding}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    needles.push({ encoding, value });
  };

  for (const raw of rawCanaries) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    add('raw', trimmed);
    const urlEncoded = encodeURIComponent(trimmed);
    if (urlEncoded !== trimmed) {
      add('url', urlEncoded);
    }
    const base64 = toBase64Utf8(trimmed);
    add('base64', base64);
  }
  return needles;
}

function tryParseJsonString(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length < 2) return undefined;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (!((first === '{' && last === '}') || (first === '[' && last === ']'))) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

export function verifyTape(
  tape: McpTapeV1,
  crypto: CryptoPrfPort,
  options: VerifyTapeOptions = {},
): VerifyReport {
  const findings: VerifyFinding[] = [];
  const actualDigest = computeTapeDigest(tape.session, crypto);
  const digestValid = actualDigest === tape.digest;

  if (!digestValid) {
    findings.push({
      kind: 'digest_mismatch',
      path: '$.digest',
      message: `Digest mismatch: expected ${tape.digest}, computed ${actualDigest}`,
    });
  }

  let residualSecretCount = 0;
  if (options.scanSecrets !== false) {
    const residualHits = scanResidualSecrets(tape.session, '$.session');
    residualSecretCount = residualHits.length;
    for (const hit of residualHits) {
      findings.push({
        kind: 'residual_secret',
        path: hit.path,
        category: hit.category,
        message: hit.message,
      });
    }
  }

  let canaryLeakCount = 0;
  const needles = expandCanaries(options.canaries ?? []);
  if (needles.length > 0) {
    const scanNode = (node: unknown, path: string): void => {
      if (node === null || node === undefined) return;
      if (typeof node === 'string') {
        for (const needle of needles) {
          if (node.includes(needle.value)) {
            canaryLeakCount += 1;
            findings.push({
              kind: 'canary_leak',
              path,
              encoding: needle.encoding,
              message: `Found leaked canary value (${needle.encoding}-encoded)`,
            });
          }
        }
        const nested = tryParseJsonString(node);
        if (nested !== undefined) {
          scanNode(nested, `${path}<json>`);
        }
        return;
      }
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          scanNode(node[i], `${path}[${i}]`);
        }
        return;
      }
      if (typeof node === 'object') {
        const record = node as Record<string, unknown>;
        for (const key of Object.keys(record)) {
          scanNode(record[key], `${path}.${key}`);
        }
      }
    };

    scanNode(tape.session, '$.session');
  }

  return {
    passed: digestValid && residualSecretCount === 0 && canaryLeakCount === 0,
    digestValid,
    expectedDigest: tape.digest,
    actualDigest,
    residualSecretCount,
    canaryLeakCount,
    findings,
  };
}
