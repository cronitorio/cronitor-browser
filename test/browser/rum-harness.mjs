// Helpers for the RUM suites: a stand-in for the RUM ingest API on 127.0.0.1.
import http from 'node:http';

export const CLIENT_KEY = 'c'.repeat(32);
const WAIT_MS = 5000;

/**
 * Records each RUM event that the page posts to `/api/rum/events`. The real API reads the
 * body as JSON regardless of the content type (`sendBeacon` sends a string as text/plain).
 */
export async function startRumSink() {
  const requests = [];
  const events = [];
  const waiters = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const record = { method: req.method, path: url.pathname, search: url.search, headers: req.headers };
      requests.push(record);
      if (req.method === 'POST') {
        record.event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        events.push(record.event);
        for (const waiter of waiters.slice()) {
          if (events.length >= waiter.count) {
            clearTimeout(waiter.timer);
            waiters.splice(waiters.indexOf(waiter), 1);
            waiter.resolve(events.slice());
          }
        }
      }
      res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST' }).end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    events,
    /** Resolves with the events once at least `count` arrived; rejects after a timeout. */
    waitForEvents(count, { timeout = WAIT_MS } = {}) {
      if (events.length >= count) return Promise.resolve(events.slice());
      return new Promise((resolve, reject) => {
        const waiter = { count, resolve, timer: null };
        waiter.timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          const seen = events.map((e) => `${e.event_name} ${e.url}`).join('; ') || 'none';
          reject(new Error(`expected ${count} RUM event(s) within ${timeout} ms, got ${events.length}: ${seen}`));
        }, timeout);
        waiters.push(waiter);
      });
    },
    /**
     * The events after the page had time to send more. Use it to prove that an event was
     * NOT sent: a beacon has no answer that the page can wait for.
     */
    async settle(page, ms = 300) {
      await page.waitForTimeout(ms);
      return events.slice();
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/**
 * Opens the RUM fixture page with a RUM sink. `load(options)` calls `MonitorioRum.load` with
 * the sink as ingestion host. `debug: true` is the default here because the SDK does not
 * collect from an automated browser (`navigator.webdriver`) unless debug mode is on.
 */
export async function openRum(suite, t, { path = '/rum.html', referer, ready = () => Boolean(window.MonitorioRum) } = {}) {
  const rum = await startRumSink();
  t.after(() => rum.close());
  // A page that configures itself (the script-tag snippet) needs the address of the sink.
  if (typeof path === 'function') path = path(rum);
  const ctx = await suite.open(t, { path, ready });
  if (referer) {
    // Sets `document.referrer` without a request to that host.
    await ctx.page.goto(ctx.site.url + path, { referer });
    await ctx.page.waitForFunction(ready);
  }
  return {
    ...ctx,
    rum,
    /**
     * Makes the page look like a visitor's browser (`navigator.webdriver` false), so a test
     * can run with debug mode off. Debug mode turns off the collection rules under test.
     */
    asVisitor: () =>
      ctx.page.evaluate(() => {
        Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true });
      }),
    load: (options = {}) =>
      ctx.page.evaluate(
        ([clientKey, ingestionHost, extra]) => {
          window.MonitorioRum.load(clientKey, { ingestionHost, debug: true, ...extra });
        },
        [CLIENT_KEY, rum.url, options],
      ),
  };
}
