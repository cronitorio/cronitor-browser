// Options that a caller builds from optional values, and the fields that depend on them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { useBrowser } from './harness.mjs';
import { CLIENT_KEY, openRum } from './rum-harness.mjs';

const suite = useBrowser();
const SDK_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

test('an option that is undefined keeps its default', async (t) => {
  const ctx = await openRum(suite, t);
  const requests = [];
  await ctx.context.route('https://rum.cronitor.io/**', (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  // As with `useMonitorio(key, { ingestionHost: process.env.NEXT_PUBLIC_RUM_HOST })` and no variable.
  await ctx.page.evaluate((clientKey) => {
    window.requested = [];
    navigator.sendBeacon = (url) => window.requested.push(url);
    window.MonitorioRum.load(clientKey, {
      ingestionHost: undefined,
      enabled: undefined,
      trackMode: 'pageload',
      autoTrackCoreWebVitals: undefined,
      debug: true,
    });
    window.MonitorioRum.config({ trackMode: undefined, debug: undefined });
    window.MonitorioRum.track('Signup');
  }, CLIENT_KEY);
  assert.deepEqual(await ctx.page.evaluate(() => window.requested), [
    'https://rum.cronitor.io/api/rum/events?sdk=monitorio-browser/' + SDK_VERSION,
    'https://rum.cronitor.io/api/rum/events?sdk=monitorio-browser/' + SDK_VERSION,
  ]);
  assert.deepEqual(requests, [], 'the test sent nothing to the real host');
});

test('load() with trackMode undefined sends no Pageview, as with no trackMode', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.page.evaluate(
    ([clientKey, ingestionHost]) => {
      window.MonitorioRum.load(clientKey, { ingestionHost, debug: true, trackMode: undefined, autoTrackCoreWebVitals: false });
    },
    [CLIENT_KEY, ctx.rum.url],
  );
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);
});

test('a trailing slash on ingestionHost does not double the slash of the path', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.page.evaluate(
    ([clientKey, ingestionHost]) => {
      window.MonitorioRum.load(clientKey, { ingestionHost: `${ingestionHost}//`, debug: true, trackMode: 'pageload' });
    },
    [CLIENT_KEY, ctx.rum.url],
  );
  await ctx.rum.waitForEvents(1);
  assert.equal(ctx.rum.requests[0].path, '/api/rum/events');
});

test('connection_type is the effective connection type of the browser', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ trackMode: 'pageload' });
  const [event] = await ctx.rum.waitForEvents(1);
  const expected = await ctx.page.evaluate(() => navigator.connection.effectiveType);
  assert.match(expected, /^(?:slow-2g|2g|3g|4g)$/);
  assert.equal(event.connection_type, expected);
});

test('a browser without navigator.connection sends no connection_type', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.page.evaluate(() => {
    Object.defineProperty(Navigator.prototype, 'connection', { get: () => undefined, configurable: true });
  });
  await ctx.load({ trackMode: 'pageload' });
  const [event] = await ctx.rum.waitForEvents(1);
  assert.equal('connection_type' in event, false);
});
