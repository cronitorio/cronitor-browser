// What decides whether an event is sent: beforeSend, ignoreErrors, URL filters, dedupe, sampling.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INGEST_KEY, byText, primaryException, runInlineScript, textOf, useBrowser } from './harness.mjs';

const suite = useBrowser();

test('beforeSend can change the event and sees the original exception', async (t) => {
  const ctx = await suite.open(t);

  const sameObject = await ctx.page.evaluate(
    ([ingestKey, ingestUrl]) => {
      const C = window.Monitorio;
      const hints = [];
      C.init({
        ingestKey,
        ingestUrl,
        beforeSend(event, hint) {
          hints.push(hint);
          event.tags = { ...event.tags, reviewed: 'yes' };
          if (event.exception) event.exception.values[0].value = '[scrubbed]';
          if (event.request) delete event.request.headers;
          return event;
        },
      });
      const error = window.app.makeError('card 4111 1111 1111 1111 declined');
      C.captureException(error);
      C.captureMessage('a message');
      return hints[0].originalException === error && hints[1].originalException === undefined;
    },
    [INGEST_KEY, ctx.sink.url],
  );
  const events = await ctx.settle();
  const exceptionEvent = events.find((e) => e.exception);
  const messageEvent = events.find((e) => e.message);

  assert.equal(sameObject, true);
  assert.equal(primaryException(exceptionEvent).value, '[scrubbed]');
  assert.deepEqual(exceptionEvent.tags, { reviewed: 'yes' });
  assert.equal('headers' in exceptionEvent.request, false);
  assert.deepEqual(messageEvent.tags, { reviewed: 'yes' });
  for (const envelope of ctx.sink.envelopes) assert.doesNotMatch(envelope.raw.toString('utf8'), /4111/);
});

test('beforeSend also runs for uncaught errors and rejections', async (t) => {
  const ctx = await suite.open(t);

  await ctx.page.evaluate(
    ([ingestKey, ingestUrl]) => {
      window.Monitorio.init({
        ingestKey,
        ingestUrl,
        beforeSend(event, hint) {
          event.extra = { ...event.extra, original: String(hint.originalException) };
          return event;
        },
      });
    },
    [INGEST_KEY, ctx.sink.url],
  );
  await runInlineScript(ctx.page, `app.rejectWith('plain reason'); app.throwError('uncaught')`);
  await ctx.sink.waitForEvents(2);
  const events = await ctx.settle();

  assert.deepEqual(events.map((e) => e.extra.original).sort(), ['Error: uncaught', 'plain reason']);
  assert.equal(byText(events).uncaught.extra.original, 'Error: uncaught');
});

test('beforeSend returning null, or throwing, drops the event', async (t) => {
  const ctx = await suite.open(t);

  const result = await ctx.page.evaluate(
    ([ingestKey, ingestUrl]) => {
      const C = window.Monitorio;
      C.init({
        ingestKey,
        ingestUrl,
        beforeSend(event) {
          const text = event.message || event.exception.values[0].value;
          if (text.includes('drop')) return null;
          if (text.includes('explode')) throw new Error('hook failed');
          return event;
        },
      });
      const kept = C.captureMessage('keep me');
      return {
        kept,
        dropped: [C.captureMessage('drop me'), C.captureException(new Error('drop me too')), C.captureMessage('explode')],
        lastEventId: C.lastEventId(),
      };
    },
    [INGEST_KEY, ctx.sink.url],
  );
  await runInlineScript(ctx.page, `app.throwError('drop this uncaught error')`);
  await ctx.waitForPageErrors(1);
  const events = await ctx.settle();

  assert.deepEqual(events.map((e) => e.message), ['keep me']);
  assert.deepEqual(result.dropped, [null, null, null]);
  assert.equal(result.lastEventId, result.kept, 'a dropped event does not become the last event');
  await ctx.waitForPageErrors(1);
  assert.equal(ctx.pageErrors.length, 1, 'only the uncaught application error, not the hook failure');
});

test('beforeSend may be async: the event is sent when the promise resolves', async (t) => {
  const ctx = await suite.open(t);

  const drained = await ctx.page.evaluate(
    async ([ingestKey, ingestUrl]) => {
      const C = window.Monitorio;
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      C.init({
        ingestKey,
        ingestUrl,
        async beforeSend(event) {
          await gate;
          if (event.message === 'async drop') return null;
          event.tags = { async: 'yes' };
          return event;
        },
      });
      C.captureMessage('async keep');
      C.captureMessage('async drop');
      const early = await C.flush(50);
      release();
      return [early, await C.flush(5000)];
    },
    [INGEST_KEY, ctx.sink.url],
  );

  assert.deepEqual(drained, [false, true], 'flush() waits for a pending beforeSend');
  assert.deepEqual(ctx.sink.events.map((e) => [e.message, e.tags]), [['async keep', { async: 'yes' }]]);
});

test('ignoreErrors drops matching events: substring, RegExp, and "Type: value"', async (t) => {
  const ctx = await suite.open(t);

  await ctx.page.evaluate(
    ([ingestKey, ingestUrl]) => {
      const C = window.Monitorio;
      C.init({
        ingestKey,
        ingestUrl,
        ignoreErrors: ['Network request failed', /^ChunkLoadError: /, /quota exceeded/i],
      });
      C.captureException(new Error('Network request failed (offline)'));
      const chunk = new Error('Loading chunk 7 failed');
      chunk.name = 'ChunkLoadError';
      C.captureException(chunk);
      C.captureMessage('Storage QUOTA EXCEEDED for user');
      C.captureException(new Error('a real problem'));
      C.captureMessage('a real message');
    },
    [INGEST_KEY, ctx.sink.url],
  );
  await runInlineScript(ctx.page, `app.throwError('Network request failed while uncaught')`);
  await ctx.waitForPageErrors(1);
  const events = await ctx.settle();

  assert.deepEqual(events.map(textOf).sort(), ['a real message', 'a real problem']);
});

test('the default ignore list drops known browser noise unless it is turned off', async (t) => {
  const ctx = await suite.open(t);
  const noise = 'ResizeObserver loop completed with undelivered notifications.';
  await ctx.init();

  await runInlineScript(ctx.page, `throw new Error(${JSON.stringify(noise)})`);
  await ctx.waitForPageErrors(1);
  assert.deepEqual(await ctx.settle(), []);

  await ctx.init({ ignoreErrorsDefaults: false });
  await runInlineScript(ctx.page, `throw new Error(${JSON.stringify(noise)})`);
  await ctx.sink.waitForEvents(2); // the marker of the first half, then the error
  const events = await ctx.settle();
  assert.deepEqual(events.map((e) => primaryException(e).value), [noise]);
});

test('denyUrls drops events whose throwing frame matches', async (t) => {
  const ctx = await suite.open(t);

  await ctx.page.evaluate(
    ([ingestKey, ingestUrl]) => {
      window.Monitorio.init({ ingestKey, ingestUrl, denyUrls: [/\/app\.js$/] });
    },
    [INGEST_KEY, ctx.sink.url],
  );
  await runInlineScript(ctx.page, `app.throwError('thrown in app.js')`);
  await ctx.waitForPageErrors(1);
  await ctx.page.evaluate(() => {
    const script = document.createElement('script');
    script.src = '/throw-null.js'; // its only frame is /throw-null.js
    document.head.appendChild(script);
  });
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.deepEqual(events.map(textOf), ['Uncaught null']);
});

test('allowUrls keeps only events whose throwing frame matches; events without frames pass', async (t) => {
  const ctx = await suite.open(t);

  await ctx.page.evaluate(
    ([ingestKey, ingestUrl]) => {
      window.Monitorio.init({ ingestKey, ingestUrl, allowUrls: ['/app.js'] });
    },
    [INGEST_KEY, ctx.sink.url],
  );
  await ctx.page.evaluate(() => {
    const script = document.createElement('script');
    script.src = '/throw-null.js'; // its only frame is /throw-null.js
    document.head.appendChild(script);
  });
  await ctx.waitForPageErrors(1);
  await runInlineScript(ctx.page, `app.throwError('thrown in app.js')`);
  await ctx.sink.waitForEvents(1);
  await ctx.page.evaluate(() => window.Monitorio.captureMessage('no frames at all'));
  const events = await ctx.settle();

  assert.deepEqual(events.map(textOf).sort(), ['no frames at all', 'thrown in app.js']);
});

test('dedupe drops an event that repeats the one before it', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const ids = await ctx.page.evaluate(() => {
    const C = window.Monitorio;
    const out = [];
    const failing = () => window.app.makeError('same failure');
    for (let i = 0; i < 3; i++) out.push(C.captureException(failing())); // same type, value and frames
    out.push(C.captureException(window.app.makeError('another failure')));
    out.push(C.captureException(failing())); // differs from the event before it
    out.push(C.captureMessage('same message'));
    out.push(C.captureMessage('same message'));
    out.push(C.captureMessage('same message', 'warning')); // another level
    return out.map((id) => typeof id);
  });
  const events = await ctx.settle();

  assert.deepEqual(ids, ['string', 'object', 'object', 'string', 'string', 'string', 'object', 'string']);
  assert.deepEqual(
    events.map((e) => (e.message ? `${e.level}: ${e.message}` : primaryException(e).value)).sort(),
    ['another failure', 'info: same message', 'same failure', 'same failure', 'warning: same message'],
  );
});

test('an error thrown again and again by a timer is sent once', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(
    () =>
      new Promise((resolve) => {
        let runs = 0;
        const id = setInterval(function poll() {
          runs += 1;
          if (runs === 4) {
            clearInterval(id);
            resolve();
          }
          window.app.throwError('polling failed');
        }, 1);
      }),
  );
  const events = await ctx.settle();

  await ctx.waitForPageErrors(4);
  assert.equal(ctx.pageErrors.length, 4);
  assert.equal(events.length, 1);
});

test('dedupe: false sends every repeat', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ dedupe: false });

  await ctx.page.evaluate(() => {
    const C = window.Monitorio;
    for (let i = 0; i < 3; i++) C.captureException(window.app.makeError('same failure'));
    C.captureMessage('same message');
    C.captureMessage('same message');
  });
  const events = await ctx.settle();

  assert.equal(events.length, 5);
  assert.equal(events[0].sdk.integrations.includes('Dedupe'), false);
});

test('dedupe: false still sends one event for one error, however it reaches the SDK', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ dedupe: false });

  await ctx.page.evaluate(() => {
    const { app, Monitorio } = window;
    // Seen by the timer wrapper and by window.onerror.
    app.scheduleTimeout(() => app.throwError('thrown in a timer'));
    // Captured by the application, then seen by window.onerror.
    app.scheduleTimeout(() => {
      const error = app.makeError('captured, then thrown');
      Monitorio.captureException(error);
      throw error;
    });
    // Captured by the application, then seen as an unhandled rejection.
    const rejected = app.makeError('captured, then rejected');
    Monitorio.captureException(rejected);
    app.rejectWith(rejected);
  });
  await ctx.waitForPageErrors(3);
  const events = await ctx.settle();

  assert.deepEqual(
    events.map((e) => `${primaryException(e).value}: ${primaryException(e).mechanism.type}`).sort(),
    [
      'captured, then rejected: generic',
      'captured, then thrown: generic',
      'thrown in a timer: auto.browser.browserapierrors.setTimeout',
    ],
  );
});

test('sampleRate 0 sends nothing; a fraction is compared with Math.random()', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ sampleRate: 0 });

  const none = await ctx.page.evaluate(async () => {
    const ids = [window.Monitorio.captureMessage('never'), window.Monitorio.captureException(new Error('never'))];
    await window.Monitorio.flush();
    return ids;
  });
  assert.deepEqual(none, [null, null]);
  assert.equal(ctx.sink.requests.length, 0);

  await ctx.init({ sampleRate: 0.25 });
  await ctx.page.evaluate(async () => {
    const random = Math.random;
    Math.random = () => 0.2;
    window.Monitorio.captureMessage('sampled in');
    Math.random = () => 0.3;
    window.Monitorio.captureMessage('sampled out');
    Math.random = random;
    await window.Monitorio.flush();
  });
  assert.deepEqual(ctx.sink.events.map((e) => e.message), ['sampled in']);
});
