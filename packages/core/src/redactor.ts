import type {
  RedactionCategory,
  RedactionMode,
  RedactionPolicy,
  RedactionSummary,
  Sha256Hex,
  TapeSession,
} from '@ghost-alpha/mcp-replay-contracts';
import { canonicalJson, computeTapeDigest } from './canonical.js';
import type { CryptoPrfPort } from './ports.js';

const UTF8_ENCODER = new TextEncoder();
const REDACTION_DOMAIN = 'mcp-replay:redact:v1:';
const SYNTHETIC_JWT_HEADER = 'eyJ0eXAiOiJSRURBQ1RFRCJ9';
const SYNTHETIC_MARKERS = [
  'redacted_',
  'redacted.',
  '.invalid',
  `${SYNTHETIC_JWT_HEADER}.`,
  'akiaredacted',
];

const DEFAULT_SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  'authorization',
  'x-api-key',
  'api_key',
  'apikey',
  'cookie',
  'set-cookie',
  'password',
  'passwd',
  'secret',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'private_key',
  'client_secret',
  'dsn',
  'connection_string',
  'database_url',
]);

// Non-backtracking linear patterns ordered from most specific to most general.
interface SecretPatternRule {
  readonly category: RedactionCategory;
  readonly regex: RegExp;
}

const SECRET_PATTERNS: readonly SecretPatternRule[] = [
  {
    category: 'private_key',
    regex:
      /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g,
  },
  {
    category: 'db_url',
    regex:
      /\b(?:postgresql|postgres|mysql2|mysql|mongodb\+srv|mongodb|rediss|redis|amqps|amqp):\/\/[^\s"'<>]+@[^\s"'<>]+/gi,
  },
  {
    category: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  {
    category: 'bearer',
    regex: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}=*/g,
  },
  {
    category: 'aws_key',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    category: 'api_key',
    regex:
      /\b(?:sk[-_](?:proj[-_]|ant[-_]|live[-_]|test[-_])?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\b/g,
  },
  {
    category: 'email',
    regex: /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,180}\.[A-Za-z]{2,24}\b/g,
  },
];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_TOKEN_PATTERN = /^[0-9a-f]{32,256}$/i;
const BASE64_LIKE_PATTERN = /^[A-Za-z0-9+/_-]{24,256}={0,2}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/;
const CANDIDATE_TOKEN_PATTERN = /[A-Za-z0-9+/_=-]{24,256}/g;

export interface ResidualSecretHit {
  readonly path: string;
  readonly category: RedactionCategory;
  readonly message: string;
}

interface RedactorContext {
  readonly crypto: CryptoPrfPort;
  readonly secretKey: Uint8Array;
  readonly mode: RedactionMode;
  readonly sensitiveKeys: ReadonlySet<string>;
  readonly entropyScan: boolean;
  readonly categoryCounts: Partial<Record<RedactionCategory, number>>;
  redactedCount: number;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function isSyntheticMarker(text: string): boolean {
  const lower = text.toLowerCase();
  return SYNTHETIC_MARKERS.some((marker) => lower.includes(marker.toLowerCase()));
}

function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replaceAll('-', '_');
}

function buildSensitiveKeySet(extra?: readonly string[]): ReadonlySet<string> {
  const merged = new Set<string>();
  for (const key of DEFAULT_SENSITIVE_KEYS) {
    merged.add(normalizeKey(key));
  }
  if (extra !== undefined) {
    for (const key of extra) {
      merged.add(normalizeKey(key));
    }
  }
  return merged;
}

function shannonEntropy(token: string): number {
  if (token.length === 0) return 0;
  const freq = new Map<string, number>();
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    if (ch === undefined) continue;
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / token.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isHighEntropySecret(token: string): boolean {
  if (token.length < 24 || token.length > 256) return false;
  if (isSyntheticMarker(token)) return false;
  if (UUID_PATTERN.test(token) || ISO_DATE_PATTERN.test(token)) return false;
  if (token.startsWith('data:image/')) return false;
  // Require character-class diversity for non-hex tokens to avoid English prose/paths.
  if (HEX_TOKEN_PATTERN.test(token)) {
    return token.length >= 32 && shannonEntropy(token) >= 3.5;
  }
  if (!BASE64_LIKE_PATTERN.test(token)) return false;
  const hasLower = /[a-z]/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasDigit = /\d/.test(token);
  const classCount = Number(hasLower) + Number(hasUpper) + Number(hasDigit);
  if (classCount < 3) return false;
  return shannonEntropy(token) >= 4.5;
}

function recordRedaction(ctx: RedactorContext, category: RedactionCategory): void {
  ctx.redactedCount += 1;
  ctx.categoryCounts[category] = (ctx.categoryCounts[category] ?? 0) + 1;
}

function deriveTokenHex(
  ctx: RedactorContext,
  category: RedactionCategory,
  rawSecret: string,
): string {
  if (ctx.mode === 'static-mask') {
    return '00000000000000000000000000000000';
  }
  const message = UTF8_ENCODER.encode(`${REDACTION_DOMAIN}${category}\0${rawSecret}`);
  return bytesToHex(ctx.crypto.hmacSha256(ctx.secretKey, message));
}

function padOrSliceToken(prefix: string, hex: string, targetLength: number): string {
  const base = `${prefix}${hex}`;
  if (targetLength <= prefix.length) return prefix.slice(0, Math.max(1, targetLength));
  if (targetLength <= base.length) return base.slice(0, targetLength);
  let out = base;
  while (out.length < targetLength) {
    out += hex;
  }
  return out.slice(0, targetLength);
}

function formatReplacement(
  ctx: RedactorContext,
  category: RedactionCategory,
  rawSecret: string,
): string {
  const hex = deriveTokenHex(ctx, category, rawSecret);
  switch (category) {
    case 'email':
      return `redacted.${hex.slice(0, 8)}@example.invalid`;
    case 'jwt':
      return `${SYNTHETIC_JWT_HEADER}.eyJzdWIiOiI${hex.slice(0, 8)}In0.${hex.slice(8, 24)}`;
    case 'db_url': {
      const schemeIdx = rawSecret.indexOf('://');
      const scheme = schemeIdx > 0 ? rawSecret.slice(0, schemeIdx).toLowerCase() : 'postgres';
      return `${scheme}://redacted:redacted_${hex.slice(0, 8)}@redacted.invalid/db`;
    }
    case 'bearer': {
      const spaceIdx = rawSecret.indexOf(' ');
      const scheme = spaceIdx > 0 ? rawSecret.slice(0, spaceIdx) : 'Bearer';
      return `${scheme} redacted_${hex.slice(0, 16)}`;
    }
    case 'private_key':
      return `-----BEGIN PRIVATE KEY-----\nredacted_${hex.slice(0, 16)}\n-----END PRIVATE KEY-----`;
    case 'aws_key':
      // Keep exact 20-char [A-Z0-9] AWS key shape with an unambiguous synthetic marker.
      return `AKIAREDACTED${hex.slice(0, 8).toUpperCase()}`;
    case 'api_key':
    case 'high_entropy':
    case 'sensitive_key':
      if (ctx.mode === 'static-mask') {
        return padOrSliceToken('redacted_', 'X'.repeat(32), Math.max(12, rawSecret.length));
      }
      return padOrSliceToken('redacted_', hex, Math.max(12, rawSecret.length));
  }
}

function redactNumericSecret(ctx: RedactorContext, value: number): number {
  const raw = String(value);
  const digits = raw.replaceAll('-', '').replaceAll('.', '').length;
  const hex = deriveTokenHex(ctx, 'sensitive_key', raw);
  const seed = Number.parseInt(hex.slice(0, 8), 16);
  const len = Math.max(1, Math.min(digits, 12));
  const min = len === 1 ? 1 : 10 ** (len - 1);
  const max = 10 ** len - 1;
  return min + (seed % (max - min + 1));
}

function redactStringPatterns(ctx: RedactorContext, input: string): string {
  let result = input;
  for (const rule of SECRET_PATTERNS) {
    result = result.replace(rule.regex, (match) => {
      if (isSyntheticMarker(match)) return match;
      recordRedaction(ctx, rule.category);
      return formatReplacement(ctx, rule.category, match);
    });
  }

  if (ctx.entropyScan && result.length >= 24) {
    result = result.replace(CANDIDATE_TOKEN_PATTERN, (match) => {
      if (!isHighEntropySecret(match)) return match;
      recordRedaction(ctx, 'high_entropy');
      return formatReplacement(ctx, 'high_entropy', match);
    });
  }

  return result;
}

function tryParseNestedJson(text: string): unknown {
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

function redactNode(ctx: RedactorContext, value: unknown, sensitiveKeyActive: boolean): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    if (sensitiveKeyActive) {
      recordRedaction(ctx, 'sensitive_key');
      return redactNumericSecret(ctx, value);
    }
    return value;
  }

  if (typeof value === 'string') {
    if (sensitiveKeyActive) {
      if (value.length === 0 || isSyntheticMarker(value)) return value;
      // Preserve embedded format for DB URLs, JWTs, Bearer headers, emails under sensitive keys.
      for (const rule of SECRET_PATTERNS) {
        rule.regex.lastIndex = 0;
        if (rule.regex.test(value)) {
          rule.regex.lastIndex = 0;
          return redactStringPatterns(ctx, value);
        }
        rule.regex.lastIndex = 0;
      }
      recordRedaction(ctx, 'sensitive_key');
      return formatReplacement(ctx, 'sensitive_key', value);
    }

    const nested = tryParseNestedJson(value);
    if (nested !== undefined) {
      const redactedNested = redactNode(ctx, nested, false);
      return canonicalJson(redactedNested);
    }
    return redactStringPatterns(ctx, value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactNode(ctx, item, sensitiveKeyActive));
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      const isKeySensitive = ctx.sensitiveKeys.has(normalizeKey(key));
      out[key] = redactNode(ctx, record[key], isKeySensitive);
    }
    return out;
  }

  return value;
}

export function redactValue<T>(
  value: T,
  crypto: CryptoPrfPort,
  secretKey: Uint8Array,
  policy: RedactionPolicy = {},
): { readonly value: T; readonly summary: RedactionSummary } {
  if (policy.enabled === false) {
    return {
      value,
      summary: { redactedCount: 0, categoryCounts: {} },
    };
  }

  const ctx: RedactorContext = {
    crypto,
    secretKey,
    mode: policy.mode ?? 'hmac-sha256',
    sensitiveKeys: buildSensitiveKeySet(policy.sensitiveKeys),
    entropyScan: policy.entropyScan ?? true,
    categoryCounts: {},
    redactedCount: 0,
  };

  const redacted = redactNode(ctx, value, false) as T;
  const keyFingerprint =
    policy.keyLabel !== undefined && policy.keyLabel.length > 0
      ? crypto.sha256Hex(UTF8_ENCODER.encode(policy.keyLabel)).slice(0, 12)
      : undefined;

  const summary: RedactionSummary =
    keyFingerprint !== undefined
      ? {
          redactedCount: ctx.redactedCount,
          categoryCounts: ctx.categoryCounts,
          keyFingerprint,
        }
      : {
          redactedCount: ctx.redactedCount,
          categoryCounts: ctx.categoryCounts,
        };

  return { value: redacted, summary };
}

export function redactTapeSession(
  session: TapeSession,
  crypto: CryptoPrfPort,
  secretKey: Uint8Array,
  policy: RedactionPolicy = {},
): {
  readonly session: TapeSession;
  readonly digest: Sha256Hex;
  readonly summary: RedactionSummary;
} {
  const mode = policy.mode ?? 'hmac-sha256';
  const enabled = policy.enabled !== false;

  const { value: redactedEntries, summary } = redactValue(
    session.entries,
    crypto,
    secretKey,
    policy,
  );
  const { value: redactedCapabilities, summary: capSummary } = redactValue(
    session.capabilitiesSnapshot,
    crypto,
    secretKey,
    policy,
  );

  const mergedCounts: Partial<Record<RedactionCategory, number>> = { ...summary.categoryCounts };
  for (const key of Object.keys(capSummary.categoryCounts) as RedactionCategory[]) {
    mergedCounts[key] = (mergedCounts[key] ?? 0) + (capSummary.categoryCounts[key] ?? 0);
  }
  const totalRedacted = summary.redactedCount + capSummary.redactedCount;

  const redactionMeta: TapeSession['redaction'] =
    summary.keyFingerprint !== undefined
      ? {
          enabled,
          policyVersion: '1',
          mode,
          redactedCount: totalRedacted,
          keyFingerprint: summary.keyFingerprint,
        }
      : {
          enabled,
          policyVersion: '1',
          mode,
          redactedCount: totalRedacted,
        };

  const nextSession: TapeSession = {
    ...session,
    capabilitiesSnapshot: redactedCapabilities,
    entries: redactedEntries,
    redaction: redactionMeta,
  };

  const digest = computeTapeDigest(nextSession, crypto);
  const mergedSummary: RedactionSummary =
    summary.keyFingerprint !== undefined
      ? {
          redactedCount: totalRedacted,
          categoryCounts: mergedCounts,
          keyFingerprint: summary.keyFingerprint,
        }
      : {
          redactedCount: totalRedacted,
          categoryCounts: mergedCounts,
        };

  return { session: nextSession, digest, summary: mergedSummary };
}

function scanStringForSecrets(text: string, path: string, hits: ResidualSecretHit[]): void {
  for (const rule of SECRET_PATTERNS) {
    rule.regex.lastIndex = 0;
    let match = rule.regex.exec(text);
    while (match !== null) {
      const value = match[0];
      if (!isSyntheticMarker(value)) {
        hits.push({
          path,
          category: rule.category,
          message: `Detected unredacted ${rule.category} pattern`,
        });
      }
      match = rule.regex.exec(text);
    }
    rule.regex.lastIndex = 0;
  }

  if (text.length >= 24) {
    CANDIDATE_TOKEN_PATTERN.lastIndex = 0;
    let match = CANDIDATE_TOKEN_PATTERN.exec(text);
    while (match !== null) {
      const token = match[0];
      if (isHighEntropySecret(token)) {
        hits.push({
          path,
          category: 'high_entropy',
          message: 'Detected unredacted high-entropy secret token',
        });
      }
      match = CANDIDATE_TOKEN_PATTERN.exec(text);
    }
    CANDIDATE_TOKEN_PATTERN.lastIndex = 0;
  }
}

export function scanResidualSecrets(value: unknown, rootPath = '$'): readonly ResidualSecretHit[] {
  const hits: ResidualSecretHit[] = [];

  const visit = (node: unknown, path: string): void => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      const nested = tryParseNestedJson(node);
      if (nested !== undefined) {
        visit(nested, `${path}<json>`);
        return;
      }
      scanStringForSecrets(node, path, hits);
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        visit(node[i], `${path}[${i}]`);
      }
      return;
    }
    if (typeof node === 'object') {
      const record = node as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        visit(record[key], `${path}.${key}`);
      }
    }
  };

  visit(value, rootPath);
  return hits;
}
