// Delivery and lifetime: flush, close, re-init, page unload, and what the SDK does with the
// answers of the ingest host.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { INGEST_KEY, byText, primaryException, runInlineScript, textOf, useBrowser } from './harness.mjs';

const suite = useBrowser({
  routes: {
    '/api/fail': (req, res) => {
      req.resume();
      res.writeHead(500, { 'Content-Type': 'text/plain' }).end('server error');
    },
  },
});

/** A port on 127.0.0.1 that refuses connections. */
async function closedPort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('flush() resolves true once the ingest host answered, and at once when idle', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  assert.equal(await ctx.page.evaluate(() => window.Monitorio.flush()), true);
  const drained = await ctx.page.evaluate(() => {
    for (let i = 0; i < 5; i++) window.Monitorio.captureMessage(`flush ${i}`);
    return window.Monitorio.flush();
  });

  assert.equal(drained, true);
  assert.equal(ctx.sink.envelopes.length, 5, 'all five were answered when flush() resolved');
});

test('flush(timeout) resolves false while a delivery is pending and true after it', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();
  const release = ctx.sink.hold();

  const early = await ctx.page.evaluate(() => {
    window.Monitorio.captureMessage('slow delivery');
    return window.Monitorio.flush(50);
  });
  assert.equal(early, false);
  assert.equal(ctx.sink.envelopes.length, 1, 'the request was made, only the answer is late');

  release();
  assert.equal(await ctx.page.evaluate(() => window.Monitorio.flush(5000)), true);
});

test('close() delivers what is pending, then the SDK captures nothing', async (t) => {
  const ctx = await suite.open(t);
  // Count the calls the SDK makes to the ingest host. The SDK takes its reference to fetch
  // at init(), so this wrapper sees every send.
  await ctx.page.evaluate((sinkUrl) => {
    window.sends = 0;
    const nativeFetch = window.fetch;
    window.fetch = function countingFetch(input, init) {
      if (String(input).startsWith(sinkUrl)) window.sends += 1;
      return nativeFetch.call(this, input, init);
    };
  }, ctx.sink.url);
  await ctx.init();

  const closed = await ctx.page.evaluate(async () => {
    const C = window.Monitorio;
    C.captureMessage('sent before close');
    const result = await C.close();
    return { result, sendsAtClose: window.sends };
  });
  assert.deepEqual(closed, { result: true, sendsAtClose: 1 });
  assert.deepEqual(ctx.sink.events.map(textOf), ['sent before close']);

  const after = await ctx.page.evaluate(async () => {
    const C = window.Monitorio;
    const ids = [C.captureMessage('after close'), C.captureException(new Error('after close'))];
    C.addBreadcrumb({ message: 'after close' });
    C.setTag('after', 'close');
    const failed = window.app.nextWindowEvent('error');
    window.app.run(`app.throwError('uncaught after close')`);
    await failed;
    const rejected = window.app.nextWindowEvent('unhandledrejection');
    window.app.rejectWithError('rejected after close');
    await rejected;
    return { ids, again: await C.close(), flushed: await C.flush(), sends: window.sends };
  });

  assert.deepEqual(after, { ids: [null, null], again: true, flushed: true, sends: 1 });
  assert.equal(ctx.sink.requests.length, 1);
  await ctx.waitForPageErrors(2); // the application errors still reach the browser
});

test('init() after close() starts a working SDK again', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ environment: 'first' });
  await ctx.page.evaluate(() => window.Monitorio.close());
  await ctx.init({ environment: 'second' });

  await runInlineScript(ctx.page, `app.throwError('after restart')`);
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  assert.equal(events[0].environment, 'second');
});

test('a second init() replaces the first: new options, an empty scope, one event per error', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ environment: 'first', release: 'web@1' });
  await ctx.page.evaluate(() => {
    const C = window.Monitorio;
    C.setTag('from', 'first');
    C.setUser({ id: 'first-user' });
    C.addBreadcrumb({ message: 'first crumb' });
  });
  await ctx.init({ environment: 'second' });
  await ctx.init({ environment: 'third' });

  await ctx.page.evaluate(() => {
    window.app.scheduleTimeout(() => window.app.throwError('in timeout after re-init'));
  });
  await ctx.sink.waitForEvents(1);
  await runInlineScript(ctx.page, `app.throwError('uncaught after re-init')`);
  await ctx.sink.waitForEvents(2);
  await ctx.page.evaluate(() => {
    console.log('one console call');
    window.Monitorio.captureMessage('message after re-init');
  });
  const events = await ctx.settle();

  assert.deepEqual(events.map(textOf).sort(), [
    'in timeout after re-init',
    'message after re-init',
    'uncaught after re-init',
  ]);
  for (const event of events) {
    assert.equal(event.environment, 'third');
    assert.equal('release' in event, false);
    assert.equal('tags' in event, false);
    assert.equal('user' in event, false);
  }
  const message = byText(events)['message after re-init'];
  assert.deepEqual(
    message.breadcrumbs.map((b) => b.message),
    ['one console call'],
    'console is wrapped once, and the old breadcrumbs are gone',
  );
});

test('an event captured just before the page navigates away is delivered', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    window.Monitorio.captureException(window.app.makeError('captured while leaving'));
    location.href = '/?next=1';
  });
  await ctx.page.waitForURL(`${ctx.site.url}/?next=1`);

  const [event] = await ctx.sink.waitForEvents(1);
  assert.equal(primaryException(event).value, 'captured while leaving');
  assert.equal(event.request.url, `${ctx.site.url}/`);
});

test('events captured in pagehide and visibilitychange handlers are delivered', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    window.addEventListener('pagehide', () => window.Monitorio.captureMessage('captured in pagehide'));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') window.Monitorio.captureMessage('captured when hidden');
    });
  });
  await ctx.page.goto(`${ctx.site.url}/?next=2`);

  const events = await ctx.sink.waitForEvents(2);
  assert.deepEqual(events.map(textOf).sort(), ['captured in pagehide', 'captured when hidden']);
});

test('an error thrown while the page unloads is delivered', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    window.addEventListener('pagehide', function onPageHide() {
      window.app.throwError('thrown in pagehide');
    });
  });
  await ctx.page.goto(`${ctx.site.url}/?next=3`);

  const [event] = await ctx.sink.waitForEvents(1);
  assert.equal(primaryException(event).value, 'thrown in pagehide');
  assert.equal(primaryException(event).mechanism.handled, false);
});

// Chromium cancels a request without keepalive when the page goes away, and allows about
// 64 KB of keepalive request bodies in flight. A large event has to be cut to get out.
const KEEPALIVE_BYTES = 60 * 1024;

/** The first envelope that matches, now or later. Fails when the sink stays without one. */
async function waitForEnvelope(sink, matches) {
  for (let count = 1; ; count++) {
    const hit = (await sink.waitForEnvelopes(count)).find(matches);
    if (hit) return hit;
  }
}

function makeLargeEvent() {
  for (let i = 1; i <= 30; i++) window.Monitorio.addBreadcrumb({ category: 'app', message: `step ${i}` });
  for (let i = 0; i < 25; i++) window.Monitorio.setExtra(`k${i}`, String(i % 10).repeat(4000));
}

for (const [label, listenFirst] of [
  ['added before init()', true],
  ['added after init()', false],
]) {
  test(`a large event captured in a pagehide listener ${label} is cut to fit and delivered`, async (t) => {
    const ctx = await suite.open(t);
    const listen = () =>
      ctx.page.evaluate(() => {
        window.addEventListener('pagehide', () => window.Monitorio.captureMessage('large, captured in pagehide'));
      });

    if (listenFirst) await listen();
    await ctx.init();
    if (!listenFirst) await listen();
    await ctx.page.evaluate(makeLargeEvent);
    await ctx.page.goto(`${ctx.site.url}/?next=4`);

    const envelope = await waitForEnvelope(ctx.sink, (e) => e.raw.length <= KEEPALIVE_BYTES);
    assert.equal(envelope.event.message, 'large, captured in pagehide');
    assert.equal(envelope.event.extra._trimmed, true);
    assert.ok(envelope.event.breadcrumbs.length > 0, 'the small parts stay');
    // The listener that ran before the one of the SDK sent the whole event first. Chromium
    // cancels that request most of the time. When it arrives, it is the same event.
    assert.deepEqual([...new Set(ctx.sink.envelopes.map((e) => e.event.event_id))], [envelope.event.event_id]);
  });
}

test('a large event that is in flight when the page goes away is sent again in a request that survives', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();
  const release = ctx.sink.hold();
  t.after(release);

  await ctx.page.evaluate(makeLargeEvent);
  await ctx.page.evaluate(() => window.Monitorio.captureMessage('large, in flight'));
  const [first] = await ctx.sink.waitForEnvelopes(1);
  assert.ok(first.raw.length > 100_000, 'too large for a keepalive request');
  await ctx.page.goto(`${ctx.site.url}/?next=5`);

  const second = await waitForEnvelope(ctx.sink, (e) => e.raw.length <= KEEPALIVE_BYTES);
  assert.equal(second.event.message, 'large, in flight');
  assert.equal(second.event.event_id, first.event.event_id, 'the server counts an event id once');
  assert.equal(second.event.extra._trimmed, true);
});

test('large events sent one after the other all arrive', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ debug: true });

  // The browser keeps the bytes of a keepalive request reserved until the answer was read.
  await ctx.page.evaluate(async () => {
    const padding = {};
    for (let i = 0; i < 12; i++) padding[`k${i}`] = String(i % 10).repeat(4000);
    for (let i = 0; i < 4; i++) {
      window.Monitorio.captureMessage(`in a row ${i}`, { extra: padding });
      await window.Monitorio.flush(5000);
    }
  });
  const events = await ctx.settle();

  assert.deepEqual(events.map(textOf), ['in a row 0', 'in a row 1', 'in a row 2', 'in a row 3']);
  assert.ok(ctx.sink.envelopes[0].raw.length > 48_000 && ctx.sink.envelopes[0].raw.length < KEEPALIVE_BYTES);
  assert.deepEqual(ctx.consoleMessages.filter((m) => /monitorio-browser/.test(m.text)), []);
});

test('many events captured in one tick all arrive, also when they exceed the keepalive quota', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  // Browsers allow about 64 KB of keepalive request bodies in flight at a time.
  await ctx.page.evaluate(() => {
    const padding = {};
    for (let i = 0; i < 5; i++) padding[`k${i}`] = String(i).repeat(4000);
    for (let i = 0; i < 12; i++) window.Monitorio.captureMessage(`bulk ${i}`, { extra: padding });
  });
  const events = await ctx.settle();

  assert.equal(events.length, 12);
  assert.ok(ctx.sink.envelopes[0].payloadBytes > 20_000);
  assert.deepEqual(ctx.pageErrors, []);
});

test('a delivery is a keepalive POST without credentials until 60 KB are in flight', async (t) => {
  const ctx = await suite.open(t);
  // The SDK keeps the fetch it finds at init(), so a recorder put there first sees its requests.
  await ctx.page.evaluate(() => {
    const nativeFetch = window.fetch;
    window.sdkRequests = [];
    window.fetch = function (input, init = {}) {
      window.sdkRequests.push({
        method: init.method,
        mode: init.mode,
        credentials: init.credentials,
        keepalive: init.keepalive,
        bytes: new Blob([init.body]).size,
      });
      return nativeFetch.call(this, input, init);
    };
  });
  await ctx.init();

  await ctx.page.evaluate(async () => {
    window.Monitorio.captureMessage('small');
    await window.Monitorio.flush();
    const padding = {};
    for (let i = 0; i < 6; i++) padding[`k${i}`] = String(i).repeat(4000);
    for (let i = 0; i < 4; i++) window.Monitorio.captureMessage(`large ${i}`, { extra: padding });
  });
  const events = await ctx.settle();
  const [small, ...large] = (await ctx.page.evaluate(() => window.sdkRequests)).slice(0, 5);

  assert.equal(events.length, 5);
  assert.deepEqual(
    { ...small, bytes: 0 },
    { method: 'POST', mode: 'cors', credentials: 'omit', keepalive: true, bytes: 0 },
  );
  for (const request of large) {
    assert.ok(request.bytes > 24_000 && request.bytes < 30_000, `a large envelope has ${request.bytes} bytes`);
    assert.equal(request.credentials, 'omit');
  }
  // Two fit in 60 KB. The next ones go without keepalive, so the browser does not refuse them.
  assert.deepEqual(large.map((request) => request.keepalive), [true, true, false, false]);
});

test('at most 30 deliveries are in flight; further events are dropped', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  // No delivery can finish while this loop runs, so the 31st event finds the queue full.
  await ctx.page.evaluate(() => {
    for (let i = 0; i < 35; i++) window.Monitorio.captureMessage(`burst ${i}`);
  });
  await ctx.flush();

  assert.equal(ctx.sink.envelopes.length, 30);
  assert.deepEqual(
    ctx.sink.events.map((e) => Number(e.message.slice(6))).sort((a, b) => a - b),
    Array.from({ length: 30 }, (_, i) => i),
    'the first 30 are sent',
  );
});

test('after a 429 the SDK stops sending for the time the server asks', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();
  ctx.sink.respond = { status: 429, headers: { 'Retry-After': '60' } };

  await ctx.page.evaluate(async () => {
    window.Monitorio.captureMessage('rate limited');
    await window.Monitorio.flush();
    window.Monitorio.captureMessage('dropped while limited 1');
    window.Monitorio.captureException(new Error('dropped while limited 2'));
    await window.Monitorio.flush();
  });

  assert.deepEqual(ctx.sink.events.map(textOf), ['rate limited'], 'no retry and no further request');
  assert.deepEqual(ctx.pageErrors, []);
});

test('a 500 from the ingest host is not retried, not reported and leaves no breadcrumb', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ httpClientErrors: true });
  ctx.sink.respond = { status: 500, headers: {} };

  await ctx.page.evaluate(async () => {
    window.Monitorio.captureMessage('first');
    await window.Monitorio.flush();
    window.Monitorio.captureMessage('second');
    await window.Monitorio.flush();
  });

  assert.deepEqual(ctx.sink.events.map(textOf).sort(), ['first', 'second']);
  assert.equal(ctx.sink.requests.length, 2);
  assert.equal('breadcrumbs' in byText(ctx.sink.events).second, false);
  assert.deepEqual(ctx.pageErrors, []);
  assert.deepEqual(
    ctx.consoleMessages.filter((m) => m.type !== 'error'),
    [],
    'nothing logged by the SDK; the browser itself logs the failed request',
  );
});

test('debug: true logs delivery problems without turning them into breadcrumbs', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ debug: true });
  ctx.sink.respond = { status: 500, headers: {} };

  await ctx.page.evaluate(async () => {
    window.Monitorio.captureMessage('first');
    await window.Monitorio.flush();
    window.Monitorio.captureMessage('second');
    await window.Monitorio.flush();
  });

  const warnings = ctx.consoleMessages.filter((m) => m.type === 'warning').map((m) => m.text);
  assert.deepEqual(warnings, [
    '[monitorio-browser] Ingest returned HTTP 500.',
    '[monitorio-browser] Ingest returned HTTP 500.',
  ]);
  assert.equal('breadcrumbs' in byText(ctx.sink.events).second, false);
});

test('an unreachable ingest host causes no error in the page and no event about itself', async (t) => {
  const ctx = await suite.open(t);
  const port = await closedPort();

  const seen = await ctx.page.evaluate(
    async ([ingestKey, ingestUrl]) => {
      const C = window.Monitorio;
      const built = [];
      C.init({
        ingestKey,
        ingestUrl,
        httpClientErrors: true,
        captureConsoleErrors: true,
        beforeSend(event) {
          built.push({ text: event.message, breadcrumbs: (event.breadcrumbs || []).length });
          return event;
        },
      });
      C.captureMessage('first');
      const drained = await C.flush(5000);
      C.captureMessage('second');
      const drainedAgain = await C.flush(5000);
      return { built, drained, drainedAgain };
    },
    [INGEST_KEY, `http://127.0.0.1:${port}`],
  );

  assert.deepEqual(seen, {
    built: [
      { text: 'first', breadcrumbs: 0 },
      { text: 'second', breadcrumbs: 0 },
    ],
    drained: true,
    drainedAgain: true,
  });
  assert.deepEqual(ctx.pageErrors, [], 'no unhandled rejection from the failed request');
  assert.equal(ctx.sink.requests.length, 0);
});

test('a custom transport receives the envelope instead of the network', async (t) => {
  const ctx = await suite.open(t);

  const calls = await ctx.page.evaluate(
    async ([ingestKey, ingestUrl]) => {
      const C = window.Monitorio;
      const seen = [];
      C.init({
        ingestKey,
        ingestUrl,
        transport(request) {
          seen.push({
            url: request.url,
            headers: request.headers,
            lines: request.body.split('\n').length,
            sameEvent: JSON.parse(request.body.split('\n')[2]).event_id === request.event.event_id,
          });
          return { status: 200 };
        },
      });
      C.captureMessage('through the custom transport');
      await C.flush();
      return seen;
    },
    [INGEST_KEY, ctx.sink.url],
  );

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, new RegExp(`^${ctx.sink.url}/e\\?sentry_key=${INGEST_KEY}&`));
  assert.deepEqual(calls[0].headers, { 'Content-Type': 'text/plain;charset=UTF-8' });
  assert.equal(calls[0].lines, 4);
  assert.equal(calls[0].sameEvent, true);
  assert.equal(ctx.sink.requests.length, 0);
});
