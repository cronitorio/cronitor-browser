// Pages that are not shown yet (prerender, background tab), and configuration changes after
// the start.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from './harness.mjs';
import { openRum } from './rum-harness.mjs';

const suite = useBrowser();

test('a prerendered page (Speculation Rules) sends its Pageview when the visitor opens it', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.page.evaluate(() => {
    Object.defineProperty(document, 'prerendering', { get: () => true, configurable: true });
  });
  await ctx.load({ trackMode: 'pageload', autoTrackCoreWebVitals: false });
  await ctx.page.evaluate(() => window.MonitorioRum.track('Signup'));
  assert.deepEqual(await ctx.rum.settle(ctx.page), [], 'a speculative load is not a visit');

  await ctx.page.evaluate(() => {
    Object.defineProperty(document, 'prerendering', { get: () => false, configurable: true });
    document.dispatchEvent(new Event('prerenderingchange'));
  });
  await ctx.rum.waitForEvents(2);
  const events = await ctx.rum.settle(ctx.page);
  assert.deepEqual(events.map((e) => e.event_name).sort(), ['Pageview', 'Signup']);
});

test('a tab that was never shown sends no CLS', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
  });
  await ctx.load();
  await ctx.page.waitForTimeout(200);
  await ctx.page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);
});

test('a tab that opens in the background sends CLS after it was shown', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
  });
  await ctx.load();
  await ctx.page.evaluate(() => {
    const set = (state) => {
      Object.defineProperty(document, 'visibilityState', { get: () => state, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    set('visible');
    set('hidden');
  });
  const events = await ctx.rum.waitForEvents(1);
  assert.deepEqual(events.map((e) => Object.keys(e).filter((k) => k.startsWith('web_vital_'))), [['web_vital_cls']]);
});

test('config({ trackMode }) after the start stops and restarts the History API Pageviews', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ trackMode: 'history', autoTrackCoreWebVitals: false });
  await ctx.rum.waitForEvents(1);

  await ctx.page.evaluate(() => {
    window.MonitorioRum.config({ trackMode: 'off' });
    history.pushState({}, '', '/a');
    window.MonitorioRum.config({ trackMode: 'pageload' });
    history.pushState({}, '', '/b');
    window.MonitorioRum.config({ trackMode: 'history' });
    history.pushState({}, '', '/c');
  });
  await ctx.rum.waitForEvents(2);
  const events = await ctx.rum.settle(ctx.page);
  assert.deepEqual(events.map((e) => e.url), ['http://127.0.0.1/rum.html', 'http://127.0.0.1/c']);
});

test('the navigation timings go with the first Pageview that is sent, not the first that is dropped', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ enabled: false, autoTrackCoreWebVitals: false });
  await ctx.page.evaluate(() => {
    window.MonitorioRum.track('Pageview');
    window.MonitorioRum.config({ enabled: true });
    window.MonitorioRum.track('Pageview');
    history.replaceState({}, '', '/second');
    window.MonitorioRum.track('Pageview');
  });
  const events = await ctx.rum.waitForEvents(2);
  assert.equal(typeof events[0].page_load_total, 'number');
  assert.equal('page_load_total' in events[1], false);
});
