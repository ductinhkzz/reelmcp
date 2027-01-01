import type { McpTapeV1, Sha256Hex } from '@ghost-alpha/mcp-replay-contracts';

export interface CryptoPrfPort {
  sha256Hex(data: Uint8Array): Sha256Hex;
  hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array;
}

export interface ClockPort {
  nowMs(): number;
  isoNow(): string;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export interface TapeStorePort {
  readTape(filePath: string, signal: AbortSignal): Promise<McpTapeV1>;
  /** Must write via 0o600 temp file + fsync + atomic rename. */
  writeTapeAtomic(filePath: string, tape: McpTapeV1, signal: AbortSignal): Promise<void>;
}
