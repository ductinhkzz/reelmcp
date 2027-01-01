import { asSha256Hex, type Sha256Hex } from '@ghost-alpha/reelmcp-contracts/brand';
import type { CryptoPrfPort } from '@ghost-alpha/reelmcp-core';

// FIPS 180-4 SHA-256 initial hash values and round constants.
const H0 = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);

const SCRATCH_HASH = new Uint32Array(8);
const SCRATCH_W = new Uint32Array(64);

function rotr(value: number, shift: number): number {
  return (value >>> shift) | (value << (32 - shift));
}

function sha256Bytes(input: Uint8Array): Uint8Array {
  const bitLen = BigInt(input.byteLength) * 8n;
  const paddedLen = Math.ceil((input.byteLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(input, 0);
  padded[input.byteLength] = 0x80;

  const view = new DataView(padded.buffer);
  view.setBigUint64(paddedLen - 8, bitLen, false);

  SCRATCH_HASH.set(H0);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      SCRATCH_W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = SCRATCH_W[i - 15] ?? 0;
      const w2 = SCRATCH_W[i - 2] ?? 0;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      SCRATCH_W[i] = ((SCRATCH_W[i - 16] ?? 0) + s0 + (SCRATCH_W[i - 7] ?? 0) + s1) >>> 0;
    }

    let a = SCRATCH_HASH[0] ?? 0;
    let b = SCRATCH_HASH[1] ?? 0;
    let c = SCRATCH_HASH[2] ?? 0;
    let d = SCRATCH_HASH[3] ?? 0;
    let e = SCRATCH_HASH[4] ?? 0;
    let f = SCRATCH_HASH[5] ?? 0;
    let g = SCRATCH_HASH[6] ?? 0;
    let h = SCRATCH_HASH[7] ?? 0;

    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + (K[i] ?? 0) + (SCRATCH_W[i] ?? 0)) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    SCRATCH_HASH[0] = ((SCRATCH_HASH[0] ?? 0) + a) >>> 0;
    SCRATCH_HASH[1] = ((SCRATCH_HASH[1] ?? 0) + b) >>> 0;
    SCRATCH_HASH[2] = ((SCRATCH_HASH[2] ?? 0) + c) >>> 0;
    SCRATCH_HASH[3] = ((SCRATCH_HASH[3] ?? 0) + d) >>> 0;
    SCRATCH_HASH[4] = ((SCRATCH_HASH[4] ?? 0) + e) >>> 0;
    SCRATCH_HASH[5] = ((SCRATCH_HASH[5] ?? 0) + f) >>> 0;
    SCRATCH_HASH[6] = ((SCRATCH_HASH[6] ?? 0) + g) >>> 0;
    SCRATCH_HASH[7] = ((SCRATCH_HASH[7] ?? 0) + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) {
    outView.setUint32(i * 4, SCRATCH_HASH[i] ?? 0, false);
  }
  return out;
}

/**
 * Pure synchronous FIPS 180-4 SHA-256 + RFC 2104 HMAC-SHA256 adapter so
 * `@ghost-alpha/reelmcp-core` runs natively in browsers without `node:crypto`.
 */
export class BrowserCryptoPrf implements CryptoPrfPort {
  sha256Hex(data: Uint8Array): Sha256Hex {
    const digest = sha256Bytes(data);
    let hex = '';
    for (let i = 0; i < digest.byteLength; i++) {
      hex += HEX_TABLE[digest[i] ?? 0] ?? '00';
    }
    return asSha256Hex(hex);
  }

  hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
    const blockSize = 64;
    const normalizedKey = key.byteLength > blockSize ? sha256Bytes(key) : key;
    const keyBlock = new Uint8Array(blockSize);
    keyBlock.set(normalizedKey, 0);

    const inner = new Uint8Array(blockSize + message.byteLength);
    const outer = new Uint8Array(blockSize + 32);
    for (let i = 0; i < blockSize; i++) {
      const kb = keyBlock[i] ?? 0;
      inner[i] = kb ^ 0x36;
      outer[i] = kb ^ 0x5c;
    }
    inner.set(message, blockSize);
    outer.set(sha256Bytes(inner), blockSize);
    return sha256Bytes(outer);
  }
}
