import type { ClockPort } from '@ghost-alpha/mcp-replay-core';

export class SystemClock implements ClockPort {
  nowMs(): number {
    return Date.now();
  }

  isoNow(): string {
    return new Date().toISOString();
  }

  sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(new DOMException('Sleep aborted', 'AbortError'));
    }
    if (ms <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new DOMException('Sleep aborted', 'AbortError'));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
