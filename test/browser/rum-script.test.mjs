// The script-tag install: `<script async src="https://rum.cronitor.io/script.js">` plus the
// `window.cronitor(...)` queue. Customer sites have this snippet; it must work without a change.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { DIST, SDK_VERSION, useBrowser } from './harness.mjs';
import { CLIENT_KEY, openRum } from './rum-harness.mjs';

const suite = useBrowser();
const scriptReady = () => typeof window.cronitor === 'function' && !window.cronitor.q;
const names = (events) => events.map((e) => e.event_name).sort();

for (const order of ['snippet-first', 'script-first']) {
  const open = (t) =>
    openRum(suite, t, {
      path: (rum) => `/rum-script-${order}.html?tab=usage&token=secret&sink=${encodeURIComponent(rum.url)}`,
      ready: scriptReady,
    });

  test(`${order}: the snippet sends the Pageview and the queued event`, async (t) => {
    const ctx = await open(t);
    const events = await ctx.rum.waitForEvents(2);
    assert.deepEqual(names(events), ['Pageview', 'QueuedBeforeLoad']);
    const pageview = events.find((e) => e.event_name === 'Pageview');
    assert.equal(pageview.client_key, CLIENT_KEY);
    assert.equal(pageview.url, `http://127.0.0.1/rum-script-${order}.html?tab=usage`);
    assert.equal(typeof pageview.page_load_total, 'number');
    assert.deepEqual(ctx.pageErrors, []);
  });

  test(`${order}: the default track mode follows the History API, and cronitor('track') works after load`, async (t) => {
    const ctx = await open(t);
    await ctx.rum.waitForEvents(2);
    await ctx.page.evaluate(() => {
      history.pushState({}, '', '/settings');
      window.cronitor('track', 'Signup', { event_group: 'funnel' });
    });
    const events = await ctx.rum.waitForEvents(4);
    assert.deepEqual(names(events), ['Pageview', 'Pageview', 'QueuedBeforeLoad', 'Signup']);
    assert.ok(events.some((e) => e.event_name === 'Pageview' && e.url === 'http://127.0.0.1/settings'));
    assert.equal(events.find((e) => e.event_name === 'Signup').event_group, 'funnel');
  });

  test(`${order}: captureError, an unknown command and an uncaught error send nothing and do not throw`, async (t) => {
    const ctx = await open(t);
    await ctx.rum.waitForEvents(2);
    await ctx.page.evaluate(() => {
      window.cronitor('captureError', new ErrorEvent('error', { message: 'manual' }));
      window.cronitor('nonsense', 1);
      window.cronitor();
      window.cronitor('config');
      setTimeout(() => {
        throw new Error('uncaught in the page');
      }, 0);
    });
    await ctx.waitForPageErrors(1);
    assert.equal((await ctx.rum.settle(ctx.page, 1500)).length, 2);
    assert.equal(ctx.pageErrors.length, 1, 'only the error of the page itself');
  });
}

test('a second script tag for script.js changes nothing', async (t) => {
  // A tag manager and a template can both add the tag.
  const ctx = await openRum(suite, t, {
    path: (rum) => `/rum-script-snippet-first.html?sink=${encodeURIComponent(rum.url)}`,
    ready: scriptReady,
  });
  await ctx.rum.waitForEvents(2);
  await ctx.page.addScriptTag({ url: '/dist/script.js' });
  await ctx.page.evaluate(() => {
    window.cronitor('track', 'AfterSecondTag');
    history.pushState({}, '', '/settings');
  });
  await ctx.rum.waitForEvents(4);
  const events = await ctx.rum.settle(ctx.page);
  assert.deepEqual(names(events), ['AfterSecondTag', 'Pageview', 'Pageview', 'QueuedBeforeLoad']);
  assert.deepEqual(ctx.consoleMessages.filter((m) => m.text.includes('missing clientKey')), []);
});

test('window.monitorio.version and window.cronitor.version say which script a page got', async (t) => {
  // The CDN keeps script.js for a day, so two versions are live during a rollout.
  const ctx = await openRum(suite, t, {
    path: (rum) => `/rum-script-snippet-first.html?sink=${encodeURIComponent(rum.url)}`,
    ready: scriptReady,
  });
  assert.equal(await ctx.page.evaluate(() => window.monitorio.version), SDK_VERSION);
  assert.equal(await ctx.page.evaluate(() => window.cronitor.version), SDK_VERSION);
  assert.equal(await ctx.page.evaluate(() => window.monitorio === window.cronitor), true);
});

test('dist/script.js is one minified classic script within the size budget, with no error SDK code', () => {
  const source = fs.readFileSync(path.join(DIST, 'script.js'), 'utf8');
  assert.doesNotMatch(source, /^\s*(?:import|export)\s/m);
  for (const marker of ['captureException', 'ingestKey', 'breadcrumb']) assert.equal(source.includes(marker), false, marker);
  const bytes = zlib.gzipSync(source, { level: 9 }).length;
  // The script that rum.cronitor.io serves today is 4,585 bytes gzipped.
  assert.ok(bytes <= 4585, `${bytes} bytes gzip`);
});
