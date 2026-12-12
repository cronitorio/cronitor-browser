import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRateLimitMs,
  resolveCredentials,
  serializeEnvelope,
} from '../src/protocol';
import { BrowserTransport } from '../src/transport';
import type { MonitorioEvent, TransportRequest } from '../src/types';

function makeEvent(overrides: Partial<MonitorioEvent> = {}): MonitorioEvent {
  return {
    event_id: '0123456789abcdef0123456789abcdef',
    timestamp: 1700000000.123,
    level: 'error',
    platform: 'javascript',
    message: 'héllo 日本語 🚀',
    ...overrides,
  };
}

describe('protocol and envelope serialization', () => {
  it('resolves ingestKey + ingestUrl and DSN forms with query auth', () => {
    const a = resolveCredentials({
      ingestKey: '0123456789abcdef0123456789abcdef',
      ingestUrl: 'https://ingest.example.com/prefix/',
    });
    assert.ok(a);
    assert.equal(a.endpointUrl, 'https://ingest.example.com/prefix/e');
    assert.match(
      a.envelopeUrl,
      /^https:\/\/ingest\.example\.com\/prefix\/e\?sentry_key=0123456789abcdef0123456789abcdef&sentry_version=7&sentry_client=monitorio-browser%2F/,
    );

    const b = resolveCredentials({
      dsn: 'https://abcdef0123456789abcdef0123456789@cronitor.link/1',
    });
    assert.ok(b);
    assert.equal(b.ingestKey, 'abcdef0123456789abcdef0123456789');
    assert.equal(b.endpointUrl, 'https://cronitor.link/e');

    assert.equal(resolveCredentials({ ingestKey: '' }), null);
    assert.equal(resolveCredentials({ ingestKey: 'bad key with space' }), null);
    assert.equal(resolveCredentials({ dsn: 'not-a-dsn' }), null);
  });

  it('serializes envelopes with accurate UTF-8 byte length for multi-byte payloads', () => {
    const event = makeEvent();
    const { body } = serializeEnvelope(event, new Date('2026-01-01T00:00:00.000Z'));
    const lines = body.split('\n');
    const envHeader = JSON.parse(lines[0]);
    const itemHeader = JSON.parse(lines[1]);
    const payload = lines[2];

    assert.equal(envHeader.event_id, event.event_id);
    assert.equal(envHeader.sent_at, '2026-01-01T00:00:00.000Z');
    assert.equal(envHeader.sdk.name, 'monitorio-browser');
    assert.equal(itemHeader.type, 'event');
    assert.equal(itemHeader.length, Buffer.byteLength(payload, 'utf8'));
    assert.ok(itemHeader.length > payload.length, 'multi-byte UTF-8 length exceeds JS string length');
  });

  it('parses X-Sentry-Rate-Limits and Retry-After and pauses on 429', async () => {
    assert.equal(parseRateLimitMs({ 'X-Sentry-Rate-Limits': '12:error:key' }), 12_000);
    assert.equal(parseRateLimitMs({ 'X-Sentry-Rate-Limits': '5:session:key, 20::org' }), 20_000);
    assert.equal(parseRateLimitMs({ 'Retry-After': '7' }), 7_000);

    const sent: TransportRequest[] = [];
    const transport = new BrowserTransport({
      envelopeUrl: 'http://127.0.0.1/e?sentry_key=k',
      sdkName: 'monitorio-browser',
      customTransport: (req) => {
        sent.push(req);
        return { status: 429, headers: { 'Retry-After': '30' } };
      },
    });

    await transport.send(makeEvent());
    assert.equal(sent.length, 1);
    assert.equal(transport.isRateLimited(), true);

    const second = transport.send(makeEvent({ event_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }));
    assert.equal(second, null);
    assert.equal(sent.length, 1);
    assert.equal(transport.dropped, 1);
  });

  it('rejects non-32-hex ingestKey and DSN keys and accepts valid hex', () => {
    assert.equal(resolveCredentials({ ingestKey: 'YOUR_ERROR_APP_INGEST_KEY' }), null);
    assert.equal(resolveCredentials({ ingestKey: 'k123' }), null);
    assert.equal(resolveCredentials({ ingestKey: '0123456789abcdef0123456789abcdeg' }), null);
    assert.equal(resolveCredentials({ dsn: 'https://nothex@cronitor.link/1' }), null);
    assert.ok(resolveCredentials({ ingestKey: '  ABCDEF0123456789abcdef0123456789  ' }));
  });

  it('flush(0) and flush() drain with no timeout; flush(n>0) resolves false on timeout', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const transport = new BrowserTransport({
      envelopeUrl: 'http://127.0.0.1/e?sentry_key=0123456789abcdef0123456789abcdef',
      sdkName: 'monitorio-browser',
      customTransport: async () => {
        await gate;
        return { status: 200 };
      },
    });

    assert.equal(await transport.flush(0), true);
    assert.equal(await transport.flush(), true);

    transport.send(makeEvent());
    assert.equal(await transport.flush(20), false);

    const waiting = transport.flush(0);
    setTimeout(() => release(), 15);
    assert.equal(await waiting, true);
  });
});
