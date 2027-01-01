import { describe, expect, it } from 'vitest';
import { WireFramer, WireFramerError } from '../src/index.js';

const encoder = new TextEncoder();

function encodeContentLength(json: string): Uint8Array {
  const body = encoder.encode(json);
  const header = encoder.encode(`Content-Length: ${body.byteLength}\r\n\r\n`);
  const frame = new Uint8Array(header.byteLength + body.byteLength);
  frame.set(header, 0);
  frame.set(body, header.byteLength);
  return frame;
}

describe('WireFramer', () => {
  it('parses mixed NDJSON and Content-Length frames even when fed 1 byte at a time', () => {
    const unicodeText = 'Xin chào Việt Nam 🚀';
    const msg1 = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const msg2 = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      result: { text: unicodeText },
    });
    const msg3 = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const part1 = encoder.encode(`${msg1}\r\n`);
    const part2 = encodeContentLength(msg2);
    const part3 = encoder.encode(msg3);

    const combined = new Uint8Array(part1.byteLength + part2.byteLength + part3.byteLength);
    combined.set(part1, 0);
    combined.set(part2, part1.byteLength);
    combined.set(part3, part1.byteLength + part2.byteLength);

    const framer = new WireFramer();
    const out = [];
    for (let i = 0; i < combined.byteLength; i++) {
      out.push(...framer.push(combined.subarray(i, i + 1)));
    }
    out.push(...framer.flush());

    expect(out).toHaveLength(3);
    expect(out[0]?.framing).toBe('ndjson');
    expect(out[1]?.framing).toBe('content-length');
    expect(out[1]?.message).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { text: unicodeText },
    });
    expect(out[2]?.framing).toBe('ndjson');
  });

  it('rejects oversized NDJSON and Content-Length frames', () => {
    const smallFramer = new WireFramer({ maxFrameBytes: 32 });
    expect(() =>
      smallFramer.push(encoder.encode('{"jsonrpc":"2.0","id":1,"method":"very_long_name"}\n')),
    ).toThrow(WireFramerError);

    const smallClFramer = new WireFramer({ maxFrameBytes: 16 });
    expect(() => smallClFramer.push(encoder.encode('Content-Length: 999\r\n\r\n'))).toThrow(
      WireFramerError,
    );
  });

  it('rejects oversized headers, malformed Content-Length, and invalid UTF-8', () => {
    const headerFramer = new WireFramer({ maxHeaderBytes: 24 });
    expect(() =>
      headerFramer.push(encoder.encode('X-Long-Header: aaaaaaaaaaaaaaaaaaaaaaaa')),
    ).toThrow(WireFramerError);

    const badHeaderFramer = new WireFramer();
    expect(() => badHeaderFramer.push(encoder.encode('Content-Length: abc\r\n\r\n'))).toThrow(
      WireFramerError,
    );

    const badUtf8 = new Uint8Array([0x7b, 0xff, 0x7d, 0x0a]);
    const utf8Framer = new WireFramer();
    expect(() => utf8Framer.push(badUtf8)).toThrow(WireFramerError);
  });
});
