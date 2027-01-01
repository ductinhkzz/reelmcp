import type { McpTapeV1, VerifyFinding, VerifyReport } from '@ghost-alpha/reelmcp-contracts';
import { computeTapeDigest } from './canonical.js';
import type { CryptoPrfPort } from './ports.js';
import { scanStringForSecrets, type ResidualSecretHit } from './redactor.js';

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

function toBase64UrlUnpadded(base64: string): string {
  return base64.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

interface CanaryNeedle {
  readonly encoding: 'raw' | 'url' | 'base64' | 'base64url';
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
      const lowerUrlEncoded = urlEncoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (lowerUrlEncoded !== urlEncoded) {
        add('url', lowerUrlEncoded);
      }
    }
    const base64 = toBase64Utf8(trimmed);
    add('base64', base64);
    const b64Url = toBase64UrlUnpadded(base64);
    if (b64Url !== base64) {
      add('base64url', b64Url);
    }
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

/**
 * Single-pass iterative verifier inspecting BOTH `tape.session` AND `tape.telemetry`
 * (object keys, string values, and nested JSON strings) for digest tampering, residual
 * secrets, and raw/url/base64/base64url-encoded canary leaks.
 */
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

  const scanSecrets = options.scanSecrets !== false;
  const needles = expandCanaries(options.canaries ?? []);
  let residualSecretCount = 0;
  let canaryLeakCount = 0;

  if (scanSecrets || needles.length > 0) {
    const residualHits: ResidualSecretHit[] = [];

    const checkText = (text: string, path: string): void => {
      if (needles.length > 0) {
        for (let i = 0; i < needles.length; i++) {
          const needle = needles[i];
          if (needle !== undefined && text.includes(needle.value)) {
            canaryLeakCount += 1;
            findings.push({
              kind: 'canary_leak',
              path,
              encoding: needle.encoding,
              message: `Found leaked canary value (${needle.encoding}-encoded)`,
            });
          }
        }
      }
      if (scanSecrets) {
        scanStringForSecrets(text, path, residualHits);
      }
    };

    const stack: { readonly node: unknown; readonly path: string }[] = [
      { node: tape.telemetry, path: '$.telemetry' },
      { node: tape.session, path: '$.session' },
    ];

    while (stack.length > 0) {
      const item = stack.pop();
      if (item === undefined) break;
      const { node, path } = item;
      if (node === null || node === undefined) continue;

      if (typeof node === 'string') {
        // Check raw string for canaries first (catches escaped/embedded tokens even if JSON parses).
        if (needles.length > 0) {
          for (let i = 0; i < needles.length; i++) {
            const needle = needles[i];
            if (needle !== undefined && node.includes(needle.value)) {
              canaryLeakCount += 1;
              findings.push({
                kind: 'canary_leak',
                path,
                encoding: needle.encoding,
                message: `Found leaked canary value (${needle.encoding}-encoded)`,
              });
            }
          }
        }
        const nested = tryParseJsonString(node);
        if (nested !== undefined) {
          stack.push({ node: nested, path: `${path}<json>` });
          continue;
        }
        if (scanSecrets) {
          scanStringForSecrets(node, path, residualHits);
        }
        continue;
      }

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          stack.push({ node: node[i], path: `${path}[${i}]` });
        }
        continue;
      }

      if (typeof node === 'object') {
        const record = node as Record<string, unknown>;
        const keys = Object.keys(record);
        for (let i = keys.length - 1; i >= 0; i--) {
          const key = keys[i];
          if (key === undefined) continue;
          checkText(key, `${path}.<key:${key.slice(0, 24)}>`);
          stack.push({ node: record[key], path: `${path}.${key}` });
        }
      }
    }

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
