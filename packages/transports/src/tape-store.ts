import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseMcpTapeV1, type McpTapeV1 } from '@ghost-alpha/reelmcp-contracts';
import { canonicalJsonPretty, type TapeStorePort } from '@ghost-alpha/reelmcp-core';

const DEFAULT_MAX_TAPE_BYTES = 64 * 1024 * 1024;

type TapeStoreErrorCode = 'ABORTED' | 'INVALID_JSON' | 'INVALID_TAPE' | 'IO_ERROR';

export class TapeStoreError extends Error {
  constructor(
    readonly code: TapeStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TapeStoreError';
  }
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new TapeStoreError('ABORTED', 'Tape store operation cancelled');
  }
}

export interface AtomicTapeStoreOptions {
  readonly maxTapeBytes?: number;
}

export class AtomicTapeStore implements TapeStorePort {
  private readonly maxTapeBytes: number;

  constructor(options: AtomicTapeStoreOptions = {}) {
    this.maxTapeBytes = options.maxTapeBytes ?? DEFAULT_MAX_TAPE_BYTES;
  }

  async readTape(filePath: string, signal: AbortSignal): Promise<McpTapeV1> {
    assertNotAborted(signal);

    try {
      const info = await stat(filePath);
      if (info.size > this.maxTapeBytes) {
        throw new TapeStoreError(
          'IO_ERROR',
          `Tape "${filePath}" (${info.size} bytes) exceeds maxTapeBytes (${this.maxTapeBytes})`,
        );
      }
    } catch (err) {
      if (err instanceof TapeStoreError) throw err;
      if (signal.aborted) {
        throw new TapeStoreError('ABORTED', `Reading tape aborted: ${filePath}`);
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new TapeStoreError('IO_ERROR', `Failed to read tape "${filePath}": ${message}`);
    }

    let rawText: string;
    try {
      rawText = await readFile(filePath, { encoding: 'utf8', signal });
    } catch (err) {
      if (signal.aborted) {
        throw new TapeStoreError('ABORTED', `Reading tape aborted: ${filePath}`);
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new TapeStoreError('IO_ERROR', `Failed to read tape "${filePath}": ${message}`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new TapeStoreError('INVALID_JSON', `Invalid JSON in tape "${filePath}": ${message}`);
    }

    const validated = parseMcpTapeV1(parsed);
    if (!validated.ok) {
      const summary = validated.error.issues.map((i) => `${i.path}: ${i.message}`).join('; ');
      throw new TapeStoreError('INVALID_TAPE', `${validated.error.message} (${summary})`);
    }
    return validated.value;
  }

  async writeTapeAtomic(filePath: string, tape: McpTapeV1, signal: AbortSignal): Promise<void> {
    assertNotAborted(signal);
    const parentDir = dirname(filePath);
    await mkdir(parentDir, { recursive: true });

    // Single-pass deterministic pretty canonical JSON (no redundant JSON.parse clone!).
    const serialized = `${canonicalJsonPretty(tape, 2)}\n`;
    const tempPath = join(parentDir, `.mcp-tape.${randomBytes(8).toString('hex')}.tmp`);
    let committed = false;

    try {
      assertNotAborted(signal);
      const fh = await open(tempPath, 'wx', 0o600);
      try {
        await fh.writeFile(serialized, 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }

      assertNotAborted(signal);
      await rename(tempPath, filePath);
      committed = true;
    } catch (err) {
      if (err instanceof TapeStoreError) throw err;
      if (signal.aborted) {
        throw new TapeStoreError('ABORTED', `Writing tape aborted: ${filePath}`);
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new TapeStoreError('IO_ERROR', `Failed to write tape "${filePath}": ${message}`);
    } finally {
      if (!committed) {
        await rm(tempPath, { force: true });
      }
    }
  }
}
