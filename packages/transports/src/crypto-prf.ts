import { createHash, createHmac } from 'node:crypto';
import { asSha256Hex, type Sha256Hex } from '@ghost-alpha/mcp-replay-contracts';
import type { CryptoPrfPort } from '@ghost-alpha/mcp-replay-core';

export class NodeCryptoPrf implements CryptoPrfPort {
  sha256Hex(data: Uint8Array): Sha256Hex {
    return asSha256Hex(createHash('sha256').update(data).digest('hex'));
  }

  hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
    return new Uint8Array(createHmac('sha256', key).update(message).digest());
  }
}
