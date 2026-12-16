// RUM pageviews: the first page load, and what the event says about the page.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from './harness.mjs';
import { CLIENT_KEY, openRum } from './rum-harness.mjs';

const suite = useBrowser();

test('load() with trackMode "pageload" sends one Pageview to /api/rum/events', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ trackMode: 'pageload', environment: 'staging' });

  const [event] = await ctx.rum.waitForEvents(1);
  assert.equal(ctx.rum.requests[0].method, 'POST');
  assert.equal(ctx.rum.requests[0].path, '/api/rum/events');
  assert.match(ctx.rum.requests[0].search, /^\?sdk=monitorio-browser\/\d+\.\d+\.\d+$/);
  assert.equal(event.client_key, CLIENT_KEY);
  assert.equal(event.event_name, 'Pageview');
  assert.equal(event.environment, 'staging');
  assert.equal(event.url, `http://127.0.0.1/rum.html`);
  assert.equal(event.user_agent, await ctx.page.evaluate(() => navigator.userAgent));
  assert.equal(event.language, await ctx.page.evaluate(() => navigator.language));
  assert.equal(event.screen_width, await ctx.page.evaluate(() => window.innerWidth));
  assert.equal(event.timezone, await ctx.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone));
  assert.equal(typeof event.page_load_total, 'number');

  assert.equal((await ctx.rum.settle(ctx.page)).length, 1);
  assert.deepEqual(ctx.sink.requests, [], 'no error envelope is sent');
});

test('load() does not send a Pageview by default (trackMode "off")', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load();
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);
});

test('an automated browser sends nothing unless debug is on', async (t) => {
  const ctx = await openRum(suite, t);
  assert.equal(await ctx.page.evaluate(() => navigator.webdriver), true);
  await ctx.load({ trackMode: 'pageload', debug: false });
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);
});

test('trackMode "history" sends a Pageview for pushState and for back, and calls the original pushState', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ trackMode: 'history' });
  await ctx.rum.waitForEvents(1);

  await ctx.page.evaluate(() => history.pushState({ step: 1 }, '', '/checkout'));
  await ctx.rum.waitForEvents(2);
  assert.equal(await ctx.page.evaluate(() => location.pathname), '/checkout');
  assert.deepEqual(await ctx.page.evaluate(() => history.state), { step: 1 });

  await ctx.page.evaluate(() => history.back());
  const events = await ctx.rum.waitForEvents(3);

  assert.deepEqual(
    events.map((e) => [e.event_name, e.url]),
    [
      ['Pageview', 'http://127.0.0.1/rum.html'],
      ['Pageview', 'http://127.0.0.1/checkout'],
      ['Pageview', 'http://127.0.0.1/rum.html'],
    ],
  );
  assert.equal(typeof events[0].page_load_total, 'number');
  assert.equal('page_load_total' in events[1], false, 'only the page load has navigation timings');
});

test('trackMode "pageload" does not follow the History API', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ trackMode: 'pageload' });
  await ctx.rum.waitForEvents(1);
  await ctx.page.evaluate(() => history.pushState({}, '', '/checkout'));
  assert.equal((await ctx.rum.settle(ctx.page)).length, 1);
});

test('two Pageviews in a row for the same URL are sent once', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ trackMode: 'history' });
  await ctx.rum.waitForEvents(1);

  await ctx.page.evaluate(() => {
    window.MonitorioRum.track('Pageview');
    history.pushState({}, '', '/rum.html?tab=2');
    history.pushState({}, '', '/cart');
    window.MonitorioRum.track('Pageview');
  });
  await ctx.rum.waitForEvents(2);
  const events = await ctx.rum.settle(ctx.page);
  assert.deepEqual(events.map((e) => e.url), ['http://127.0.0.1/rum.html', 'http://127.0.0.1/cart']);
});

test('calling load() twice patches the History API once', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ trackMode: 'history' });
  await ctx.load({ trackMode: 'history' });
  await ctx.rum.waitForEvents(1);
  await ctx.page.evaluate(() => history.pushState({}, '', '/a'));
  await ctx.rum.waitForEvents(2);
  await ctx.page.evaluate(() => history.pushState({}, '', '/b'));
  await ctx.rum.waitForEvents(3);
  assert.equal((await ctx.rum.settle(ctx.page)).length, 3);
});
