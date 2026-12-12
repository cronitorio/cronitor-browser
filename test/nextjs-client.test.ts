// The router transition breadcrumb of the Next.js client entry (instrumentation-client.js).
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { close, init, captureMessage, onRouterTransitionStart } from '../src/nextjs';
import type { MonitorioBrowserOptions, MonitorioEvent } from '../src/types';

const g = globalThis as Record<string, unknown>;
const savedLocation = g.location;

function at(path: string): void {
  const url = new URL(path, 'https://app.example.com');
  g.location = { href: url.href, origin: url.origin, pathname: url.pathname, search: url.search, hash: url.hash };
}

function start(options: Partial<MonitorioBrowserOptions> = {}): MonitorioEvent[] {
  const events: MonitorioEvent[] = [];
  init({
    ingestKey: '0'.repeat(32),
    ingestUrl: 'http://127.0.0.1:9',
    transport: (req) => {
      events.push(req.event);
      return { status: 200 };
    },
    ...options,
  });
  return events;
}

function navigations(event: MonitorioEvent): unknown[] {
  return (event.breadcrumbs ?? []).filter((b) => b.category === 'navigation').map((b) => b.data);
}

describe('onRouterTransitionStart', () => {
  afterEach(async () => {
    await close();
    g.location = savedLocation;
  });

  it('records the routes with every query value filtered by default', () => {
    at('/search?q=QVALUE1&page=2#top');
    const events = start();
    onRouterTransitionStart('/orders?customer=QVALUE2&flag#tab?x=y', 'push');
    onRouterTransitionStart('https://app.example.com/orders/7?ref=QVALUE3', 'traverse');
    captureMessage('after navigation');
    assert.deepEqual(navigations(events[0]), [
      { from: '/search?q=[Filtered]&page=[Filtered]#top', to: '/orders?customer=[Filtered]&flag#tab?x=[Filtered]', navigationType: 'push' },
      { from: '/orders?customer=[Filtered]&flag#tab?x=[Filtered]', to: '/orders/7?ref=[Filtered]', navigationType: 'traverse' },
    ]);
    assert.doesNotMatch(JSON.stringify(events[0]), /QVALUE/);
  });

  it('a change of a query value alone is still a navigation', () => {
    at('/orders?page=1');
    const events = start();
    onRouterTransitionStart('/orders?page=2', 'push');
    captureMessage('after navigation');
    assert.deepEqual(navigations(events[0]), [
      { from: '/orders?page=[Filtered]', to: '/orders?page=[Filtered]', navigationType: 'push' },
    ]);
  });

  it('with sendDefaultPii keeps query values, except those of sensitive names', () => {
    at('/search?q=shoes');
    const events = start({ sendDefaultPii: true });
    onRouterTransitionStart('/reset?step=2&reset_token=SECRET', 'push');
    captureMessage('after navigation');
    assert.deepEqual(navigations(events[0]), [
      { from: '/search?q=shoes', to: '/reset?step=2&reset_token=[Filtered]', navigationType: 'push' },
    ]);
  });
});
