import type { Readable, Writable } from 'node:stream';

export interface IoStreams {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
}
