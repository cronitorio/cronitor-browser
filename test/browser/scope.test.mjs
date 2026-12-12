// Scope data on events: user, tags, contexts, extra, and withScope isolation.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byText, useBrowser } from './harness.mjs';

const suite = useBrowser();

test('user, tags, contexts and extra set on the scope go on every later event', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const C = window.Monitorio;
    C.setUser({ id: 'u_123', email: 'ana@example.com', username: 'ana', ip_address: '203.0.113.9', plan: 'pro' });
    C.setTag('plan', 'business');
    C.setTags({ region: 'eu', build: 77 });
    C.setContext('order', { id: 42, total: 9.99 });
    C.setExtra('cart_size', 3);
    C.setExtras({ coupon: 'SPRING', flags: ['a', 'b'] });
    C.captureMessage('first');
    C.captureException(new Error('second'));
  });
  const events = await ctx.settle();

  assert.equal(events.length, 2);
  for (const event of events) {
    // The user is sent exactly as the application set it: nothing added, nothing dropped.
    assert.deepEqual(event.user, {
      id: 'u_123',
      email: 'ana@example.com',
      username: 'ana',
      ip_address: '203.0.113.9',
      plan: 'pro',
    });
    assert.deepEqual(event.tags, { plan: 'business', region: 'eu', build: '77' });
    assert.deepEqual(event.contexts.order, { id: 42, total: 9.99 });
    assert.deepEqual(event.extra, { cart_size: 3, coupon: 'SPRING', flags: ['a', 'b'] });
    assert.equal(typeof event.contexts.browser.name, 'string', 'automatic contexts are kept');
  }
});

test('setUser(null) and setContext(name, null) remove what was set', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const C = window.Monitorio;
    C.setUser({ id: 'u_1' });
    C.setContext('order', { id: 1 });
    C.captureMessage('with');
    C.setUser(null);
    C.setContext('order', null);
    C.captureMessage('without');
  });
  const { with: withData, without } = byText(await ctx.settle());

  assert.deepEqual(withData.user, { id: 'u_1' });
  assert.deepEqual(withData.contexts.order, { id: 1 });
  assert.equal('user' in without, false);
  assert.equal(without.contexts.order, undefined);
});

test('a context set by the application is merged over the automatic one of the same name', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    window.Monitorio.setContext('browser', { viewport: '800x600' });
    window.Monitorio.captureMessage('merged');
  });
  const [event] = await ctx.settle();

  assert.equal(event.contexts.browser.viewport, '800x600');
  assert.equal(typeof event.contexts.browser.name, 'string');
});

test('withScope changes apply inside the callback only', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const returned = await ctx.page.evaluate(() => {
    const C = window.Monitorio;
    C.setTag('app', 'shop');
    C.setUser({ id: 'outer' });
    C.captureMessage('before');
    const value = C.withScope((scope) => {
      scope.setTag('step', 'payment');
      scope.setUser({ id: 'inner' });
      scope.setContext('payment', { provider: 'acme' });
      scope.setExtra('amount', 12);
      scope.setFingerprint(['payment-failed']);
      scope.setTransaction('/checkout/pay');
      scope.addBreadcrumb({ message: 'inside crumb' }, 100);
      C.captureMessage('inside');
      return 'callback result';
    });
    C.captureMessage('after');
    return value;
  });
  const { before, inside, after } = byText(await ctx.settle());

  assert.equal(returned, 'callback result');
  assert.deepEqual(inside.tags, { app: 'shop', step: 'payment' });
  assert.deepEqual(inside.user, { id: 'inner' });
  assert.deepEqual(inside.contexts.payment, { provider: 'acme' });
  assert.deepEqual(inside.extra, { amount: 12 });
  assert.deepEqual(inside.fingerprint, ['payment-failed']);
  assert.equal(inside.transaction, '/checkout/pay');
  assert.deepEqual(inside.breadcrumbs.map((b) => b.message), ['inside crumb']);

  for (const event of [before, after]) {
    assert.deepEqual(event.tags, { app: 'shop' });
    assert.deepEqual(event.user, { id: 'outer' });
    assert.equal(event.contexts.payment, undefined);
    for (const key of ['extra', 'fingerprint', 'transaction', 'breadcrumbs']) assert.equal(key in event, false, key);
  }
});

test('withScope nests, and restores the scope when the callback throws', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const thrown = await ctx.page.evaluate(() => {
    const C = window.Monitorio;
    C.withScope((outer) => {
      outer.setTag('level', 'outer');
      C.withScope((inner) => {
        inner.setTag('level', 'inner');
        inner.setTag('only_inner', '1');
        C.captureMessage('in inner');
      });
      C.captureMessage('in outer');
    });
    let message = null;
    try {
      C.withScope((scope) => {
        scope.setTag('leaked', 'yes');
        throw new Error('callback failed');
      });
    } catch (error) {
      message = error.message;
    }
    C.captureMessage('after throw');
    return message;
  });
  const events = byText(await ctx.settle());
  const [inner, outer, afterThrow] = [events['in inner'], events['in outer'], events['after throw']];

  assert.equal(thrown, 'callback failed', 'the error reaches the caller');
  assert.deepEqual(inner.tags, { level: 'inner', only_inner: '1' });
  assert.deepEqual(outer.tags, { level: 'outer' });
  assert.equal('tags' in afterThrow, false);
});

test('the top-level setters act on the scope of withScope while its callback runs', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const C = window.Monitorio;
    C.setTag('app', 'shop');
    C.withScope(() => {
      C.setTag('step', 'payment');
      C.setTags({ plan: 'pro' });
      C.setUser({ id: 'inner' });
      C.setContext('payment', { provider: 'acme' });
      C.setExtra('amount', 12);
      C.setExtras({ currency: 'EUR' });
      C.withScope(() => {
        C.setTag('step', 'confirm');
        C.captureMessage('nested');
      });
      C.captureMessage('inside');
    });
    C.captureMessage('after');
    C.setTag('later', 'yes');
    C.captureMessage('later');
  });
  const { nested, inside, after, later } = byText(await ctx.settle());

  assert.deepEqual(inside.tags, { app: 'shop', step: 'payment', plan: 'pro' });
  assert.deepEqual(inside.user, { id: 'inner' });
  assert.deepEqual(inside.contexts.payment, { provider: 'acme' });
  assert.deepEqual(inside.extra, { amount: 12, currency: 'EUR' });
  assert.deepEqual(nested.tags, { app: 'shop', step: 'confirm', plan: 'pro' });

  assert.deepEqual(after.tags, { app: 'shop' });
  for (const key of ['user', 'extra']) assert.equal(key in after, false, key);
  assert.equal(after.contexts.payment, undefined);
  assert.deepEqual(later.tags, { app: 'shop', later: 'yes' });
});

test('a breadcrumb recorded while a withScope callback runs is kept for later events', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const C = window.Monitorio;
    C.addBreadcrumb({ message: 'before' });
    C.withScope((scope) => {
      console.log('logged in the callback');
      C.withScope(() => {
        C.addBreadcrumb({ message: 'added in a nested callback' });
        C.captureMessage('nested');
      });
      // A breadcrumb put on the scope object itself belongs to that scope only.
      scope.addBreadcrumb({ message: 'on the scope object' }, 100);
      C.captureMessage('inside');
    });
    C.captureMessage('after');
  });
  const { nested, inside, after } = byText(await ctx.settle());

  const trail = ['before', 'logged in the callback', 'added in a nested callback'];
  assert.deepEqual(nested.breadcrumbs.map((b) => b.message), trail);
  assert.deepEqual(inside.breadcrumbs.map((b) => b.message), [...trail, 'on the scope object']);
  assert.deepEqual(after.breadcrumbs.map((b) => b.message), trail);
});

test('extra values that JSON cannot express are made safe', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const circular = { name: 'loop' };
    circular.self = circular;
    window.Monitorio.setExtras({
      circular,
      when: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)),
      big: 10n ** 20n,
      notANumber: NaN,
      pattern: /ab+c/gi,
      element: document.getElementById('save'),
      fn: function namedFn() {},
      nested: { fn() {}, undef: undefined, keep: 1 },
      error: new RangeError('inner problem'),
      long: 'x'.repeat(5000),
    });
    window.Monitorio.captureMessage('odd extras');
  });
  const [event] = await ctx.settle();

  assert.deepEqual(event.extra.circular, { name: 'loop', self: '[Circular]' });
  assert.equal(event.extra.when, '2026-01-02T03:04:05.000Z');
  assert.equal(event.extra.big, '100000000000000000000');
  assert.equal(event.extra.notANumber, 'NaN');
  assert.equal(event.extra.pattern, '/ab+c/gi');
  assert.equal(event.extra.element, '[button#save]');
  assert.equal('fn' in event.extra, false, 'function values are left out');
  assert.deepEqual(event.extra.nested, { keep: 1 });
  assert.equal(event.extra.error.name, 'RangeError');
  assert.equal(event.extra.error.message, 'inner problem');
  assert.equal(event.extra.long.length, 4096);
});
