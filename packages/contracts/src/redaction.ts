import type { Sha256Hex } from './brand.js';

export type RedactionMode = 'hmac-sha256' | 'static-mask';

export type RedactionCategory =
  | 'jwt'
  | 'bearer'
  | 'api_key'
  | 'aws_key'
  | 'private_key'
  | 'db_url'
  | 'email'
  | 'high_entropy'
  | 'sensitive_key';

export interface RedactionPolicy {
  readonly enabled?: boolean;
  readonly mode?: RedactionMode;
  readonly sensitiveKeys?: readonly string[];
  readonly entropyScan?: boolean;
  readonly keyLabel?: string;
}

export interface RedactionSummary {
  readonly redactedCount: number;
  readonly categoryCounts: Readonly<Partial<Record<RedactionCategory, number>>>;
  readonly keyFingerprint?: string;
}

export interface VerifyFinding {
  readonly kind: 'digest_mismatch' | 'residual_secret' | 'canary_leak';
  readonly path: string;
  readonly category?: RedactionCategory;
  readonly encoding?: 'raw' | 'url' | 'base64' | 'base64url';
  readonly message: string;
}

export interface VerifyReport {
  readonly passed: boolean;
  readonly digestValid: boolean;
  readonly expectedDigest: Sha256Hex;
  readonly actualDigest: Sha256Hex;
  readonly residualSecretCount: number;
  readonly canaryLeakCount: number;
  readonly findings: readonly VerifyFinding[];
}
