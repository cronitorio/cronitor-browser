// Large events: values are cut first, then the event is trimmed to 200,000 bytes of JSON.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INGEST_KEY, primaryException, topFrame, useBrowser } from './harness.mjs';

const suite = useBrowser();
const MAX_EVENT_BYTES = 200_000;

test('a single huge value is cut, so the event needs no trimming', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const wide = {};
    for (let i = 0; i < 500; i++) wide[`key${i}`] = i;
    window.Monitorio.captureMessage('huge values', {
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
    window.Monitorio.captureException(window.app.makeError('too much extra'), { extra });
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
      window.Monitorio.addBreadcrumb({ message: `crumb ${i}`, data: { payload: 'b'.repeat(3000) } });
    }
    window.Monitorio.captureMessage('too many breadcrumbs');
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
    for (let i = 1; i <= 100; i++) window.Monitorio.addBreadcrumb({ message: `crumb ${i}`, data });
    window.Monitorio.captureMessage('very large breadcrumbs');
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
    window.Monitorio.setContext('state', state);
    window.Monitorio.captureMessage('large context');
  });
  await ctx.settle();

  const envelope = ctx.sink.envelopes.find((e) => e.event.message === 'large context');
  assert.ok(envelope.payloadBytes <= MAX_EVENT_BYTES);
  assert.equal(envelope.event.extra._trimmed, true);
  assert.equal('state' in envelope.event.contexts, false);
  assert.equal(typeof envelope.event.contexts.browser.name, 'string');
  assert.equal(typeof envelope.event.contexts.os.name, 'string');
});

test('one large extra value is cut and the breadcrumbs stay', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    for (let i = 1; i <= 30; i++) window.Monitorio.addBreadcrumb({ category: 'app', message: `step ${i}` });
    window.Monitorio.setExtra('dump', Array.from({ length: 80 }, (_, i) => String(i % 10).repeat(4000)));
    window.Monitorio.captureMessage('one large extra');
  });
  await ctx.settle();

  const envelope = ctx.sink.envelopes.find((e) => e.event.message === 'one large extra');
  assert.ok(envelope.payloadBytes <= MAX_EVENT_BYTES);
  assert.deepEqual(envelope.event.extra, { dump: '[Trimmed]', _trimmed: true });
  assert.deepEqual(
    envelope.event.breadcrumbs.map((b) => b.message),
    Array.from({ length: 30 }, (_, i) => `step ${i + 1}`),
  );
});

// What the trimming above does not reach is capped, so that these events also fit.
for (const [label, code, check] of [
  [
    'tags',
    `const tags = {}; for (let i = 0; i < 200; i++) tags['tag' + i] = 't'.repeat(4000); Monitorio.setTags(tags);`,
    (event) => {
      assert.equal(Object.keys(event.tags).length, 50);
      assert.equal(event.tags.tag0, 't'.repeat(400));
    },
  ],
  [
    'the user',
    `const user = { id: 'u1' }; for (let i = 0; i < 199; i++) user['field' + i] = 'u'.repeat(4000); Monitorio.setUser(user);`,
    (event) => {
      assert.equal(Object.keys(event.user).length, 50);
      assert.equal(event.user.id, 'u1');
      assert.equal(event.user.field0, 'u'.repeat(1024));
    },
  ],
  [
    'the fingerprint',
    `Monitorio.withScope((scope) => { scope.setFingerprint(Array.from({ length: 100 }, () => 'f'.repeat(4000))); Monitorio.captureMessage('oversize'); });`,
    (event) => {
      assert.equal(event.fingerprint.length, 32);
      assert.equal(event.fingerprint[0], 'f'.repeat(1024));
    },
  ],
  [
    'a context of the SDK',
    `const big = {}; for (let i = 0; i < 200; i++) big['k' + i] = 'c'.repeat(4000); Monitorio.setContext('browser', big);`,
    (event) => {
      assert.equal(event.extra._trimmed, true);
      assert.equal('browser' in event.contexts, false);
      assert.equal(typeof event.contexts.os.name, 'string');
    },
  ],
]) {
  test(`an event that is large because of ${label} stays within the limit`, async (t) => {
    const ctx = await suite.open(t);
    await ctx.init();
    await ctx.page.evaluate((source) => {
      new Function('Monitorio', source)(window.Monitorio);
      window.Monitorio.captureMessage('oversize');
      // The marker event of settle() is to be a small one.
      window.Monitorio.setUser(null);
    }, code);
    await ctx.settle();
    const envelope = ctx.sink.envelopes.find((e) => e.event.message === 'oversize');
    assert.ok(envelope.payloadBytes <= MAX_EVENT_BYTES, `${envelope.payloadBytes} bytes were sent`);
    check(envelope.event);
  });
}

test('an event that cannot be trimmed to the limit is not sent', async (t) => {
  const ctx = await suite.open(t);

  // Nothing trims the request. The SDK does not build one this large: a hook does it here.
  await ctx.page.evaluate(
    ([ingestKey, ingestUrl]) => {
      window.Monitorio.init({
        ingestKey,
        ingestUrl,
        debug: true,
        beforeSend(event) {
          if (event.message !== 'request too large') return event;
          const headers = {};
          for (let i = 0; i < 200; i++) headers[`x-header-${i}`] = 'h'.repeat(4096);
          return { ...event, request: { ...event.request, headers } };
        },
      });
      window.Monitorio.captureMessage('request too large');
    },
    [INGEST_KEY, ctx.sink.url],
  );
  const events = await ctx.settle();

  assert.deepEqual(events, []);
  const warnings = ctx.consoleMessages.filter((m) => /Event dropped/.test(m.text));
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].type, 'warning');
  assert.match(warnings[0].text, /^\[monitorio-browser\] Event dropped: \d+ bytes after trimming, the limit is 200000\.$/);
});
