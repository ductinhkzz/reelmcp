import { describe, expect, it } from 'vitest';
import { BrowserCryptoPrf } from '../src/lib/browser-crypto';
import { demoFetchSession, demoSimulateChaos, demoVerifyCanaries } from '../src/lib/demo-engine';

describe('Studio browser demo engine', () => {
  it('matches NIST SHA-256 and RFC HMAC-SHA256 test vectors in pure JS', () => {
    const crypto = new BrowserCryptoPrf();
    const enc = new TextEncoder();
    expect(crypto.sha256Hex(enc.encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const mac = crypto.hmacSha256(enc.encode('key'), enc.encode('value'));
    const hex = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
    expect(hex).toBe('90fbfcf15e74a36b89dbdb2a721d9aecffdfdddc5c83e27f7592594f71932481');
  });

  it('produces verified redacted demo tapes with real breaking schema drift and chaos injection', () => {
    const session = demoFetchSession();
    expect(session.verifyReport.passed).toBe(true);
    expect(session.tape.session.redaction.redactedCount).toBeGreaterThanOrEqual(4);
    expect(session.diffReport?.hasBreaking).toBe(true);
    expect(session.diffReport?.breakingCount).toBeGreaterThanOrEqual(5);

    const canaryCheck = demoVerifyCanaries([
      'alice.chen@acme.example',
      ['sk', 'live', 'DemoStripeKey0123456789abcdef'].join('_'),
    ]);
    expect(canaryCheck.passed).toBe(true);
    expect(canaryCheck.canaryLeakCount).toBe(0);

    const sim = demoSimulateChaos({
      seed: '42',
      rules: [
        {
          id: 'rate-limit',
          method: 'tools/call',
          toolPattern: 'billing_create_*',
          callIndices: [0],
          fault: { kind: 'http_status', status: 429, retryAfterSec: 2 },
        },
      ],
    });
    expect(sim.outcomes.some((o) => o.injected && o.ruleId === 'rate-limit')).toBe(true);
  });
});
