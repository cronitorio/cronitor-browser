// When RUM sends nothing: the site turned it off, the visitor turned it off on this device,
// or a collection rule applies.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from './harness.mjs';
import { openRum } from './rum-harness.mjs';

const suite = useBrowser();
const VISITOR = { trackMode: 'pageload', debug: false };

test('a visitor browser sends the Pageview with debug off', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.asVisitor();
  await ctx.load(VISITOR);
  assert.equal((await ctx.rum.waitForEvents(1)).length, 1);
});

test('enabled: false sends nothing', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.load({ trackMode: 'pageload', enabled: false });
  await ctx.page.evaluate(() => window.MonitorioRum.track('Signup'));
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);
});

test('?monitorio_rum_disable turns RUM off on the device until ?monitorio_rum_enable', async (t) => {
  const ctx = await openRum(suite, t, { path: '/rum.html?monitorio_rum_disable' });
  await ctx.load({ trackMode: 'pageload' });
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);
  assert.equal(await ctx.page.evaluate(() => localStorage.getItem('monitorio_rum_disable')), 'true');

  // The flag stays for the next page of the same origin.
  await ctx.page.goto(ctx.site.url + '/rum.html');
  await ctx.page.waitForFunction(() => Boolean(window.MonitorioRum));
  await ctx.load({ trackMode: 'pageload' });
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);

  await ctx.page.goto(ctx.site.url + '/rum.html?monitorio_rum_enable');
  await ctx.page.waitForFunction(() => Boolean(window.MonitorioRum));
  await ctx.load({ trackMode: 'pageload' });
  assert.equal((await ctx.rum.waitForEvents(1)).length, 1);
  assert.equal(await ctx.page.evaluate(() => localStorage.getItem('monitorio_rum_disable')), null);
});

test('legacy ?cronitor_rum_disable and ?cronitor_rum_enable still work', async (t) => {
  const ctx = await openRum(suite, t, { path: '/rum.html?cronitor_rum_disable' });
  await ctx.load({ trackMode: 'pageload' });
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);

  await ctx.page.goto(ctx.site.url + '/rum.html?cronitor_rum_enable');
  await ctx.page.waitForFunction(() => Boolean(window.MonitorioRum));
  await ctx.load({ trackMode: 'pageload' });
  assert.equal((await ctx.rum.waitForEvents(1)).length, 1);
});

test('honorDNT: true sends nothing when the browser says Do Not Track', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.asVisitor();
  await ctx.page.evaluate(() => {
    Object.defineProperty(Navigator.prototype, 'doNotTrack', { get: () => '1', configurable: true });
  });
  await ctx.load({ ...VISITOR, honorDNT: true });
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);
});

test('Do Not Track is not honored by default', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.asVisitor();
  await ctx.page.evaluate(() => {
    Object.defineProperty(Navigator.prototype, 'doNotTrack', { get: () => '1', configurable: true });
  });
  await ctx.load(VISITOR);
  assert.equal((await ctx.rum.waitForEvents(1)).length, 1);
});

test('filterLocalhost: true sends nothing from 127.0.0.1', async (t) => {
  const ctx = await openRum(suite, t);
  await ctx.asVisitor();
  await ctx.load({ ...VISITOR, filterLocalhost: true });
  assert.deepEqual(await ctx.rum.settle(ctx.page), []);
});

test('a storage that throws does not stop collection or break the page', async (t) => {
  const ctx = await openRum(suite, t, { path: '/rum.html?monitorio_rum_disable' });
  await ctx.page.evaluate(() => {
    const deny = () => {
      throw new DOMException('denied', 'SecurityError');
    };
    Storage.prototype.getItem = deny;
    Storage.prototype.setItem = deny;
    Storage.prototype.removeItem = deny;
  });
  await ctx.load({ trackMode: 'pageload' });
  assert.equal((await ctx.rum.waitForEvents(1)).length, 1);
  assert.deepEqual(ctx.pageErrors, []);
});
