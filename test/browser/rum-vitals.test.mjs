// Core Web Vitals: LCP when the visitor first interacts or leaves, CLS when the page is hidden.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from './harness.mjs';
import { CLIENT_KEY, openRum } from './rum-harness.mjs';

const suite = useBrowser();

/** What a tab switch does: the document becomes hidden. */
function hide(page) {
  return page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

const vitals = (events) => events.filter((e) => e.event_name === 'WebVital');

test('LCP is sent once, at the first interaction', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load();
  await ctx.page.click('#main');

  const [event] = vitals(await ctx.rum.waitForEvents(1));
  assert.equal(event.client_key, CLIENT_KEY);
  assert.equal(event.url, 'http://127.0.0.1/rum.html');
  assert.equal(typeof event.web_vital_lcp, 'number');
  assert.ok(event.web_vital_lcp > 0 && event.web_vital_lcp < 60_000, `${event.web_vital_lcp} ms`);
  assert.equal(Number.isInteger(event.web_vital_lcp), true, 'the ingest schema reads LCP as an integer');
  assert.equal('web_vital_cls' in event, false, 'one metric for each event');

  await ctx.page.click('#main');
  await hide(ctx.page);
  await ctx.rum.waitForEvents(2);
  const all = vitals(await ctx.rum.settle(ctx.page));
  assert.equal(all.filter((e) => 'web_vital_lcp' in e).length, 1);
});

test('CLS is the sum of the layout shifts, sent when the page is hidden', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load();

  // Content that arrives late and moves the page down, with no user input before it.
  await ctx.page.waitForTimeout(600);
  await ctx.page.evaluate(
    () =>
      new Promise((resolve) => {
        const banner = document.createElement('div');
        banner.style.height = '300px';
        document.body.insertBefore(banner, document.body.firstChild);
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }),
  );
  await ctx.page.waitForTimeout(200);
  await hide(ctx.page);

  await ctx.rum.waitForEvents(2);
  const cls = vitals(await ctx.rum.settle(ctx.page)).filter((e) => 'web_vital_cls' in e);
  assert.equal(cls.length, 1);
  assert.ok(cls[0].web_vital_cls > 0 && cls[0].web_vital_cls < 5, `CLS ${cls[0].web_vital_cls}`);
});

test('a page without layout shifts reports CLS 0', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load();
  // The browser gives the buffered entries to an observer in a later task.
  await ctx.page.waitForTimeout(200);
  await hide(ctx.page);
  await ctx.rum.waitForEvents(2);
  const cls = vitals(await ctx.rum.settle(ctx.page)).filter((e) => 'web_vital_cls' in e);
  assert.deepEqual(cls.map((e) => e.web_vital_cls), [0]);
});

test('autoTrackCoreWebVitals: false sends no WebVital', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ autoTrackCoreWebVitals: false });
  await ctx.page.click('#main');
  await hide(ctx.page);
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);
});
