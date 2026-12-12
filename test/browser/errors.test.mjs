// Errors the application did not catch: window.onerror, unhandledrejection, and callbacks
// handed to timers, animation frames, event targets and XHR.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { primaryException, runInlineScript, startSite, topFrame, useBrowser, FIXTURES } from './harness.mjs';

const suite = useBrowser();

const ONERROR = 'auto.browser.global_handlers.onerror';
const ONREJECTION = 'auto.browser.global_handlers.onunhandledrejection';

function assertNoSdkFrames(event) {
  for (const value of event.exception.values) {
    for (const frame of value.stacktrace?.frames || []) {
      assert.doesNotMatch(frame.function, /__monitorio_/, 'SDK wrapper frames are stripped');
      assert.doesNotMatch(frame.filename, /\/dist\/index\.mjs$/, 'no frame points into the SDK');
    }
  }
}

test('uncaught Error: one unhandled event with the stack of the throw', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await runInlineScript(ctx.page, `app.throwError('uncaught boom')`);
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.level, 'error');
  assert.equal(event.message, undefined);
  assert.equal(event.exception.values.length, 1);
  const exception = primaryException(event);
  assert.equal(exception.type, 'Error');
  assert.equal(exception.value, 'uncaught boom');
  assert.deepEqual(exception.mechanism, { type: ONERROR, handled: false });

  const frames = exception.stacktrace.frames;
  assert.ok(frames.length >= 2, 'caller frames come first, the throwing frame last');
  const top = topFrame(event);
  assert.equal(top.filename, `${ctx.site.url}/app.js`);
  assert.match(top.function, /throwError$/);
  assert.equal(top.in_app, true);
  assert.ok(Number.isInteger(top.lineno) && top.lineno > 0);
  assert.ok(Number.isInteger(top.colno) && top.colno > 0);
  for (const frame of frames) {
    assert.deepEqual(
      Object.keys(frame).filter((k) => !['filename', 'function', 'in_app', 'lineno', 'colno'].includes(k)),
      [],
    );
  }
  assertNoSdkFrames(event);

  // The SDK observes the error; the browser still reports it as uncaught.
  await ctx.waitForPageErrors(1);
  assert.equal(ctx.pageErrors.length, 1);
  assert.equal(ctx.pageErrors[0].message, 'uncaught boom');
});

test('uncaught error types keep their name: TypeError and an Error subclass', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await runInlineScript(ctx.page, `app.throwTypeError()`);
  await ctx.sink.waitForEvents(1);
  await runInlineScript(ctx.page, `app.throwCheckoutError('card declined')`);
  await ctx.sink.waitForEvents(2);
  const events = await ctx.settle();

  assert.equal(events.length, 2);
  const byType = Object.fromEntries(events.map((e) => [primaryException(e).type, e]));
  assert.match(primaryException(byType.TypeError).value, /null/);
  assert.match(topFrame(byType.TypeError).function, /throwTypeError$/);
  assert.equal(primaryException(byType.CheckoutError).value, 'card declined');
  assert.match(topFrame(byType.CheckoutError).function, /throwCheckoutError$/);
});

test('error.cause becomes a chain, oldest cause first and the thrown error last', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await runInlineScript(ctx.page, `app.throwWithCause('order failed', 'card declined')`);
  await ctx.sink.waitForEvents(1);
  const [event] = await ctx.settle();

  const values = event.exception.values;
  assert.deepEqual(values.map((v) => v.value), ['card declined', 'order failed']);
  assert.deepEqual(values[1].mechanism, { type: ONERROR, handled: false, exception_id: 0 });
  assert.deepEqual(values[0].mechanism, {
    type: 'chained',
    handled: false,
    exception_id: 1,
    parent_id: 0,
    source: 'cause',
  });
  assert.match(values[0].stacktrace.frames.at(-1).function, /throwError$/);
  assert.match(values[1].stacktrace.frames.at(-1).function, /throwWithCause$/);
});

test('AggregateError reports its members and marks the group', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await runInlineScript(
    ctx.page,
    `throw new AggregateError([new Error('first'), new TypeError('second')], 'all failed')`,
  );
  await ctx.sink.waitForEvents(1);
  const [event] = await ctx.settle();

  const values = event.exception.values;
  assert.deepEqual(
    values.map((v) => [v.type, v.value, v.mechanism.source]),
    [
      ['Error', 'first', 'errors[0]'],
      ['TypeError', 'second', 'errors[1]'],
      ['AggregateError', 'all failed', undefined],
    ],
  );
  assert.deepEqual(values[2].mechanism, {
    type: ONERROR,
    handled: false,
    exception_id: 0,
    is_exception_group: true,
  });
});

for (const [label, code, expected] of [
  ['a string', `throw 'out of stock'`, 'out of stock'],
  ['a number', `throw 503`, '503'],
  ['an object', `throw { code: 42, reason: 'nope' }`, '{"code":42,"reason":"nope"}'],
]) {
  test(`uncaught throw of ${label} is one synthetic event without a stack`, async (t) => {
    const ctx = await suite.open(t);
    await ctx.init();

    await runInlineScript(ctx.page, code);
    await ctx.sink.waitForEvents(1);
    const events = await ctx.settle();

    assert.equal(events.length, 1);
    const exception = primaryException(events[0]);
    assert.equal(exception.type, 'Error');
    assert.equal(exception.value, expected);
    assert.deepEqual(exception.mechanism, { type: ONERROR, handled: false, synthetic: true });
    assert.equal(exception.stacktrace, undefined);
  });
}

test('uncaught throw of null from a script file points at the file, line and column', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const script = document.createElement('script');
    script.src = '/throw-null.js';
    document.head.appendChild(script);
  });
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  const exception = primaryException(events[0]);
  assert.equal(exception.type, 'Error');
  assert.equal(exception.value, 'Uncaught null');
  assert.deepEqual(exception.mechanism, { type: ONERROR, handled: false, synthetic: true });
  assert.equal(exception.stacktrace.frames.length, 1);
  const [frame] = exception.stacktrace.frames;
  assert.equal(frame.filename, `${ctx.site.url}/throw-null.js`);
  assert.equal(frame.lineno, 3);
  assert.ok(frame.colno > 0);
});

test('uncaught throw of a string from a script file keeps the place the browser names', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const script = document.createElement('script');
    script.src = '/throw-string.js';
    document.head.appendChild(script);
  });
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  const exception = primaryException(events[0]);
  assert.equal(exception.type, 'Error');
  assert.equal(exception.value, 'a string thrown by a script');
  assert.deepEqual(exception.mechanism, { type: ONERROR, handled: false, synthetic: true });
  assert.equal(exception.stacktrace.frames.length, 1);
  const [frame] = exception.stacktrace.frames;
  assert.equal(frame.filename, `${ctx.site.url}/throw-string.js`);
  assert.equal(frame.lineno, 3);
  assert.ok(frame.colno > 0);
});

test('uncaught throw of null with no file name has no stack, not the stack of the SDK', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  // An inline script that was inserted by a script has an empty ErrorEvent.filename.
  await runInlineScript(ctx.page, `throw null`);
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  const exception = primaryException(events[0]);
  assert.equal(exception.value, 'Uncaught null');
  assert.deepEqual(exception.mechanism, { type: ONERROR, handled: false, synthetic: true });
  assert.equal(exception.stacktrace, undefined);
});

test('unhandled rejection with an Error', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await runInlineScript(ctx.page, `app.rejectWithError('request failed')`);
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  const exception = primaryException(events[0]);
  assert.equal(exception.type, 'Error');
  assert.equal(exception.value, 'request failed');
  assert.deepEqual(exception.mechanism, { type: ONREJECTION, handled: false });
  assert.equal(topFrame(events[0]).filename, `${ctx.site.url}/app.js`);
  assert.match(topFrame(events[0]).function, /makeError$/);
  assertNoSdkFrames(events[0]);
  await ctx.waitForPageErrors(1);
  assert.equal(ctx.pageErrors.length, 1, 'the browser still reports the rejection');
});

test('an error thrown in a promise callback is an unhandled rejection', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await runInlineScript(ctx.page, `Promise.resolve().then(function step() { app.throwError('in then'); })`);
  await ctx.sink.waitForEvents(1);
  const [event] = await ctx.settle();

  assert.deepEqual(primaryException(event).mechanism, { type: ONREJECTION, handled: false });
  assert.match(topFrame(event).function, /throwError$/);
});

for (const [label, code, value, serialized] of [
  ['a string', `app.rejectWith('timed out')`, 'Non-Error promise rejection captured with value: timed out', 'timed out'],
  ['a number', `app.rejectWith(404)`, 'Non-Error promise rejection captured with value: 404', 404],
  ['null', `app.rejectWith(null)`, 'Non-Error promise rejection captured with value: null', null],
  ['undefined', `app.rejectWith(undefined)`, 'Non-Error promise rejection captured with value: undefined', undefined],
  [
    'an object',
    `app.rejectWith({ status: 500, body: 'oops' })`,
    'Object captured as promise rejection with keys: body, status',
    { status: 500, body: 'oops' },
  ],
  ['an empty object', `app.rejectWith({})`, 'Non-Error promise rejection captured with value: {}', {}],
]) {
  test(`unhandled rejection with ${label}`, async (t) => {
    const ctx = await suite.open(t);
    await ctx.init();

    await runInlineScript(ctx.page, code);
    await ctx.sink.waitForEvents(1);
    const events = await ctx.settle();

    assert.equal(events.length, 1);
    const exception = primaryException(events[0]);
    assert.equal(exception.type, 'UnhandledRejection');
    assert.equal(exception.value, value);
    assert.deepEqual(exception.mechanism, { type: ONREJECTION, handled: false, synthetic: true });
    assert.equal(exception.stacktrace, undefined, 'no stack: the SDK must not invent one');
    assert.deepEqual(events[0].extra?.__serialized__, serialized);
  });
}

test('unhandled rejection with a DOMException keeps its name', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await runInlineScript(ctx.page, `app.rejectWith(new DOMException('The user aborted a request.', 'AbortError'))`);
  await ctx.sink.waitForEvents(1);
  const [event] = await ctx.settle();

  const exception = primaryException(event);
  assert.equal(exception.type, 'AbortError');
  assert.equal(exception.value, 'The user aborted a request.');
  assert.deepEqual(exception.mechanism, { type: ONREJECTION, handled: false });
});

test('a rejection the application handles is not reported', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(async () => {
    await Promise.reject(new Error('handled rejection')).catch(() => undefined);
    try {
      window.app.throwError('caught by the app');
    } catch {
      // handled
    }
  });

  assert.deepEqual(await ctx.settle(), []);
  assert.deepEqual(ctx.pageErrors, []);
});

for (const [api, schedule, callbackName, argumentsExtra] of [
  ['setTimeout', 'scheduleTimeout', 'onTimeout', []],
  ['setInterval', 'scheduleInterval', 'onInterval', []],
  ['requestAnimationFrame', 'scheduleFrame', 'onFrame', null],
]) {
  test(`error in a ${api} callback: one event with the ${api} mechanism`, async (t) => {
    const ctx = await suite.open(t);
    await ctx.init();

    await ctx.page.evaluate(
      ([fn, message]) => {
        window.app[fn](() => window.app.throwError(message));
      },
      [schedule, `in ${api}`],
    );
    await ctx.sink.waitForEvents(1);
    const events = await ctx.settle();

    assert.equal(events.length, 1, 'the rethrown error is not reported again by window.onerror');
    const exception = primaryException(events[0]);
    assert.equal(exception.value, `in ${api}`);
    assert.deepEqual(exception.mechanism, { type: `auto.browser.browserapierrors.${api}`, handled: false });
    assert.match(topFrame(events[0]).function, /throwError$/);
    assert.ok(
      exception.stacktrace.frames.some((f) => f.function.endsWith(callbackName) && f.filename.endsWith('/app.js')),
      `the ${callbackName} callback is in the stack`,
    );
    assertNoSdkFrames(events[0]);
    if (argumentsExtra) assert.deepEqual(events[0].extra.arguments, argumentsExtra);
    else assert.equal(typeof events[0].extra.arguments[0], 'number', 'the frame timestamp');

    await ctx.waitForPageErrors(1);
    assert.equal(ctx.pageErrors.length, 1, 'the error is rethrown to the browser');
  });
}

test('error in an event listener: one event that names the event and the handler', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    window.app.listen(document.getElementById('save'), 'click', () => window.app.throwError('in listener'));
  });
  await ctx.page.click('#save');
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  const exception = primaryException(events[0]);
  assert.equal(exception.value, 'in listener');
  assert.deepEqual(exception.mechanism, {
    type: 'auto.browser.browserapierrors.addEventListener',
    handled: false,
    data: { event: 'click', handler: 'onEvent' },
  });
  assert.match(topFrame(events[0]).function, /throwError$/);
  assertNoSdkFrames(events[0]);
  // The DOM event is summarised, not serialised.
  assert.deepEqual(events[0].extra.arguments, [
    {
      type: 'click',
      isTrusted: true,
      target: '[object HTMLButtonElement]',
      currentTarget: '[object HTMLButtonElement]',
    },
  ]);
  await ctx.waitForPageErrors(1);
  assert.equal(ctx.pageErrors.length, 1);
});

test('a listener added before init() is still reported, through window.onerror', async (t) => {
  const ctx = await suite.open(t);
  await ctx.page.evaluate(() => {
    window.app.listen(document.getElementById('save'), 'click', () => window.app.throwError('early listener'));
  });
  await ctx.init();

  await ctx.page.click('#save');
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  assert.equal(primaryException(events[0]).value, 'early listener');
  assert.deepEqual(primaryException(events[0]).mechanism, { type: ONERROR, handled: false });
});

test('error in an inline onclick attribute is reported through window.onerror', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.click('#inline-throw');
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  assert.equal(primaryException(events[0]).value, 'inline handler error');
  assert.deepEqual(primaryException(events[0]).mechanism, { type: ONERROR, handled: false });
});

test('error in an XHR onload handler', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    window.app.requestThenThrow('/app.js', () => window.app.throwError('in onload'));
  });
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  assert.deepEqual(primaryException(events[0]).mechanism, {
    type: 'auto.browser.browserapierrors.xhr.onload',
    handled: false,
    data: { handler: 'onLoad' },
  });
  assert.match(topFrame(events[0]).function, /throwError$/);
});

for (const [label, thrower, value] of [
  ['a string', `() => { throw 'primitive in timer'; }`, 'primitive in timer'],
  ['undefined', `() => { throw undefined; }`, 'undefined'],
  ['null', `() => { throw null; }`, 'null'],
]) {
  test(`${label} thrown in a timer callback is reported once`, async (t) => {
    const ctx = await suite.open(t);
    await ctx.init();

    await runInlineScript(ctx.page, `app.scheduleTimeout(${thrower})`);
    await ctx.sink.waitForEvents(1);
    const events = await ctx.settle();

    assert.equal(events.length, 1);
    const exception = primaryException(events[0]);
    assert.equal(exception.value, value);
    assert.deepEqual(exception.mechanism, {
      type: 'auto.browser.browserapierrors.setTimeout',
      handled: false,
      synthetic: true,
    });
  });
}

test('an error passed to captureException and then thrown is reported once', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await runInlineScript(
    ctx.page,
    `try { app.throwError('reported by hand') } catch (e) { Monitorio.captureException(e); throw e; }`,
  );
  await ctx.waitForPageErrors(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  assert.deepEqual(primaryException(events[0]).mechanism, { type: 'generic', handled: true });
});

test('the same error object rejected and thrown again is reported once', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await runInlineScript(
    ctx.page,
    `const shared = app.makeError('shared error');
     Promise.reject(shared);
     app.scheduleTimeout(() => { throw shared; });`,
  );
  await ctx.sink.waitForEvents(1);
  await ctx.waitForPageErrors(2); // the rejection and the rethrow
  const events = await ctx.settle();

  assert.equal(events.length, 1);
});

test("the page's own onerror and unhandledrejection handlers still run", async (t) => {
  const ctx = await suite.open(t);
  await ctx.page.evaluate(() => {
    window.seen = [];
    window.onerror = (message) => {
      window.seen.push(`onerror: ${message}`);
    };
    window.onunhandledrejection = (event) => {
      window.seen.push(`onunhandledrejection: ${event.reason.message}`);
    };
  });
  await ctx.init();

  await runInlineScript(ctx.page, `app.rejectWithError('r1'); app.throwError('e1')`);
  await ctx.sink.waitForEvents(2);
  const events = await ctx.settle();

  assert.equal(events.length, 2);
  assert.deepEqual((await ctx.page.evaluate(() => window.seen)).sort(), [
    'onerror: Uncaught Error: e1',
    'onunhandledrejection: r1',
  ]);
});

test('a failed image or script load is not reported as an error', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(
    () =>
      new Promise((resolve) => {
        const image = new Image();
        image.onerror = () => resolve();
        image.src = '/missing.png';
        document.body.appendChild(image);
      }),
  );

  assert.deepEqual(await ctx.settle(), []);
});

test('"Script error." from a cross-origin script is ignored by default', async (t) => {
  const other = await startSite({ mounts: { '/': FIXTURES } });
  t.after(() => other.close());
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate((src) => {
    const script = document.createElement('script');
    script.src = src;
    document.head.appendChild(script);
  }, `${other.url}/third-party.js`);
  await ctx.waitForPageErrors(1);

  assert.deepEqual(await ctx.settle(), []);
});

test('"Script error." is sent without a stack when the default ignore list is off', async (t) => {
  const other = await startSite({ mounts: { '/': FIXTURES } });
  t.after(() => other.close());
  const ctx = await suite.open(t);
  await ctx.init({ ignoreErrorsDefaults: false });

  await ctx.page.evaluate((src) => {
    const script = document.createElement('script');
    script.src = src;
    document.head.appendChild(script);
  }, `${other.url}/third-party.js`);
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  const exception = primaryException(events[0]);
  assert.equal(exception.value, 'Script error.');
  assert.deepEqual(exception.mechanism, { type: ONERROR, handled: false, synthetic: true });
  assert.equal(exception.stacktrace, undefined);
  assert.doesNotMatch(JSON.stringify(events[0]), /details the page must not see/);
});
