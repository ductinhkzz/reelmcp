import { parseJsonRpcMessage, type JsonRpcMessage } from '@ghost-alpha/reelmcp-contracts';

const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_HEADER_BYTES = 8 * 1024;
const MAX_LEADING_WHITESPACE_BYTES = 65_536;
const CONTENT_LENGTH_PREFIX = 'content-length:';
const STRICT_DECIMAL_PATTERN = /^(?:0|[1-9]\d*)$/;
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
 * Chunk queue with head-offset cursor and incremental scan cursors providing strict
 * `O(N)` streaming framing across arbitrarily fragmented chunks with zero wasted copies.
 */
class ByteQueue {
  private readonly chunks: Uint8Array[] = [];
  private headChunkIndex = 0;
  private headByteOffset = 0;
  private totalLength = 0;

  // Incremental newline scan state (`O(N)` across fragmented chunks)
  private nlScanChunk = 0;
  private nlScanOffset = 0;
  private nlScannedTotal = 0;

  // Incremental `\r\n\r\n` scan state
  private hdrScanChunk = 0;
  private hdrScanOffset = 0;
  private hdrScannedTotal = 0;
  private hdrPrev3 = -1;
  private hdrPrev2 = -1;
  private hdrPrev1 = -1;

  get length(): number {
    return this.totalLength;
  }

  reset(): void {
    this.chunks.length = 0;
    this.headChunkIndex = 0;
    this.headByteOffset = 0;
    this.totalLength = 0;
    this.resetScanCursors();
  }

  private resetScanCursors(): void {
    this.nlScanChunk = this.headChunkIndex;
    this.nlScanOffset = this.headByteOffset;
    this.nlScannedTotal = 0;
    this.hdrScanChunk = this.headChunkIndex;
    this.hdrScanOffset = this.headByteOffset;
    this.hdrScannedTotal = 0;
    this.hdrPrev3 = -1;
    this.hdrPrev2 = -1;
    this.hdrPrev1 = -1;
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

  skipAsciiWhitespace(maxBytes: number): number {
    let skipped = 0;
    while (this.headChunkIndex < this.chunks.length) {
      const chunk = this.chunks[this.headChunkIndex];
      if (chunk === undefined) break;
      let pos = this.headByteOffset;
      while (pos < chunk.byteLength) {
        const b = chunk[pos] ?? -1;
        if (b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0a) {
          this.headByteOffset = pos;
          if (skipped > 0) this.resetScanCursors();
          return skipped;
        }
        pos += 1;
        skipped += 1;
        this.totalLength -= 1;
        if (skipped > maxBytes) {
          throw new WireFramerError(
            'HEADER_LIMIT_EXCEEDED',
            `Leading whitespace exceeds ${maxBytes} bytes`,
          );
        }
      }
      this.headChunkIndex += 1;
      this.headByteOffset = 0;
    }
    this.compact();
    this.resetScanCursors();
    return skipped;
  }

  indexOfNewlineIncremental(maxScanBytes: number): number {
    const limit = Math.min(this.totalLength, maxScanBytes);
    if (this.nlScanChunk < this.headChunkIndex) {
      this.nlScanChunk = this.headChunkIndex;
      this.nlScanOffset = this.headByteOffset;
      this.nlScannedTotal = 0;
    }

    while (this.nlScanChunk < this.chunks.length && this.nlScannedTotal < limit) {
      const chunk = this.chunks[this.nlScanChunk];
      if (chunk === undefined) break;
      const start = this.nlScanOffset;
      const remainingLimit = limit - this.nlScannedTotal;
      const end = Math.min(chunk.byteLength, start + remainingLimit);
      const found = chunk.indexOf(0x0a, start);
      if (found !== -1 && found < end) {
        return this.nlScannedTotal + (found - start);
      }
      this.nlScannedTotal += end - start;
      if (end < chunk.byteLength) {
        this.nlScanOffset = end;
        return -1;
      }
      this.nlScanChunk += 1;
      this.nlScanOffset = 0;
    }
    return -1;
  }

  indexOfCrlfHeaderEndIncremental(maxScanBytes: number): number {
    const limit = Math.min(this.totalLength, maxScanBytes);
    if (this.hdrScanChunk < this.headChunkIndex) {
      this.hdrScanChunk = this.headChunkIndex;
      this.hdrScanOffset = this.headByteOffset;
      this.hdrScannedTotal = 0;
      this.hdrPrev3 = -1;
      this.hdrPrev2 = -1;
      this.hdrPrev1 = -1;
    }

    while (this.hdrScanChunk < this.chunks.length && this.hdrScannedTotal < limit) {
      const chunk = this.chunks[this.hdrScanChunk];
      if (chunk === undefined) break;
      const start = this.hdrScanOffset;
      const end = Math.min(chunk.byteLength, start + (limit - this.hdrScannedTotal));
      for (let j = start; j < end; j++) {
        const byte = chunk[j] ?? -1;
        const pos = this.hdrScannedTotal + (j - start);
        if (
          this.hdrPrev3 === 0x0d &&
          this.hdrPrev2 === 0x0a &&
          this.hdrPrev1 === 0x0d &&
          byte === 0x0a
        ) {
          return pos - 3;
        }
        if (this.hdrPrev1 === 0x0a && byte === 0x0a && this.hdrPrev2 !== 0x0d) {
          throw new WireFramerError(
            'INVALID_HEADER',
            'Bare LF-LF header terminator is forbidden; use strict CRLF-CRLF',
          );
        }
        this.hdrPrev3 = this.hdrPrev2;
        this.hdrPrev2 = this.hdrPrev1;
        this.hdrPrev1 = byte;
      }
      this.hdrScannedTotal += end - start;
      if (end < chunk.byteLength) {
        this.hdrScanOffset = end;
        return -1;
      }
      this.hdrScanChunk += 1;
      this.hdrScanOffset = 0;
    }
    return -1;
  }

  /**
   * Consumes `count` bytes, returning a zero-copy `subarray` view when contained in one chunk.
   */
  consumeView(count: number): Uint8Array {
    if (count === 0) return new Uint8Array(0);
    const headChunk = this.chunks[this.headChunkIndex];
    if (headChunk !== undefined && headChunk.byteLength - this.headByteOffset >= count) {
      const start = this.headByteOffset;
      const view = headChunk.subarray(start, start + count);
      this.headByteOffset += count;
      this.totalLength -= count;
      if (this.headByteOffset >= headChunk.byteLength) {
        this.headChunkIndex += 1;
        this.headByteOffset = 0;
      }
      this.compact();
      this.resetScanCursors();
      return view;
    }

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
    this.compact();
    this.resetScanCursors();
    return out;
  }

  private compact(): void {
    if (this.headChunkIndex > 32 && this.headChunkIndex * 2 >= this.chunks.length) {
      this.chunks.splice(0, this.headChunkIndex);
      this.headChunkIndex = 0;
    }
    if (this.headChunkIndex >= this.chunks.length) {
      this.chunks.length = 0;
      this.headChunkIndex = 0;
      this.headByteOffset = 0;
    }
  }
}

function decodeStrictAsciiHeader(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i] ?? 0;
    if (b > 0x7f || (b < 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0a)) {
      throw new WireFramerError('INVALID_HEADER', `Non-ASCII or control byte in frame header`);
    }
    out += String.fromCharCode(b);
  }
  return out;
}

/**
 * Dual-mode streaming MCP JSON-RPC 2.0 framer supporting both:
 * - Stdio NDJSON (`\n`-delimited JSON objects)
 * - Strict LSP-style `Content-Length: <bytes>\r\n\r\n<body>` frames
 *
 * Pure browser-portable `Uint8Array` implementation with `O(N)` incremental scanning,
 * strict protocol validation, and automatic state reset on every framing error.
 */
export class WireFramer {
  private readonly maxFrameBytes: number;
  private readonly maxHeaderBytes: number;
  private readonly maxQueuedBytes: number;
  private readonly queue = new ByteQueue();
  private mode: 'detect' | 'ndjson' | 'content-length-body' = 'detect';
  private pendingBodyLength = 0;

  constructor(options?: WireFramerOptions) {
    this.maxFrameBytes = options?.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.maxHeaderBytes = options?.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
    this.maxQueuedBytes = this.maxFrameBytes + this.maxHeaderBytes + 64;
  }

  private resetState(): void {
    this.queue.reset();
    this.mode = 'detect';
    this.pendingBodyLength = 0;
  }

  push(chunk: Uint8Array): readonly FramedMessage[] {
    if (this.mode === 'ndjson' && this.queue.length + chunk.byteLength > this.maxFrameBytes + 2) {
      // Allow chunks that contain a newline completing the frame within limit.
      const newlineOffset = chunk.indexOf(0x0a);
      if (newlineOffset === -1 || this.queue.length + newlineOffset > this.maxFrameBytes + 1) {
        this.resetState();
        throw new WireFramerError(
          'FRAME_LIMIT_EXCEEDED',
          `NDJSON frame exceeds ${this.maxFrameBytes} bytes`,
        );
      }
    } else if (
      this.mode === 'detect' &&
      this.queue.length + chunk.byteLength > this.maxQueuedBytes
    ) {
      const hasNewline = chunk.indexOf(0x0a) !== -1;
      if (!hasNewline) {
        this.resetState();
        throw new WireFramerError(
          'FRAME_LIMIT_EXCEEDED',
          `Buffered wire input exceeds ${this.maxQueuedBytes} bytes`,
        );
      }
    }

    this.queue.push(chunk);
    const messages: FramedMessage[] = [];

    try {
      while (this.queue.length > 0) {
        if (this.mode === 'detect') {
          this.queue.skipAsciiWhitespace(MAX_LEADING_WHITESPACE_BYTES);
          if (this.queue.length === 0) break;

          // Strip optional UTF-8 BOM (EF BB BF) before JSON object start.
          if (
            this.queue.length >= 3 &&
            this.queue.peekByte(0) === 0xef &&
            this.queue.peekByte(1) === 0xbb &&
            this.queue.peekByte(2) === 0xbf
          ) {
            this.queue.consumeView(3);
            this.queue.skipAsciiWhitespace(MAX_LEADING_WHITESPACE_BYTES);
            if (this.queue.length === 0) break;
          }

          const firstByte = this.queue.peekByte(0);
          if (firstByte === 0x5b) {
            throw new WireFramerError(
              'INVALID_JSON',
              'JSON-RPC batch arrays are not supported by WireFramer',
            );
          }
          if (firstByte === 0x7b) {
            this.mode = 'ndjson';
            continue;
          }

          const headerReady = this.tryReadContentLengthHeader();
          if (!headerReady) break;
          this.mode = 'content-length-body';
          continue;
        }

        if (this.mode === 'ndjson') {
          const newlineIdx = this.queue.indexOfNewlineIncremental(this.maxFrameBytes + 2);
          if (newlineIdx === -1) {
            if (this.queue.length > this.maxFrameBytes + 1) {
              throw new WireFramerError(
                'FRAME_LIMIT_EXCEEDED',
                `NDJSON frame exceeds ${this.maxFrameBytes} bytes`,
              );
            }
            break;
          }

          const rawLine = this.queue.consumeView(newlineIdx + 1);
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
          this.mode = 'detect';
          messages.push({
            framing: 'ndjson',
            message: this.decodeJsonRpc(payload),
          });
          continue;
        }

        if (this.queue.length < this.pendingBodyLength) break;
        const body = this.queue.consumeView(this.pendingBodyLength);
        this.pendingBodyLength = 0;
        this.mode = 'detect';
        messages.push({
          framing: 'content-length',
          message: this.decodeJsonRpc(body),
        });
      }
    } catch (err) {
      this.resetState();
      throw err;
    }

    return messages;
  }

  flush(): readonly FramedMessage[] {
    try {
      if (this.mode === 'detect') {
        this.queue.skipAsciiWhitespace(MAX_LEADING_WHITESPACE_BYTES);
        if (this.queue.length === 0) return [];
        throw new WireFramerError(
          'TRAILING_DATA',
          `Unexpected ${this.queue.length} trailing byte(s) at end of stream`,
        );
      }

      if (this.mode === 'ndjson') {
        const remaining = this.queue.consumeView(this.queue.length);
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
    } catch (err) {
      this.resetState();
      throw err;
    }
  }

  private tryReadContentLengthHeader(): boolean {
    const headerEnd = this.queue.indexOfCrlfHeaderEndIncremental(this.maxHeaderBytes);
    if (headerEnd === -1) {
      if (this.queue.length > this.maxHeaderBytes) {
        throw new WireFramerError(
          'HEADER_LIMIT_EXCEEDED',
          `Frame header exceeds ${this.maxHeaderBytes} bytes`,
        );
      }
      return false;
    }

    const headerBytes = this.queue.consumeView(headerEnd + 4);
    const headerText = decodeStrictAsciiHeader(headerBytes.subarray(0, headerEnd));
    const lines = headerText.split('\r\n');

    let parsedLength: number | null = null;
    for (const line of lines) {
      if (line.length === 0 || line.includes('\n') || line.includes('\r')) {
        throw new WireFramerError('INVALID_HEADER', 'Malformed frame header line terminator');
      }
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0) {
        throw new WireFramerError('INVALID_HEADER', `Invalid header line: "${line}"`);
      }
      const lowerPrefix = line.slice(0, colonIdx + 1).toLowerCase();
      if (lowerPrefix === CONTENT_LENGTH_PREFIX) {
        if (parsedLength !== null) {
          throw new WireFramerError('INVALID_HEADER', 'Duplicate Content-Length header rejected');
        }
        const rawValue = line.slice(colonIdx + 1).trim();
        if (!STRICT_DECIMAL_PATTERN.test(rawValue)) {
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
