// Custom events and the beforeSend hook.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from './harness.mjs';
import { CLIENT_KEY, openRum } from './rum-harness.mjs';

const suite = useBrowser();

test('track() sends a custom event with the page fields and the given dimensions', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load();
  await ctx.page.evaluate(() => window.MonitorioRum.track('Signup.Clicked', { event_group: 'funnel', value: 3 }));

  const [event] = await ctx.rum.waitForEvents(1);
  assert.equal(event.event_name, 'Signup.Clicked');
  assert.equal(event.event_group, 'funnel');
  assert.equal(event.value, 3);
  assert.equal(event.client_key, CLIENT_KEY);
  assert.equal(event.url, 'http://127.0.0.1/rum.html');
  assert.equal('page_load_total' in event, false, 'navigation timings belong to the Pageview');
});

test('an invalid event name is not sent', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load();
  await ctx.page.evaluate(() => {
    for (const name of ['', '1st', 'has space', 'x'.repeat(65), undefined, null, 42]) window.MonitorioRum.track(name);
    window.MonitorioRum.track('Valid-name_1.2');
  });
  await ctx.rum.waitForEvents(1);
  assert.deepEqual((await ctx.rum.settle(ctx.page)).map((e) => e.event_name), ['Valid-name_1.2']);
});

test('track() before load() sends nothing', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.page.evaluate(() => window.MonitorioRum.track('Early'));
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);
});

test('beforeSend can change the known fields of an event, but not the client key', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.page.evaluate(
    ([clientKey, ingestionHost]) => {
      window.MonitorioRum.load(clientKey, {
        ingestionHost,
        debug: true,
        beforeSend(event) {
          return { ...event, url: event.url.replace(/\/\d+$/, '/:id'), client_key: 'other', invented: 'x' };
        },
      });
      history.replaceState({}, '', '/orders/1234');
      window.MonitorioRum.track('Pageview');
    },
    [CLIENT_KEY, ctx.rum.url],
  );
  const [event] = await ctx.rum.waitForEvents(1);
  assert.equal(event.url, 'http://127.0.0.1/orders/:id');
  assert.equal(event.client_key, CLIENT_KEY);
  assert.equal('invented' in event, false);
});

test('beforeSend drops an event when it returns nothing or throws; the page is not affected', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.page.evaluate(
    ([clientKey, ingestionHost]) => {
      window.MonitorioRum.load(clientKey, {
        ingestionHost,
        debug: true,
        beforeSend(event) {
          if (event.event_name === 'Dropped') return undefined;
          if (event.event_name === 'Throws') throw new Error('hook failed');
          return event;
        },
      });
      window.MonitorioRum.track('Dropped');
      window.MonitorioRum.track('Throws');
      window.MonitorioRum.track('Kept');
    },
    [CLIENT_KEY, ctx.rum.url],
  );
  await ctx.rum.waitForEvents(1);
  assert.deepEqual((await ctx.rum.settle(ctx.page)).map((e) => e.event_name), ['Kept']);
  assert.deepEqual(ctx.pageErrors, []);
});
