// RUM does not report errors. That is the task of the error SDK (`@monitorio/browser`), so one
// error is never reported twice. The old names stay, so that a migration is an import change.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from './harness.mjs';
import { openRum } from './rum-harness.mjs';

const suite = useBrowser();

test('an uncaught error and captureError() send no RUM event', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ trackMode: 'pageload', autoTrackErrors: true, autoTrackCoreWebVitals: false });
  await ctx.rum.waitForEvents(1);

  await ctx.page.evaluate(() => {
    setTimeout(() => {
      throw new Error('uncaught in the page');
    }, 0);
    window.MonitorioRum.captureError(new ErrorEvent('error', { error: new Error('manual'), message: 'manual' }));
  });
  await ctx.waitForPageErrors(1);

  // The old SDK sent its Error event one second after the error.
  const events = await ctx.rum.settle(ctx.page, 1500);
  assert.deepEqual(events.map((e) => e.event_name), ['Pageview']);
});

test('track("Error") is not sent: the name belongs to the retired error beacon', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ autoTrackCoreWebVitals: false });
  await ctx.page.evaluate(() => {
    window.MonitorioRum.track('Error', { message: 'manual' });
    window.MonitorioRum.track('Marker');
  });
  await ctx.rum.waitForEvents(1);
  assert.deepEqual((await ctx.rum.settle(ctx.page)).map((e) => e.event_name), ['Marker']);
});
