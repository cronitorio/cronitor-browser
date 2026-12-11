// What a RUM event says about the URL and where the visitor came from. The query and the
// fragment can hold personal data, so they are not sent unless the site asks for them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from './harness.mjs';
import { openRum } from './rum-harness.mjs';

const suite = useBrowser();
const PAGE = '/rum.html?token=secret&tab=billing&empty=&utm_source=news&utm_medium=email&utm_campaign=launch&utm_content=hero&utm_term=cron#invoice-7';

test('the query and the fragment are not sent by default; UTM parameters are', async (t) => {
  const ctx = await openRum(suite, t, { path: PAGE });
  await ctx.load({ trackMode: 'pageload' });
  const [event] = await ctx.rum.waitForEvents(1);

  assert.equal(event.url, 'http://127.0.0.1/rum.html');
  assert.equal(event.utm_source, 'news');
  assert.equal(event.utm_medium, 'email');
  assert.equal(event.utm_campaign, 'launch');
  assert.equal(event.utm_content, 'hero');
  assert.equal(event.utm_term, 'cron');
  assert.equal(JSON.stringify(event).includes('secret'), false);
  assert.equal(JSON.stringify(event).includes('invoice-7'), false);
});

test('includeURLQueryParams sends only the named parameters; includeURLFragment sends the fragment', async (t) => {
  const ctx = await openRum(suite, t, { path: PAGE });
  await ctx.load({ trackMode: 'pageload', includeURLQueryParams: ['tab', 'empty', 'missing'], includeURLFragment: true });
  const [event] = await ctx.rum.waitForEvents(1);

  assert.equal(event.url, 'http://127.0.0.1/rum.html?tab=billing&empty#invoice-7');
  assert.equal(JSON.stringify(event).includes('secret'), false);
});

test('ref and source also set utm_source', async (t) => {
  const ctx = await openRum(suite, t, { path: '/rum.html?ref=partner' });
  await ctx.load({ trackMode: 'pageload' });
  const [event] = await ctx.rum.waitForEvents(1);
  assert.equal(event.utm_source, 'partner');
  assert.equal('utm_medium' in event, false);
});

test('the referrer of another site is sent without its query', async (t) => {
  const ctx = await openRum(suite, t, { referer: 'https://news.example/story/42?session=secret' });
  await ctx.load({ trackMode: 'pageload' });
  const [event] = await ctx.rum.waitForEvents(1);
  assert.equal(event.referrer, 'https://news.example/story/42');
});

test('a referrer on the same host is not sent', async (t) => {
  const ctx = await openRum(suite, t, { referer: 'http://127.0.0.1/pricing' });
  await ctx.load({ trackMode: 'pageload' });
  const [event] = await ctx.rum.waitForEvents(1);
  assert.equal('referrer' in event, false);
});
