// Large events: values are cut first, then the event is trimmed to 200 KB of JSON.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { primaryException, topFrame, useBrowser } from './harness.mjs';

const suite = useBrowser();
const MAX_EVENT_BYTES = 200 * 1024;

test('a single huge value is cut, so the event needs no trimming', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const wide = {};
    for (let i = 0; i < 500; i++) wide[`key${i}`] = i;
    window.Cronitor.captureMessage('huge values', {
      extra: { blob: 'x'.repeat(1_000_000), wide, list: Array.from({ length: 1000 }, (_, i) => i) },
    });
  });
  await ctx.settle();

  const envelope = ctx.sink.envelopes.find((e) => e.event.message === 'huge values');
  assert.equal(envelope.event.extra.blob.length, 4096);
  assert.equal(Object.keys(envelope.event.extra.wide).length, 200);
  assert.equal(envelope.event.extra.list.length, 200);
  assert.equal('_trimmed' in envelope.event.extra, false);
  assert.ok(envelope.payloadBytes < 20_000);
});

test('an event over 200 KB because of extra data loses its largest extra values', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const extra = { small: 'kept' };
    for (let i = 0; i < 100; i++) extra[`big${i}`] = String(i % 10).repeat(4000);
    window.Cronitor.captureException(window.app.makeError('too much extra'), { extra });
  });
  await ctx.settle();

  const envelope = ctx.sink.envelopes.find((e) => e.event.exception);
  assert.ok(envelope.payloadBytes <= MAX_EVENT_BYTES, `${envelope.payloadBytes} bytes`);
  assert.ok(envelope.payloadBytes > MAX_EVENT_BYTES / 2, 'only as much as needed is removed');
  const { extra } = envelope.event;
  assert.equal(extra._trimmed, true);
  assert.equal(extra.small, 'kept');
  const trimmed = Object.values(extra).filter((v) => v === '[Trimmed]').length;
  assert.ok(trimmed > 0 && trimmed < 100, `${trimmed} of 100 values were replaced`);
  assert.equal(primaryException(envelope.event).value, 'too much extra');
  assert.match(topFrame(envelope.event).function, /makeError$/);
});

test('an event over 200 KB because of breadcrumbs keeps the newest 20', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    for (let i = 1; i <= 100; i++) {
      window.Cronitor.addBreadcrumb({ message: `crumb ${i}`, data: { payload: 'b'.repeat(3000) } });
    }
    window.Cronitor.captureMessage('too many breadcrumbs');
  });
  await ctx.settle();

  const envelope = ctx.sink.envelopes.find((e) => e.event.message === 'too many breadcrumbs');
  assert.ok(envelope.payloadBytes <= MAX_EVENT_BYTES);
  assert.equal(envelope.event.extra._trimmed, true);
  assert.deepEqual(
    envelope.event.breadcrumbs.map((b) => b.message),
    Array.from({ length: 20 }, (_, i) => `crumb ${81 + i}`),
  );
});

test('breadcrumbs go entirely when the newest 20 are still too large', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const data = {};
    for (let i = 0; i < 4; i++) data[`field${i}`] = 'b'.repeat(4000);
    for (let i = 1; i <= 100; i++) window.Cronitor.addBreadcrumb({ message: `crumb ${i}`, data });
    window.Cronitor.captureMessage('very large breadcrumbs');
  });
  await ctx.settle();

  const envelope = ctx.sink.envelopes.find((e) => e.event.message === 'very large breadcrumbs');
  assert.ok(envelope.payloadBytes <= MAX_EVENT_BYTES);
  assert.equal('breadcrumbs' in envelope.event, false);
  assert.deepEqual(envelope.event.extra, { _trimmed: true });
});

test('a large application context is dropped before the browser and os contexts', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const state = {};
    for (let i = 0; i < 100; i++) state[`slice${i}`] = 's'.repeat(4000);
    window.Cronitor.setContext('state', state);
    window.Cronitor.captureMessage('large context');
  });
  await ctx.settle();

  const envelope = ctx.sink.envelopes.find((e) => e.event.message === 'large context');
  assert.ok(envelope.payloadBytes <= MAX_EVENT_BYTES);
  assert.equal(envelope.event.extra._trimmed, true);
  assert.equal('state' in envelope.event.contexts, false);
  assert.equal(typeof envelope.event.contexts.browser.name, 'string');
  assert.equal(typeof envelope.event.contexts.os.name, 'string');
});
