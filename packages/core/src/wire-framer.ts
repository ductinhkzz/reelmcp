import { parseJsonRpcMessage, type JsonRpcMessage } from '@ghost-alpha/mcp-replay-contracts';

const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_HEADER_BYTES = 8 * 1024;
const CONTENT_LENGTH_PREFIX = 'content-length:';
const HEADER_DECODER = new TextDecoder('ascii');
const BODY_DECODER = new TextDecoder('utf-8', { fatal: true });

export interface WireFramerOptions {
  readonly maxFrameBytes?: number;
  readonly maxHeaderBytes?: number;
}

export interface FramedMessage {
  readonly framing: 'ndjson' | 'content-length';
  readonly message: JsonRpcMessage;
}

type WireFramerErrorCode =
  | 'FRAME_LIMIT_EXCEEDED'
  | 'HEADER_LIMIT_EXCEEDED'
  | 'INVALID_HEADER'
  | 'INVALID_UTF8'
  | 'INVALID_JSON'
  | 'TRAILING_DATA';

export class WireFramerError extends Error {
  constructor(
    readonly code: WireFramerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WireFramerError';
  }
}

/**
 * Chunk queue with head-offset cursor providing `O(N)` amortized framing without
 * copying accumulated bytes on every incoming chunk.
 */
class ByteQueue {
  private readonly chunks: Uint8Array[] = [];
  private headChunkIndex = 0;
  private headByteOffset = 0;
  private totalLength = 0;

  get length(): number {
    return this.totalLength;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.chunks.push(chunk);
    this.totalLength += chunk.byteLength;
  }

  peekByte(index: number): number {
    if (index < 0 || index >= this.totalLength) return -1;
    let remaining = index + this.headByteOffset;
    for (let i = this.headChunkIndex; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      if (chunk === undefined) return -1;
      if (remaining < chunk.byteLength) {
        return chunk[remaining] ?? -1;
      }
      remaining -= chunk.byteLength;
    }
    return -1;
  }

  indexOfByte(target: number, maxScanBytes: number): number {
    const limit = Math.min(this.totalLength, maxScanBytes);
    let globalIdx = 0;
    for (let i = this.headChunkIndex; i < this.chunks.length && globalIdx < limit; i++) {
      const chunk = this.chunks[i];
      if (chunk === undefined) break;
      const start = i === this.headChunkIndex ? this.headByteOffset : 0;
      const end = Math.min(chunk.byteLength, start + (limit - globalIdx));
      for (let j = start; j < end; j++) {
        if (chunk[j] === target) {
          return globalIdx + (j - start);
        }
      }
      globalIdx += end - start;
    }
    return -1;
  }

  indexOfHeaderTerminator(
    maxScanBytes: number,
  ): { readonly headerEnd: number; readonly sepLen: number } | null {
    const limit = Math.min(this.totalLength, maxScanBytes);
    let prev3 = -1;
    let prev2 = -1;
    let prev1 = -1;
    let globalIdx = 0;

    for (let i = this.headChunkIndex; i < this.chunks.length && globalIdx < limit; i++) {
      const chunk = this.chunks[i];
      if (chunk === undefined) break;
      const start = i === this.headChunkIndex ? this.headByteOffset : 0;
      const end = Math.min(chunk.byteLength, start + (limit - globalIdx));
      for (let j = start; j < end; j++) {
        const byte = chunk[j] ?? -1;
        const pos = globalIdx + (j - start);
        if (prev3 === 0x0d && prev2 === 0x0a && prev1 === 0x0d && byte === 0x0a) {
          return { headerEnd: pos - 3, sepLen: 4 };
        }
        if (prev1 === 0x0a && byte === 0x0a) {
          return { headerEnd: pos - 1, sepLen: 2 };
        }
        prev3 = prev2;
        prev2 = prev1;
        prev1 = byte;
      }
      globalIdx += end - start;
    }
    return null;
  }

  consume(count: number): Uint8Array {
    if (count === 0) return new Uint8Array(0);
    const out = new Uint8Array(count);
    let written = 0;

    while (written < count) {
      const chunk = this.chunks[this.headChunkIndex];
      if (chunk === undefined) break;
      const available = chunk.byteLength - this.headByteOffset;
      const toCopy = Math.min(available, count - written);
      out.set(chunk.subarray(this.headByteOffset, this.headByteOffset + toCopy), written);
      written += toCopy;
      this.headByteOffset += toCopy;
      this.totalLength -= toCopy;

      if (this.headByteOffset >= chunk.byteLength) {
        this.headChunkIndex += 1;
        this.headByteOffset = 0;
      }
    }

    if (this.headChunkIndex > 32 && this.headChunkIndex * 2 >= this.chunks.length) {
      this.chunks.splice(0, this.headChunkIndex);
      this.headChunkIndex = 0;
    }
    if (this.headChunkIndex >= this.chunks.length) {
      this.chunks.length = 0;
      this.headChunkIndex = 0;
      this.headByteOffset = 0;
    }

    return out;
  }
}

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

/**
 * Dual-mode streaming MCP JSON-RPC 2.0 framer supporting both:
 * - Stdio NDJSON (`\n`-delimited JSON frames)
 * - LSP-style `Content-Length: <bytes>\r\n\r\n<body>` frames
 *
 * Pure browser-portable `Uint8Array` implementation with strict UTF-8 and hard size caps.
 */
export class WireFramer {
  private readonly maxFrameBytes: number;
  private readonly maxHeaderBytes: number;
  private readonly queue = new ByteQueue();
  private mode: 'detect' | 'ndjson' | 'content-length-body' = 'detect';
  private pendingBodyLength = 0;

  constructor(options?: WireFramerOptions) {
    this.maxFrameBytes = options?.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.maxHeaderBytes = options?.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
  }

  push(chunk: Uint8Array): readonly FramedMessage[] {
    this.queue.push(chunk);
    const messages: FramedMessage[] = [];

    while (this.queue.length > 0) {
      if (this.mode === 'detect') {
        this.skipLeadingWhitespace();
        if (this.queue.length === 0) break;

        const firstByte = this.queue.peekByte(0);
        if (firstByte === 0x7b || firstByte === 0x5b) {
          this.mode = 'ndjson';
          continue;
        }

        const headerReady = this.tryReadContentLengthHeader();
        if (!headerReady) break;
        this.mode = 'content-length-body';
        continue;
      }

      if (this.mode === 'ndjson') {
        const newlineIdx = this.queue.indexOfByte(0x0a, this.maxFrameBytes + 2);
        if (newlineIdx === -1) {
          if (this.queue.length > this.maxFrameBytes + 1) {
            throw new WireFramerError(
              'FRAME_LIMIT_EXCEEDED',
              `NDJSON frame exceeds ${this.maxFrameBytes} bytes`,
            );
          }
          break;
        }

        const rawLine = this.queue.consume(newlineIdx + 1);
        let payloadEnd = rawLine.byteLength - 1;
        if (payloadEnd > 0 && rawLine[payloadEnd - 1] === 0x0d) {
          payloadEnd -= 1;
        }
        const payload = rawLine.subarray(0, payloadEnd);
        if (payload.byteLength > this.maxFrameBytes) {
          throw new WireFramerError(
            'FRAME_LIMIT_EXCEEDED',
            `NDJSON frame exceeds ${this.maxFrameBytes} bytes`,
          );
        }
        messages.push({
          framing: 'ndjson',
          message: this.decodeJsonRpc(payload),
        });
        this.mode = 'detect';
        continue;
      }

      if (this.queue.length < this.pendingBodyLength) break;
      const body = this.queue.consume(this.pendingBodyLength);
      this.pendingBodyLength = 0;
      this.mode = 'detect';
      messages.push({
        framing: 'content-length',
        message: this.decodeJsonRpc(body),
      });
    }

    return messages;
  }

  flush(): readonly FramedMessage[] {
    if (this.mode === 'detect') {
      this.skipLeadingWhitespace();
      if (this.queue.length === 0) return [];
      throw new WireFramerError(
        'TRAILING_DATA',
        `Unexpected ${this.queue.length} trailing byte(s) at end of stream`,
      );
    }

    if (this.mode === 'ndjson') {
      const remaining = this.queue.consume(this.queue.length);
      this.mode = 'detect';
      if (remaining.byteLength > this.maxFrameBytes) {
        throw new WireFramerError(
          'FRAME_LIMIT_EXCEEDED',
          `NDJSON frame exceeds ${this.maxFrameBytes} bytes`,
        );
      }
      return [{ framing: 'ndjson', message: this.decodeJsonRpc(remaining) }];
    }

    throw new WireFramerError(
      'TRAILING_DATA',
      `Incomplete Content-Length frame: expected ${this.pendingBodyLength} bytes, got ${this.queue.length}`,
    );
  }

  private skipLeadingWhitespace(): void {
    let count = 0;
    while (count < this.queue.length && isAsciiWhitespace(this.queue.peekByte(count))) {
      count += 1;
    }
    if (count > 0) {
      this.queue.consume(count);
    }
  }

  private tryReadContentLengthHeader(): boolean {
    const term = this.queue.indexOfHeaderTerminator(this.maxHeaderBytes);
    if (term === null) {
      if (this.queue.length > this.maxHeaderBytes) {
        throw new WireFramerError(
          'HEADER_LIMIT_EXCEEDED',
          `Frame header exceeds ${this.maxHeaderBytes} bytes`,
        );
      }
      return false;
    }

    const headerBytes = this.queue.consume(term.headerEnd + term.sepLen);
    const headerText = HEADER_DECODER.decode(headerBytes.subarray(0, term.headerEnd));
    const lines = headerText.split(/\r?\n/);

    let parsedLength: number | null = null;
    for (const line of lines) {
      const lower = line.toLowerCase();
      if (lower.startsWith(CONTENT_LENGTH_PREFIX)) {
        const rawValue = line.slice(CONTENT_LENGTH_PREFIX.length).trim();
        if (!/^\d+$/.test(rawValue)) {
          throw new WireFramerError(
            'INVALID_HEADER',
            `Invalid Content-Length value: "${rawValue}"`,
          );
        }
        const value = Number(rawValue);
        if (!Number.isSafeInteger(value) || value < 0) {
          throw new WireFramerError('INVALID_HEADER', `Content-Length out of range: "${rawValue}"`);
        }
        parsedLength = value;
      }
    }

    if (parsedLength === null) {
      throw new WireFramerError('INVALID_HEADER', 'Expected Content-Length header or JSON frame');
    }
    if (parsedLength > this.maxFrameBytes) {
      throw new WireFramerError(
        'FRAME_LIMIT_EXCEEDED',
        `Content-Length ${parsedLength} exceeds maxFrameBytes ${this.maxFrameBytes}`,
      );
    }

    this.pendingBodyLength = parsedLength;
    return true;
  }

  private decodeJsonRpc(payload: Uint8Array): JsonRpcMessage {
    let text: string;
    try {
      text = BODY_DECODER.decode(payload);
    } catch {
      throw new WireFramerError('INVALID_UTF8', 'Wire frame contains invalid UTF-8 bytes');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new WireFramerError('INVALID_JSON', `Wire frame is not valid JSON: ${detail}`);
    }

    const validated = parseJsonRpcMessage(parsed);
    if (!validated.ok) {
      throw new WireFramerError('INVALID_JSON', validated.error.message);
    }
    return validated.value;
  }
}
