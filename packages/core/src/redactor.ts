import type {
  RedactionCategory,
  RedactionMode,
  RedactionPolicy,
  RedactionSummary,
  Sha256Hex,
  TapeSession,
} from '@ghost-alpha/reelmcp-contracts';
import {
  canonicalJson,
  computeMatchKey,
  computeTapeDigest,
  type CompiledIgnoreTrie,
} from './canonical.js';
import type { CryptoPrfPort } from './ports.js';

const UTF8_ENCODER = new TextEncoder();
const REDACTION_DOMAIN = 'reelmcp:redact:v1:';
const SYNTHETIC_JWT_HEADER = 'eyJ0eXAiOiJSRURBQ1RFRCJ9';
const MAX_REPLACEMENT_LENGTH = 64;

const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);

const ENTROPY_HISTOGRAM = new Uint16Array(128);

// Exact anchored full-token patterns matching ONLY genuine outputs of formatReplacement().
const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^redacted_[0-9a-fX]{8,}$/i,
  /^redacted\.[0-9a-fX]{8,}@example\.invalid$/i,
  /^AKIAREDACTED[0-9A-FX]{8}$/,
  /^-----BEGIN PRIVATE KEY-----\nredacted_[0-9a-fX]{8,}\n-----END PRIVATE KEY-----$/,
  /^eyJ0eXAiOiJSRURBQ1RFRCJ9\.eyJzdWIiOiI[0-9a-fX]{8,}In0\.[0-9a-fX]{8,}$/,
  /^(?:postgresql|postgres|mysql2|mysql|mongodb\+srv|mongodb|rediss|redis|amqps|amqp):\/\/redacted:redacted_[0-9a-fX]{8,}@redacted\.invalid\/db$/i,
  /^(?:Bearer|Basic) redacted_[0-9a-fX]{8,}$/i,
];

const DEFAULT_SENSITIVE_KEYS_RAW = [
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
];

const DEFAULT_SENSITIVE_KEYS_NORMALIZED: ReadonlySet<string> = new Set(DEFAULT_SENSITIVE_KEYS_RAW);

// Combined fast-reject pre-filter avoiding 7 sequential regex passes on normal strings.
const FAST_SECRET_PREFILTER =
  /PRIVATE KEY|:\/\/|eyJ|(?:Bearer|Basic)\s|AKIA|ASIA|sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|@/i;

// Non-backtracking linear patterns ordered from most specific to most general.
interface SecretPatternRule {
  readonly category: RedactionCategory;
  readonly regex: RegExp;
}

const SECRET_PATTERNS: readonly SecretPatternRule[] = [
  {
    category: 'private_key',
    regex:
      /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g,
  },
  {
    category: 'db_url',
    regex:
      /\b(?:postgresql|postgres|mysql2|mysql|mongodb\+srv|mongodb|rediss|redis|amqps|amqp):\/\/[^:\s"'<>/@]+(?::[^:\s"'<>/@]+)?@[^\s"'<>]+/gi,
  },
  {
    category: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  {
    category: 'bearer',
    regex: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  },
  {
    category: 'aws_key',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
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
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/;
const CANDIDATE_TOKEN_PATTERN = /[A-Za-z0-9+/_=-]{24,}/g;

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
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += HEX_TABLE[bytes[i] ?? 0] ?? '00';
  }
  return out;
}

/**
 * Returns `true` ONLY when the entire string matches an authentic redactor placeholder output.
 * Strict anchoring prevents attackers from smuggling live secrets by embedding substrings like `redacted_`.
 */
export function isRedactedPlaceholder(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 12) return false;
  for (let i = 0; i < PLACEHOLDER_PATTERNS.length; i++) {
    const pat = PLACEHOLDER_PATTERNS[i];
    if (pat !== undefined && pat.test(trimmed)) return true;
  }
  return false;
}

function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[-_]/g, '');
}

function buildSensitiveKeySet(extra?: readonly string[]): ReadonlySet<string> {
  if (extra === undefined || extra.length === 0) return DEFAULT_SENSITIVE_KEYS_NORMALIZED;
  const merged = new Set<string>(DEFAULT_SENSITIVE_KEYS_NORMALIZED);
  for (const key of extra) {
    merged.add(normalizeKey(key));
  }
  return merged;
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isHighEntropySecret(token: string): boolean {
  const len = token.length;
  if (len < 24) return false;
  if (isRedactedPlaceholder(token)) return false;
  if (UUID_PATTERN.test(token) || ISO_DATE_PATTERN.test(token)) return false;
  if (token.startsWith('data:image/')) return false;

  ENTROPY_HISTOGRAM.fill(0);
  let allHex = true;
  let allBase64 = true;
  let hasLower = false;
  let hasUpper = false;
  let hasDigit = false;
  let overflowAscii = false;

  for (let i = 0; i < len; i++) {
    const code = token.charCodeAt(i);
    if (code >= 128) {
      overflowAscii = true;
      break;
    }
    ENTROPY_HISTOGRAM[code] = (ENTROPY_HISTOGRAM[code] ?? 0) + 1;

    const isDigit = code >= 48 && code <= 57;
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    const isHexChar = isDigit || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
    const isB64Extra = code === 43 || code === 47 || code === 95 || code === 45 || code === 61;

    if (!isHexChar) allHex = false;
    if (!isDigit && !isUpper && !isLower && !isB64Extra) allBase64 = false;
    if (isLower) hasLower = true;
    else if (isUpper) hasUpper = true;
    else if (isDigit) hasDigit = true;
  }

  if (overflowAscii) return false;

  const computeEntropy = (): number => {
    let entropy = 0;
    for (let i = 0; i < 128; i++) {
      const count = ENTROPY_HISTOGRAM[i] ?? 0;
      if (count === 0) continue;
      const p = count / len;
      entropy -= p * Math.log2(p);
    }
    return entropy;
  };

  if (allHex) {
    return len >= 32 && computeEntropy() >= 3.5;
  }
  if (!allBase64) return false;
  const classCount = Number(hasLower) + Number(hasUpper) + Number(hasDigit);
  if (classCount < 3) return false;
  return computeEntropy() >= 4.5;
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

function capPlaceholderToken(prefix: string, hex: string, rawLength: number): string {
  // Always emit at least 8 hex/X chars after `redacted_` so `isRedactedPlaceholder()` matches unambiguously.
  const minLength = prefix.length + 8;
  const targetLength = Math.min(Math.max(minLength, rawLength), MAX_REPLACEMENT_LENGTH);
  const base = `${prefix}${hex}`;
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
      return `AKIAREDACTED${hex.slice(0, 8).toUpperCase()}`;
    case 'api_key':
    case 'high_entropy':
    case 'sensitive_key':
      if (ctx.mode === 'static-mask') {
        return capPlaceholderToken('redacted_', 'X'.repeat(32), rawSecret.length);
      }
      return capPlaceholderToken('redacted_', hex, rawSecret.length);
  }
}

function redactNumericSecret(ctx: RedactorContext, value: number): number {
  if (value === 0 && ctx.mode === 'static-mask') return 0;
  const raw = String(value);
  const digits = raw.replaceAll('-', '').replaceAll('.', '').length;
  const len = Math.max(1, Math.min(digits, 12));
  if (ctx.mode === 'static-mask') {
    const masked = Number('9'.repeat(len));
    return value < 0 ? -masked : masked;
  }
  const hex = deriveTokenHex(ctx, 'sensitive_key', raw);
  const seed = Number.parseInt(hex.slice(0, 8), 16);
  const min = len === 1 ? 1 : 10 ** (len - 1);
  const max = 10 ** len - 1;
  let candidate = min + (seed % (max - min + 1));
  if (candidate === value) {
    candidate = candidate < max ? candidate + 1 : min;
  }
  return candidate;
}

function matchesSingleFullPattern(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || !FAST_SECRET_PREFILTER.test(trimmed)) return false;
  for (const rule of SECRET_PATTERNS) {
    rule.regex.lastIndex = 0;
    const match = rule.regex.exec(trimmed);
    rule.regex.lastIndex = 0;
    if (match !== null && match.index === 0 && match[0].length === trimmed.length) {
      return true;
    }
  }
  return false;
}

const EMAIL_SKIP_DB_URL_PLACEHOLDER =
  /(?:postgresql|postgres|mysql2|mysql|mongodb\+srv|mongodb|rediss|redis|amqps|amqp):\/\/redacted:redacted_[0-9a-fX]{8,}@redacted\.invalid\/db/gi;

function isCoveredBySpans(
  start: number,
  end: number,
  spans: readonly (readonly [number, number])[],
): boolean {
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    if (span !== undefined && start >= span[0] && end <= span[1]) return true;
  }
  return false;
}

function collectDbPlaceholderSpans(text: string): readonly (readonly [number, number])[] {
  if (!text.includes('://redacted:redacted_')) return [];
  const spans: [number, number][] = [];
  EMAIL_SKIP_DB_URL_PLACEHOLDER.lastIndex = 0;
  let m = EMAIL_SKIP_DB_URL_PLACEHOLDER.exec(text);
  while (m !== null) {
    spans.push([m.index, m.index + m[0].length]);
    m = EMAIL_SKIP_DB_URL_PLACEHOLDER.exec(text);
  }
  EMAIL_SKIP_DB_URL_PLACEHOLDER.lastIndex = 0;
  return spans;
}

function redactStringPatterns(ctx: RedactorContext, input: string): string {
  if (input.length < 6) return input;
  let result = input;
  const restored: string[] = [];
  const stash = (replacement: string): string => {
    const id = restored.length;
    restored.push(replacement);
    return `\uE000REELMCP_R_${id}\uE001`;
  };

  if (FAST_SECRET_PREFILTER.test(result)) {
    for (const rule of SECRET_PATTERNS) {
      if (rule.category === 'private_key' && !result.includes('-----END ')) continue;
      if (rule.category === 'db_url' && !result.includes('@')) continue;
      rule.regex.lastIndex = 0;
      result = result.replace(rule.regex, (match) => {
        if (isRedactedPlaceholder(match)) return stash(match);
        recordRedaction(ctx, rule.category);
        return stash(formatReplacement(ctx, rule.category, match));
      });
      rule.regex.lastIndex = 0;
    }
  }

  if (ctx.entropyScan && result.length >= 24) {
    CANDIDATE_TOKEN_PATTERN.lastIndex = 0;
    result = result.replace(CANDIDATE_TOKEN_PATTERN, (match) => {
      if (isRedactedPlaceholder(match)) return match;
      if (!isHighEntropySecret(match)) return match;
      recordRedaction(ctx, 'high_entropy');
      return stash(formatReplacement(ctx, 'high_entropy', match));
    });
    CANDIDATE_TOKEN_PATTERN.lastIndex = 0;
  }

  if (restored.length === 0) return result;
  return result.replace(/\uE000REELMCP_R_(\d+)\uE001/g, (_full, idxText: string) => {
    const idx = Number(idxText);
    return restored[idx] ?? '';
  });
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

interface RedactFrame {
  readonly node: unknown[] | Record<string, unknown>;
  readonly keys: readonly string[] | null;
  readonly sensitiveKeyActive: boolean;
  index: number;
  changed: boolean;
  copy: unknown[] | Record<string, unknown> | null;
  pendingOutKey: string | number | null;
  pendingOrigVal: unknown;
  pendingNestedString: boolean;
}

function isStaticMaskedNumber(value: number): boolean {
  if (value === 0) return true;
  const abs = Math.abs(value);
  if (!Number.isInteger(abs)) return false;
  return /^9{1,12}$/.test(String(abs));
}

function redactScalar(
  ctx: RedactorContext,
  value: unknown,
  sensitiveKeyActive: boolean,
): { readonly value: unknown; readonly nested?: unknown } {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return { value };
  }
  if (typeof value === 'number') {
    if (sensitiveKeyActive) {
      if (ctx.mode === 'static-mask' && isStaticMaskedNumber(value)) {
        return { value };
      }
      recordRedaction(ctx, 'sensitive_key');
      return { value: redactNumericSecret(ctx, value) };
    }
    return { value };
  }
  if (typeof value === 'string') {
    if (sensitiveKeyActive) {
      if (value.length === 0 || isRedactedPlaceholder(value)) return { value };
      if (matchesSingleFullPattern(value)) {
        return { value: redactStringPatterns(ctx, value) };
      }
      recordRedaction(ctx, 'sensitive_key');
      return { value: formatReplacement(ctx, 'sensitive_key', value) };
    }
    const nested = tryParseNestedJson(value);
    if (nested !== undefined && typeof nested === 'object' && nested !== null) {
      return { value, nested };
    }
    return { value: redactStringPatterns(ctx, value) };
  }
  return { value };
}

function redactObjectKey(ctx: RedactorContext, key: string): string {
  if (key.length < 6) return key;
  return redactStringPatterns(ctx, key);
}

/**
 * Iterative copy-on-write redactor supporting object keys, nested sensitive objects/arrays,
 * embedded JSON strings, and deep nesting without call-stack overflow or `__proto__` mutation.
 */
function redactNodeIterative(
  ctx: RedactorContext,
  root: unknown,
  initialSensitive: boolean,
): unknown {
  if (typeof root !== 'object' || root === null) {
    const scalar = redactScalar(ctx, root, initialSensitive);
    if (scalar.nested === undefined) return scalar.value;
    return canonicalJson(redactNodeIterative(ctx, scalar.nested, initialSensitive));
  }

  const rootArr = Array.isArray(root);
  const stack: RedactFrame[] = [
    {
      node: root as unknown[] | Record<string, unknown>,
      keys: rootArr ? null : Object.keys(root),
      sensitiveKeyActive: initialSensitive,
      index: 0,
      changed: false,
      copy: null,
      pendingOutKey: null,
      pendingOrigVal: undefined,
      pendingNestedString: false,
    },
  ];
  let lastResult: unknown = root;

  const ensureCopy = (frame: RedactFrame, stopIdx: number): void => {
    if (frame.changed) return;
    frame.changed = true;
    if (Array.isArray(frame.node)) {
      frame.copy = frame.node.slice(0, stopIdx);
      return;
    }
    const clone: Record<string, unknown> = {};
    const allKeys = frame.keys ?? [];
    for (let k = 0; k < stopIdx; k++) {
      const prevKey = allKeys[k];
      if (prevKey !== undefined) {
        defineOwnDataProperty(clone, prevKey, frame.node[prevKey]);
      }
    }
    frame.copy = clone;
  };

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) break;

    if (frame.pendingOutKey !== null) {
      const outKey = frame.pendingOutKey;
      const origVal = frame.pendingOrigVal;
      const resolved = frame.pendingNestedString ? canonicalJson(lastResult) : lastResult;
      frame.pendingOutKey = null;
      frame.pendingOrigVal = undefined;
      frame.pendingNestedString = false;

      if (!Object.is(resolved, origVal)) {
        ensureCopy(frame, frame.index - 1);
      }
      if (frame.changed && frame.copy !== null) {
        if (Array.isArray(frame.copy)) {
          frame.copy.push(resolved);
        } else {
          defineOwnDataProperty(frame.copy, outKey as string, resolved);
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
      const item = frame.node[idx];
      frame.index += 1;

      if (typeof item === 'object' && item !== null) {
        frame.pendingOutKey = idx;
        frame.pendingOrigVal = item;
        stack.push({
          node: item as unknown[] | Record<string, unknown>,
          keys: Array.isArray(item) ? null : Object.keys(item),
          sensitiveKeyActive: frame.sensitiveKeyActive,
          index: 0,
          changed: false,
          copy: null,
          pendingOutKey: null,
          pendingOrigVal: undefined,
          pendingNestedString: false,
        });
        continue;
      }

      const scalar = redactScalar(ctx, item, frame.sensitiveKeyActive);
      if (scalar.nested !== undefined) {
        frame.pendingOutKey = idx;
        frame.pendingOrigVal = item;
        frame.pendingNestedString = true;
        stack.push({
          node: scalar.nested as unknown[] | Record<string, unknown>,
          keys: Array.isArray(scalar.nested)
            ? null
            : Object.keys(scalar.nested as Record<string, unknown>),
          sensitiveKeyActive: frame.sensitiveKeyActive,
          index: 0,
          changed: false,
          copy: null,
          pendingOutKey: null,
          pendingOrigVal: undefined,
          pendingNestedString: false,
        });
        continue;
      }
      if (!Object.is(scalar.value, item)) ensureCopy(frame, idx);
      if (frame.changed && Array.isArray(frame.copy)) frame.copy.push(scalar.value);
      continue;
    }

    const keys = frame.keys ?? [];
    if (frame.index >= keys.length) {
      lastResult = frame.changed && frame.copy !== null ? frame.copy : frame.node;
      stack.pop();
      continue;
    }

    const rawKey = keys[frame.index];
    const currentIdx = frame.index;
    frame.index += 1;
    if (rawKey === undefined) continue;

    const redactedKey = redactObjectKey(ctx, rawKey);
    if (redactedKey !== rawKey) {
      ensureCopy(frame, currentIdx);
    }

    const val = frame.node[rawKey];
    const childSensitive = frame.sensitiveKeyActive || ctx.sensitiveKeys.has(normalizeKey(rawKey));

    if (typeof val === 'object' && val !== null) {
      frame.pendingOutKey = redactedKey;
      frame.pendingOrigVal = val;
      stack.push({
        node: val as unknown[] | Record<string, unknown>,
        keys: Array.isArray(val) ? null : Object.keys(val),
        sensitiveKeyActive: childSensitive,
        index: 0,
        changed: false,
        copy: null,
        pendingOutKey: null,
        pendingOrigVal: undefined,
        pendingNestedString: false,
      });
      continue;
    }

    const scalar = redactScalar(ctx, val, childSensitive);
    if (scalar.nested !== undefined) {
      frame.pendingOutKey = redactedKey;
      frame.pendingOrigVal = val;
      frame.pendingNestedString = true;
      stack.push({
        node: scalar.nested as unknown[] | Record<string, unknown>,
        keys: Array.isArray(scalar.nested)
          ? null
          : Object.keys(scalar.nested as Record<string, unknown>),
        sensitiveKeyActive: childSensitive,
        index: 0,
        changed: false,
        copy: null,
        pendingOutKey: null,
        pendingOrigVal: undefined,
        pendingNestedString: false,
      });
      continue;
    }
    if (!Object.is(scalar.value, val)) ensureCopy(frame, currentIdx);
    if (frame.changed && frame.copy !== null && !Array.isArray(frame.copy)) {
      defineOwnDataProperty(frame.copy, redactedKey, scalar.value);
    }
  }

  return lastResult;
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

  const redacted = redactNodeIterative(ctx, value, false) as T;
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
  ignoreArgPaths: readonly string[] | CompiledIgnoreTrie = [],
): {
  readonly session: TapeSession;
  readonly digest: Sha256Hex;
  readonly summary: RedactionSummary;
} {
  const mode = policy.mode ?? 'hmac-sha256';
  const enabled = policy.enabled !== false;

  const ctx: RedactorContext = {
    crypto,
    secretKey,
    mode,
    sensitiveKeys: buildSensitiveKeySet(policy.sensitiveKeys),
    entropyScan: policy.entropyScan ?? true,
    categoryCounts: {},
    redactedCount: 0,
  };

  // Redact request/response payloads without double-redacting pre-serialized `matchKey`,
  // then recompute `matchKey` from redacted `request.params` for exact parity.
  const redactedEntries = enabled
    ? session.entries.map((entry) => {
        if (entry.kind === 'notification') {
          const params =
            entry.params !== undefined ? redactNodeIterative(ctx, entry.params, false) : undefined;
          return {
            ...entry,
            ...(params !== undefined ? { params } : {}),
          };
        }
        const redactedParams =
          entry.request.params !== undefined
            ? redactNodeIterative(ctx, entry.request.params, false)
            : undefined;
        const redactedResponse = redactNodeIterative(
          ctx,
          entry.response,
          false,
        ) as typeof entry.response;
        const redactedNotifications = redactNodeIterative(
          ctx,
          entry.emittedNotifications,
          false,
        ) as typeof entry.emittedNotifications;
        return {
          ...entry,
          request: redactedParams !== undefined ? { params: redactedParams } : {},
          response: redactedResponse,
          emittedNotifications: redactedNotifications,
          matchKey: computeMatchKey(entry.method, redactedParams, ignoreArgPaths),
        };
      })
    : session.entries;

  const redactedCapabilities = enabled
    ? (redactNodeIterative(
        ctx,
        session.capabilitiesSnapshot,
        false,
      ) as typeof session.capabilitiesSnapshot)
    : session.capabilitiesSnapshot;

  const redactedServerInfo = enabled
    ? (redactNodeIterative(ctx, session.serverInfo, false) as typeof session.serverInfo)
    : session.serverInfo;

  const redactedProtocolVersion = enabled
    ? (redactNodeIterative(ctx, session.protocolVersion, false) as string)
    : session.protocolVersion;

  const keyFingerprint =
    enabled && policy.keyLabel !== undefined && policy.keyLabel.length > 0
      ? crypto.sha256Hex(UTF8_ENCODER.encode(policy.keyLabel)).slice(0, 12)
      : undefined;

  const nextSession: TapeSession = {
    ...session,
    protocolVersion: redactedProtocolVersion,
    serverInfo: redactedServerInfo,
    capabilitiesSnapshot: redactedCapabilities,
    entries: redactedEntries,
    redaction:
      keyFingerprint !== undefined
        ? {
            enabled,
            policyVersion: '1',
            mode,
            redactedCount: ctx.redactedCount,
            keyFingerprint,
          }
        : {
            enabled,
            policyVersion: '1',
            mode,
            redactedCount: ctx.redactedCount,
          },
  };

  const digest = computeTapeDigest(nextSession, crypto);
  const mergedSummary: RedactionSummary =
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

  return { session: nextSession, digest, summary: mergedSummary };
}

export function scanStringForSecrets(text: string, path: string, hits: ResidualSecretHit[]): void {
  if (text.length < 6) return;
  const dbPlaceholderSpans = collectDbPlaceholderSpans(text);
  if (FAST_SECRET_PREFILTER.test(text)) {
    for (const rule of SECRET_PATTERNS) {
      if (rule.category === 'private_key' && !text.includes('-----END ')) continue;
      if (rule.category === 'db_url' && !text.includes('@')) continue;
      rule.regex.lastIndex = 0;
      let match = rule.regex.exec(text);
      while (match !== null) {
        const value = match[0];
        const coveredByDb =
          rule.category === 'email' &&
          isCoveredBySpans(match.index, match.index + value.length, dbPlaceholderSpans);
        if (!coveredByDb && !isRedactedPlaceholder(value)) {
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
  const stack: { readonly node: unknown; readonly path: string }[] = [
    { node: value, path: rootPath },
  ];

  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) break;
    const { node, path } = item;
    if (node === null || node === undefined) continue;

    if (typeof node === 'string') {
      const nested = tryParseNestedJson(node);
      if (nested !== undefined) {
        stack.push({ node: nested, path: `${path}<json>` });
        continue;
      }
      scanStringForSecrets(node, path, hits);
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
        scanStringForSecrets(key, `${path}.<key:${key.slice(0, 24)}>`, hits);
        stack.push({ node: record[key], path: `${path}.${key}` });
      }
    }
  }

  return hits;
}
