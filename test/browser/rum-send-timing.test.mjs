// When an event leaves. A page that is going away runs no timer, and a single-page app
// changes the URL during a click, so an event is sent in the same task that reports it.
// Only a Pageview before `load` waits, for the navigation timings.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from './harness.mjs';
import { openRum } from './rum-harness.mjs';

const suite = useBrowser({
  routes: {
    '/slow.png': (req, res) => {
      req.resume();
      setTimeout(() => res.writeHead(404, { 'Content-Type': 'text/plain' }).end('no image'), 400);
    },
  },
});

/** Counts the beacons of the page, so a test can see that one left in the same task. */
function spyOnBeacons(page) {
  return page.evaluate(() => {
    window.beacons = [];
    const original = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (url, body) => {
      window.beacons.push(JSON.parse(body));
      return original(url, body);
    };
  });
}

test('track() sends in the same task once the document has loaded', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ autoTrackCoreWebVitals: false });
  await spyOnBeacons(ctx.page);
  const sent = await ctx.page.evaluate(() => {
    window.MonitorioRum.track('Signup');
    return window.beacons.map((e) => e.event_name);
  });
  assert.deepEqual(sent, ['Signup']);
});

test('LCP and CLS are sent in the task that hides the page', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load();
  await ctx.page.waitForTimeout(200);
  await spyOnBeacons(ctx.page);
  const sent = await ctx.page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    return window.beacons.map((e) => Object.keys(e).find((key) => key.startsWith('web_vital_')));
  });
  assert.deepEqual(sent.sort(), ['web_vital_cls', 'web_vital_lcp']);
});

test('the LCP of a page keeps the URL of that page when the click navigates', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ trackMode: 'history' });
  await ctx.rum.waitForEvents(1);
  await ctx.page.evaluate(() => {
    document.getElementById('main').addEventListener('click', () => history.pushState({}, '', '/next-page'));
  });
  await ctx.page.click('#main');

  const events = await ctx.rum.waitForEvents(3);
  const lcp = events.find((e) => 'web_vital_lcp' in e);
  assert.equal(lcp.url, 'http://127.0.0.1/rum.html');
  assert.deepEqual(
    events.filter((e) => e.event_name === 'Pageview').map((e) => e.url),
    ['http://127.0.0.1/rum.html', 'http://127.0.0.1/next-page'],
  );
});

test('before load, a custom event leaves at once and the Pageview waits for the navigation timings', async (t) => {
  const ctx = await openRum(suite, t, {
    path: (rum) => `/rum-slow.html?sink=${encodeURIComponent(rum.url)}`,
    ready: () => Boolean(window.sentBeforeLoad),
  });
  assert.deepEqual(await ctx.page.evaluate(() => window.sentBeforeLoad), ['Early']);
  const events = await ctx.rum.waitForEvents(2);
  const pageview = events.find((e) => e.event_name === 'Pageview');
  assert.equal(typeof pageview.page_load_total, 'number');
  assert.ok(pageview.page_load_total >= 300, `${pageview.page_load_total} ms includes the slow image`);
});

test('a visitor who leaves before load still leaves one Pageview', async (t) => {
  const ctx = await openRum(suite, t, {
    path: (rum) => `/rum-slow.html?leave&sink=${encodeURIComponent(rum.url)}`,
    ready: () => Boolean(window.sentBeforeLoad),
  });
  assert.deepEqual(await ctx.page.evaluate(() => window.sentBeforeLoad), ['Early', 'Pageview']);
  // The load event comes later and must not send it again.
  const events = await ctx.rum.settle(ctx.page, 800);
  assert.deepEqual(events.map((e) => e.event_name), ['Early', 'Pageview']);
});
