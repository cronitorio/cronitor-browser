// The manual API: captureException, captureMessage, lastEventId.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byText, primaryException, topFrame, useBrowser } from './harness.mjs';

const suite = useBrowser();

test('captureException(Error) sends a handled event and returns its id', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const ids = await ctx.page.evaluate(() => {
    const id = window.Monitorio.captureException(window.app.makeError('saved by hand'));
    return [id, window.Monitorio.lastEventId()];
  });
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  const [event] = events;
  assert.match(ids[0], /^[0-9a-f]{32}$/);
  assert.equal(ids[1], ids[0]);
  assert.equal(event.event_id, ids[0]);
  assert.equal(event.level, 'error');
  const exception = primaryException(event);
  assert.equal(exception.type, 'Error');
  assert.equal(exception.value, 'saved by hand');
  assert.deepEqual(exception.mechanism, { type: 'generic', handled: true });
  assert.equal(topFrame(event).filename, `${ctx.site.url}/app.js`);
  assert.match(topFrame(event).function, /makeError$/);
  assert.deepEqual(ctx.pageErrors, []);
});

test('captureException applies the level, tags, extra and contexts of the hint', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    window.Monitorio.captureException(window.app.makeError('with hint'), {
      level: 'warning',
      tags: { area: 'checkout' },
      extra: { attempt: 3 },
      contexts: { order: { id: 42 } },
      mechanism: { type: 'custom.retry', handled: false },
    });
    window.Monitorio.captureException(window.app.makeError('with capture context'), {
      captureContext: { level: 'fatal', tags: { area: 'cart' }, fingerprint: ['cart', 'total'], transaction: '/cart' },
    });
    window.Monitorio.captureException(window.app.makeError('plain'));
  });
  const events = await ctx.settle();
  assert.equal(events.length, 3);
  const { 'with hint': withHint, 'with capture context': withContext, plain } = byText(events);

  assert.equal(withHint.level, 'warning');
  assert.deepEqual(withHint.tags, { area: 'checkout' });
  assert.deepEqual(withHint.extra, { attempt: 3 });
  assert.deepEqual(withHint.contexts.order, { id: 42 });
  assert.deepEqual(primaryException(withHint).mechanism, { type: 'custom.retry', handled: false });

  assert.equal(withContext.level, 'fatal');
  assert.deepEqual(withContext.tags, { area: 'cart' });
  assert.deepEqual(withContext.fingerprint, ['cart', 'total']);
  assert.equal(withContext.transaction, '/cart');

  // Nothing of the two calls above stays on the scope.
  assert.equal(plain.level, 'error');
  for (const key of ['tags', 'extra', 'fingerprint', 'transaction']) assert.equal(key in plain, false, key);
  assert.equal(plain.contexts.order, undefined);
});

for (const [label, expression, value] of [
  ['a string', `'not an error'`, 'not an error'],
  ['a number', `42`, '42'],
  ['undefined', `undefined`, 'undefined'],
  ['null', `null`, 'null'],
  ['an object', `({ code: 'E_STOCK', items: [1, 2] })`, '{"code":"E_STOCK","items":[1,2]}'],
]) {
  test(`captureException(${label}) sends a synthetic exception without a stack`, async (t) => {
    const ctx = await suite.open(t);
    await ctx.init();

    await ctx.page.evaluate((source) => {
      window.Monitorio.captureException(new Function(`return ${source}`)());
    }, expression);
    const events = await ctx.settle();

    assert.equal(events.length, 1);
    const exception = primaryException(events[0]);
    assert.equal(exception.type, 'Error');
    assert.equal(exception.value, value);
    assert.deepEqual(exception.mechanism, { type: 'generic', handled: true, synthetic: true });
    assert.equal(exception.stacktrace, undefined);
  });
}

test('captureException accepts an error-like object from another realm', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const foreign = new frame.contentWindow.RangeError('from an iframe');
    window.Monitorio.captureException(foreign);
  });
  const [event] = await ctx.settle();

  assert.equal(primaryException(event).type, 'RangeError');
  assert.equal(primaryException(event).value, 'from an iframe');
  assert.equal(primaryException(event).mechanism.synthetic, undefined);
});

test('captureMessage sends a message event with level info and no stack trace', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const ids = await ctx.page.evaluate(() => {
    const id = window.Monitorio.captureMessage('Checkout slow for order 42');
    return [id, window.Monitorio.lastEventId()];
  });
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.event_id, ids[0]);
  assert.equal(ids[1], ids[0]);
  assert.equal(event.message, 'Checkout slow for order 42');
  assert.equal(event.level, 'info');
  assert.equal(event.platform, 'javascript');
  for (const key of ['exception', 'stacktrace', 'threads', 'logentry']) assert.equal(key in event, false, key);
});

test('captureMessage takes each level, as a string or in a context object', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const C = window.Monitorio;
    for (const level of ['fatal', 'error', 'warning', 'info', 'debug']) C.captureMessage(`as string ${level}`, level);
    C.captureMessage('alias warn', 'warn');
    C.captureMessage('unknown level', 'loud');
    C.captureMessage('as context', {
      level: 'fatal',
      tags: { area: 'billing' },
      extra: { invoice: 7 },
      user: { id: 'u_9' },
      fingerprint: ['billing-down'],
    });
    C.captureMessage('after context');
  });
  const events = await ctx.settle();

  const levels = Object.fromEntries(events.map((e) => [e.message, e.level]));
  assert.deepEqual(levels, {
    'as string fatal': 'fatal',
    'as string error': 'error',
    'as string warning': 'warning',
    'as string info': 'info',
    'as string debug': 'debug',
    'alias warn': 'warning',
    'unknown level': 'info',
    'as context': 'fatal',
    'after context': 'info',
  });

  const withContext = events.find((e) => e.message === 'as context');
  assert.deepEqual(withContext.tags, { area: 'billing' });
  assert.deepEqual(withContext.extra, { invoice: 7 });
  assert.deepEqual(withContext.user, { id: 'u_9' });
  assert.deepEqual(withContext.fingerprint, ['billing-down']);
  const after = events.find((e) => e.message === 'after context');
  for (const key of ['tags', 'extra', 'user', 'fingerprint']) assert.equal(key in after, false, key);
});

test('captureMessage cuts a long message to 4000 characters and ignores null', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const ids = await ctx.page.evaluate(() => [
    window.Monitorio.captureMessage('x'.repeat(10_000)),
    window.Monitorio.captureMessage(null),
    window.Monitorio.captureMessage(undefined),
  ]);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  assert.equal(events[0].message, 'x'.repeat(4000));
  assert.match(ids[0], /^[0-9a-f]{32}$/);
  assert.deepEqual(ids.slice(1), [null, null]);
});

test('an exception type and value are cut to 128 and 4000 characters', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const error = new Error('m'.repeat(10_000));
    error.name = 'N'.repeat(500);
    window.Monitorio.captureException(error);
  });
  const [event] = await ctx.settle();

  assert.equal(primaryException(event).type, 'N'.repeat(128));
  assert.equal(primaryException(event).value, 'm'.repeat(4000));
});

test('a stack deeper than 50 frames keeps the 25 oldest and the 25 newest', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    Error.stackTraceLimit = 300; // V8 records 10 frames by default
    function recurse(depth) {
      if (depth === 0) return window.app.makeError('deep');
      return recurse(depth - 1);
    }
    window.Monitorio.captureException(recurse(200));
  });
  const [event] = await ctx.settle();

  const frames = primaryException(event).stacktrace.frames;
  assert.equal(frames.length, 50);
  assert.match(frames.at(-1).function, /makeError$/);
  assert.match(frames.at(-2).function, /recurse$/);
  assert.doesNotMatch(frames[0].function, /recurse$/, 'the entry point of the call is kept');
});

test('every event gets its own id', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    for (let i = 0; i < 20; i++) window.Monitorio.captureMessage(`message ${i}`);
  });
  const events = await ctx.settle();

  assert.equal(events.length, 20);
  assert.equal(new Set(events.map((e) => e.event_id)).size, 20);
  for (const event of events) assert.match(event.event_id, /^[0-9a-f]{32}$/);
});
