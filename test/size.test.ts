// The size of what leaves: field caps, the order of trimming, and the 200,000 byte limit.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_EVENT_BYTES, serializeEvent } from '../src/serialize';
import { BrowserTransport } from '../src/transport';
import type { Breadcrumb, MonitorioEvent, StackFrame, TransportRequest } from '../src/types';

function makeEvent(overrides: Partial<MonitorioEvent> = {}): MonitorioEvent {
  return {
    event_id: '0123456789abcdef0123456789abcdef',
    timestamp: 1700000000.123,
    level: 'error',
    platform: 'javascript',
    message: 'size test',
    contexts: { browser: { name: 'Chrome', version: '140' }, os: { name: 'Linux' } },
    ...overrides,
  };
}

/** An object with `count` keys, each holding `chars` characters. */
function wide(count: number, chars: number, prefix = 'key'): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) out[`${prefix}${i}`] = String(i % 10).repeat(chars);
  return out;
}

function crumbs(count: number, chars: number): Breadcrumb[] {
  return Array.from({ length: count }, (_, i) => ({ message: `crumb ${i + 1}`, data: { payload: 'b'.repeat(chars) } }));
}

function frames(count: number, chars: number): StackFrame[] {
  return Array.from({ length: count }, (_, i) => ({
    filename: `https://app.example.com/${'p'.repeat(chars)}/chunk-${i}.js`,
    function: `fn${i}`,
    lineno: i + 1,
    colno: 1,
    in_app: true,
  }));
}

function serialize(event: MonitorioEvent): { event: MonitorioEvent; bytes: number } {
  const { json, bytes } = serializeEvent(event);
  assert.equal(bytes, Buffer.byteLength(json, 'utf8'), 'the reported size is the size of the JSON');
  return { event: JSON.parse(json), bytes };
}

describe('event size', () => {
  it('limits an event to 200,000 bytes', () => {
    assert.equal(MAX_EVENT_BYTES, 200_000);
    // 202,000 bytes of extra: over the limit, and under the 204,800 bytes the limit once was.
    const { event, bytes } = serialize(makeEvent({ extra: wide(50, 4030) }));
    assert.ok(bytes <= 200_000, `${bytes} bytes`);
    assert.equal(event.extra?._trimmed, true);
  });

  it('keeps 50 tags, 64 characters of a tag key and 400 of a tag value', () => {
    const tags = wide(150, 4000, 'tag');
    tags[`long-${'k'.repeat(100)}`] = 'value';
    const { event, bytes } = serialize(makeEvent({ tags: { plan: 'business', ...tags } }));
    const entries = Object.entries(event.tags || {});
    assert.equal(entries.length, 50);
    assert.equal(event.tags?.plan, 'business');
    assert.equal(event.tags?.tag0, '0'.repeat(400));
    assert.ok(bytes < 30_000, `${bytes} bytes`);
    assert.equal(event.extra, undefined, 'a cap is not a trim');

    const long = serialize(makeEvent({ tags: { [`long-${'k'.repeat(100)}`]: 'value' } })).event.tags || {};
    assert.deepEqual(Object.keys(long), [`long-${'k'.repeat(59)}`]);
  });

  it('keeps 32 fingerprint parts of 1024 characters', () => {
    const fingerprint = Array.from({ length: 100 }, (_, i) => String(i % 10).repeat(4000));
    const { event, bytes } = serialize(makeEvent({ fingerprint: ['checkout', ...fingerprint] }));
    assert.equal(event.fingerprint?.length, 32);
    assert.equal(event.fingerprint?.[0], 'checkout');
    assert.equal(event.fingerprint?.[1], '0'.repeat(1024));
    assert.ok(bytes < 40_000, `${bytes} bytes`);
  });

  it('keeps 50 fields of the user and 1024 characters of each', () => {
    const user = { id: 'u_123', email: 'ana@example.com', plan: { name: 'business', seats: 5 }, ...wide(199, 4000, 'field') };
    const { event, bytes } = serialize(makeEvent({ user: { ...user, nested: wide(100, 4000) } }));
    const kept = event.user || {};
    assert.equal(Object.keys(kept).length, 50);
    assert.equal(kept.id, 'u_123');
    assert.equal(kept.email, 'ana@example.com');
    assert.deepEqual(kept.plan, { name: 'business', seats: 5 });
    assert.equal(kept.field0, '0'.repeat(1024));
    assert.ok(bytes < 60_000, `${bytes} bytes`);

    // A value that is not a string and is too large is replaced as a whole.
    const nested = serialize(makeEvent({ user: { id: 7, nested: wide(100, 4000) } })).event.user;
    assert.deepEqual(nested, { id: 7, nested: '[Trimmed]' });
  });

  it('cuts one large extra value and keeps every breadcrumb', () => {
    const breadcrumbs = Array.from({ length: 30 }, (_, i) => ({ category: 'app', message: `step ${i}` }));
    const dump = Array.from({ length: 80 }, (_, i) => String(i % 10).repeat(4000));
    const { event, bytes } = serialize(makeEvent({ breadcrumbs, extra: { dump, order: 42 } }));
    assert.ok(bytes <= MAX_EVENT_BYTES);
    assert.deepEqual(event.breadcrumbs?.map((b) => b.message), breadcrumbs.map((b) => b.message));
    assert.deepEqual(event.extra, { dump: '[Trimmed]', order: 42, _trimmed: true });
  });

  it('cuts the largest part first: breadcrumbs when they are larger than the extra data', () => {
    const { event, bytes } = serialize(makeEvent({ breadcrumbs: crumbs(100, 3000), extra: wide(10, 4000) }));
    assert.ok(bytes <= MAX_EVENT_BYTES);
    assert.deepEqual(event.breadcrumbs?.map((b) => b.message), Array.from({ length: 20 }, (_, i) => `crumb ${81 + i}`));
    assert.equal(Object.values(event.extra || {}).filter((v) => v === '[Trimmed]').length, 0);
  });

  it('drops the one large context, whatever its name, and keeps the rest of the event', () => {
    const breadcrumbs = crumbs(30, 100);
    for (const name of ['browser', 'react', 'state']) {
      const contexts = { [name]: wide(200, 4000), os: { name: 'Linux' }, culture: { locale: 'en-US' } };
      const { event, bytes } = serialize(makeEvent({ contexts, breadcrumbs, extra: { order: 42 } }));
      assert.ok(bytes <= MAX_EVENT_BYTES, `${name}: ${bytes} bytes`);
      assert.deepEqual(event.contexts, { os: { name: 'Linux' }, culture: { locale: 'en-US' } });
      assert.deepEqual(event.breadcrumbs, breadcrumbs);
      assert.deepEqual(event.extra, { order: 42, _trimmed: true });
    }
  });

  it('keeps the newest 20 frames of each exception when the stacks are too large', () => {
    const values = Array.from({ length: 10 }, (_, i) => ({
      type: 'Error',
      value: `link ${i}`,
      mechanism: { type: i === 9 ? 'generic' : 'chained', handled: true },
      stacktrace: { frames: frames(50, 500) },
    }));
    const breadcrumbs = crumbs(30, 100);
    const { event, bytes } = serialize(makeEvent({ exception: { values }, breadcrumbs, extra: { order: 42 } }));
    assert.ok(bytes <= MAX_EVENT_BYTES, `${bytes} bytes`);
    assert.equal(event.exception?.values.length, 10);
    assert.deepEqual(event.breadcrumbs, breadcrumbs, 'the stack traces are what is large: the data stays');
    assert.deepEqual(event.extra, { order: 42, _trimmed: true });
    for (const value of event.exception?.values || []) {
      assert.deepEqual(value.stacktrace?.frames.map((f) => f.function), Array.from({ length: 20 }, (_, i) => `fn${30 + i}`));
    }
    assert.deepEqual(event.contexts, { browser: { name: 'Chrome', version: '140' }, os: { name: 'Linux' } });
  });

  it('drops the source lines of frames and the debug IDs when the stack traces are still too large', () => {
    const withSource = frames(20, 100).map((frame) => ({
      ...frame,
      context_line: 'c'.repeat(4000),
      pre_context: ['p'.repeat(4000)],
      post_context: ['q'.repeat(4000)],
      vars: { state: 'v'.repeat(4000) },
    }));
    const images = Array.from({ length: 200 }, (_, i) => ({ type: 'sourcemap', code_file: `https://app.example.com/${i}.js`, debug_id: 'd'.repeat(36) }));
    const { event, bytes } = serialize(
      makeEvent({
        exception: { values: [{ type: 'Error', value: 'boom', stacktrace: { frames: withSource } }] },
        debug_meta: { images },
        breadcrumbs: crumbs(5, 100),
      }),
    );
    assert.ok(bytes <= MAX_EVENT_BYTES, `${bytes} bytes`);
    const kept = event.exception?.values[0].stacktrace?.frames || [];
    assert.deepEqual(kept.map((f) => Object.keys(f).sort()), kept.map(() => ['colno', 'filename', 'function', 'in_app', 'lineno']));
    assert.equal(kept.length, 20);
    assert.deepEqual(event.debug_meta, { images }, 'the debug IDs are smaller than what had to go');
    assert.equal(event.breadcrumbs?.length, 5);
  });

  it('never returns more than the limit for an event it can trim', () => {
    const shapes: Array<Partial<MonitorioEvent>> = [
      { tags: wide(200, 4000), user: wide(200, 4000), fingerprint: Object.values(wide(200, 4000)) },
      { tags: wide(200, 4000), user: wide(200, 4000), contexts: { browser: wide(200, 4000), state: wide(200, 4000) } },
      { breadcrumbs: crumbs(100, 4000), extra: wide(200, 4000), contexts: { state: wide(200, 4000) }, user: wide(200, 4000) },
      { extra: { a: wide(200, 4000), b: wide(200, 4000) }, breadcrumbs: crumbs(100, 4000), tags: wide(200, 4000) },
      { exception: { values: [{ type: 'Error', value: 'x'.repeat(4000), stacktrace: { frames: frames(50, 1500) } }] }, user: wide(200, 4000) },
    ];
    for (const [index, shape] of shapes.entries()) {
      const { event, bytes } = serialize(makeEvent(shape));
      assert.ok(bytes <= MAX_EVENT_BYTES, `shape ${index}: ${bytes} bytes`);
      assert.equal(event.message, 'size test');
      assert.equal(event.event_id, '0123456789abcdef0123456789abcdef');
    }
  });
});

describe('an event that is still too large after trimming', () => {
  // Nothing trims the request: 200 headers of 4096 characters stay.
  const untrimmable = () => makeEvent({ request: { url: 'https://app.example.com/', headers: wide(200, 4096, 'x-header-') } });

  it('is not sent, and the drop is reported in debug mode', async () => {
    for (const debug of [true, false]) {
      const sent: TransportRequest[] = [];
      const warnings: string[] = [];
      const transport = new BrowserTransport({
        envelopeUrl: 'http://127.0.0.1:9/e',
        sdkName: 'monitorio-browser',
        debug,
        customTransport: (req) => {
          sent.push(req);
          return { status: 200 };
        },
        nativeWarn: (...args: unknown[]) => warnings.push(args.join(' ')),
      });

      assert.equal(transport.send(untrimmable()), null);
      assert.equal(transport.dropped, 1);
      assert.notEqual(transport.send(makeEvent()), null);
      await transport.flush();

      assert.equal(sent.length, 1);
      assert.equal(sent[0].event.request, undefined);
      if (debug) {
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /\[monitorio-browser\] Event dropped: \d+ bytes after trimming, the limit is 200000\./);
      } else {
        assert.deepEqual(warnings, []);
      }
    }
  });
});
