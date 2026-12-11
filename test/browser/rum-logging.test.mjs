// What RUM writes to the console of a customer site: nothing, unless debug is on or the
// URL has `?cronitor_rum_debug` (the documented way to see why no event arrives).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from './harness.mjs';
import { openRum } from './rum-harness.mjs';

const suite = useBrowser();
const rumLines = (ctx) => ctx.consoleMessages.filter((m) => m.text.includes('[Cronitor RUM]')).map((m) => m.text);

test('a skipped event writes nothing to the console when debug is off', async (t) => {
  const ctx = await openRum(suite, t);
  // An automated browser: the event is skipped.
  await ctx.load({ trackMode: 'pageload', debug: false });
  await ctx.page.evaluate(() => {
    window.CronitorRum.track('Signup');
    window.CronitorRum.track('Error');
    window.CronitorRum.captureError();
  });
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);
  assert.deepEqual(rumLines(ctx), []);
});

for (const [label, options, setup] of [
  ['Do Not Track', { honorDNT: true }, () => Object.defineProperty(Navigator.prototype, 'doNotTrack', { get: () => '1', configurable: true })],
  ['the localhost filter', { filterLocalhost: true }, () => {}],
  ['enabled: false', { enabled: false }, () => {}],
]) {
  test(`${label} writes nothing to the console of a visitor`, async (t) => {
    const ctx = await openRum(suite, t);
    await ctx.asVisitor();
    await ctx.page.evaluate(setup);
    await ctx.load({ trackMode: 'pageload', debug: false, ...options });
    assert.deepEqual(await ctx.rum.settle(ctx.page), []);
    assert.deepEqual(rumLines(ctx), []);
  });
}

test('?cronitor_rum_debug logs why an event is skipped, with debug off', async (t) => {
  const ctx = await openRum(suite, t, { path: '/rum.html?cronitor_rum_debug' });
  await ctx.load({ trackMode: 'pageload', debug: false });
  assert.deepEqual(await ctx.rum.settle(ctx.page), [], 'the flag logs; it does not change what is collected');
  assert.ok(
    rumLines(ctx).includes('[Cronitor RUM] Skipping event collection, navigation is automated'),
    rumLines(ctx).join('\n') || 'no RUM line in the console',
  );
});

test('a missing client key is always reported: it is a mistake of the developer', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.page.evaluate(() => window.CronitorRum.track('Signup'));
  await ctx.rum.settle(ctx.page);
  assert.deepEqual(rumLines(ctx), ['[Cronitor RUM] Bad configuration: missing clientKey']);
});
