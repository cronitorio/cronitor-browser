import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserTransport } from '../src/transport';
import { serverUserAgent } from '../src/user-agent';

function sentHeaders(userAgent?: string): Promise<HeadersInit | undefined> {
  return new Promise((resolve) => {
    const transport = new BrowserTransport({
      envelopeUrl: 'http://127.0.0.1:9/e',
      sdkName: 'monitorio-browser',
      userAgent,
      nativeFetch: ((_url: string, init: RequestInit) => {
        resolve(init.headers);
        return Promise.resolve({ status: 200, text: () => Promise.resolve('{}') } as Response);
      }) as typeof fetch,
    });
    transport.send({ message: 'x', level: 'error', timestamp: Date.now() / 1000 } as never);
  });
}

describe('User-Agent', () => {
  it('serverUserAgent is monitorio-browser/<version> (node/<version>; <os>/<arch>)', () => {
    assert.match(serverUserAgent(), /^monitorio-browser\/\d+\.\d+\.\d+ \(node\/[^;]+; [a-z0-9]+\/[A-Za-z0-9_]+\)$/);
  });

  it('is sent by the transport only when one is given', async () => {
    assert.deepEqual(await sentHeaders(serverUserAgent()), {
      'Content-Type': 'text/plain;charset=UTF-8',
      'User-Agent': serverUserAgent(),
    });
    assert.deepEqual(await sentHeaders(), { 'Content-Type': 'text/plain;charset=UTF-8' });
  });
});
