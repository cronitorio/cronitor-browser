// Shared helpers for the suites that drive the built SDK in a real browser.
//
// Everything stays on 127.0.0.1: one HTTP server serves the test page and `dist/`, a second
// server on another port (so another origin, like the real ingest host) records envelopes.
// A test fails when the page asks for any other host.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as playwright from 'playwright';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DIST = path.join(ROOT, 'dist');
export const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const INGEST_KEY = '0'.repeat(32);
export const SDK_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
export const BROWSER_NAME = process.env.BROWSER || 'chromium';

const WAIT_MS = 5000;
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
};

// The headers the real ingest edge answers with.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Content-Encoding, Authorization, X-Sentry-Auth, sentry-trace, baggage',
  'Access-Control-Expose-Headers': 'X-Sentry-Error, X-Sentry-Rate-Limits, Retry-After',
  'Access-Control-Max-Age': '3600',
};

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

/**
 * Serves static files. `mounts` maps a URL prefix to a directory; the longest prefix wins.
 * `routes` maps an exact path to a handler `(req, res) => void` for the few dynamic answers
 * the breadcrumb tests need.
 */
export async function startSite({ mounts, routes = {} }) {
  const prefixes = Object.keys(mounts).sort((a, b) => b.length - a.length);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = routes[url.pathname];
    if (route) {
      route(req, res, url);
      return;
    }
    const prefix = prefixes.find((p) => url.pathname.startsWith(p));
    if (!prefix) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }
    let rel = decodeURIComponent(url.pathname.slice(prefix.length));
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const base = path.resolve(mounts[prefix]);
    const file = path.resolve(base, rel);
    if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(fs.readFileSync(file));
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, port, close: () => closeServer(server) };
}

/** Splits one envelope into its three lines and checks the framing the server relies on. */
export function parseEnvelope(raw) {
  const firstNl = raw.indexOf(0x0a);
  const secondNl = raw.indexOf(0x0a, firstNl + 1);
  assert.ok(firstNl > 0 && secondNl > firstNl, 'envelope has a header line and an item header line');
  const header = JSON.parse(raw.subarray(0, firstNl).toString('utf8'));
  const itemHeader = JSON.parse(raw.subarray(firstNl + 1, secondNl).toString('utf8'));
  const rest = raw.subarray(secondNl + 1);
  assert.equal(typeof itemHeader.length, 'number', 'item header carries a byte length');
  const payload = rest.subarray(0, itemHeader.length);
  assert.equal(payload.length, itemHeader.length, 'payload is as long as the item header says');
  assert.equal(rest.subarray(itemHeader.length).toString('utf8'), '\n', 'payload ends with one newline');
  return { header, itemHeader, event: JSON.parse(payload.toString('utf8')), payloadBytes: payload.length };
}

/**
 * A stand-in for the ingest endpoint. Records every request, parses envelopes, and answers
 * `200 {"id": ...}` with the CORS headers of the real edge unless a test changes `respond`.
 */
export async function startSink({ label = 'envelope' } = {}) {
  const requests = [];
  const envelopes = [];
  const waiters = [];
  const held = [];
  let holding = false;

  const sink = {
    requests,
    envelopes,
    /** `{ status, headers }` for the next answers. */
    respond: { status: 200, headers: {} },
    get events() {
      return envelopes.map((e) => e.event);
    },
    /** Resolves with the envelopes once at least `count` arrived; rejects after a timeout. */
    waitForEnvelopes(count, { timeout = WAIT_MS } = {}) {
      if (envelopes.length >= count) return Promise.resolve(envelopes.slice());
      return new Promise((resolve, reject) => {
        const waiter = { count, resolve, timer: null };
        waiter.timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          const seen = envelopes.map((e) => describeEvent(e.event)).join('; ') || 'none';
          reject(new Error(`expected ${count} envelope(s) within ${timeout} ms, got ${envelopes.length}: ${seen}`));
        }, timeout);
        waiters.push(waiter);
      });
    },
    async waitForEvents(count, options) {
      return (await sink.waitForEnvelopes(count, options)).map((e) => e.event);
    },
    async waitForEvent(options) {
      return (await sink.waitForEvents(1, options))[0];
    },
    /** Stops answering until the returned function is called. Requests are still recorded. */
    hold() {
      holding = true;
      return () => {
        holding = false;
        for (const answer of held.splice(0)) answer();
      };
    },
    close: () => {
      for (const answer of held.splice(0)) answer();
      return closeServer(server);
    },
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');
      const record = {
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        queryString: url.search.slice(1),
        headers: req.headers,
        raw,
      };
      requests.push(record);

      if (req.method === 'OPTIONS') {
        res.writeHead(200, CORS_HEADERS).end();
        return;
      }

      let id = '';
      if (req.method === 'POST') {
        Object.assign(record, parseEnvelope(raw));
        id = record.header.event_id || '';
        envelopes.push(record);
        saveCapture(label, envelopes.length, record);
        for (const waiter of waiters.slice()) {
          if (envelopes.length >= waiter.count) {
            clearTimeout(waiter.timer);
            waiters.splice(waiters.indexOf(waiter), 1);
            waiter.resolve(envelopes.slice());
          }
        }
      }

      const { status, headers } = sink.respond;
      const answer = () => {
        res.writeHead(status, { ...CORS_HEADERS, 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify({ id }));
      };
      if (holding) held.push(answer);
      else answer();
    });
  });

  const port = await listen(server);
  sink.url = `http://127.0.0.1:${port}`;
  sink.port = port;
  return sink;
}

function describeEvent(event) {
  const exc = event.exception?.values?.at(-1);
  return exc ? `${exc.type}: ${exc.value}` : `message ${JSON.stringify(event.message)}`;
}

// Set MONITORIO_ENVELOPE_DIR to keep every captured request as `<name>.envelope` plus
// `<name>.meta.json` (method, path, query, headers), ready to replay against an ingest server.
function saveCapture(label, index, record) {
  const dir = process.env.MONITORIO_ENVELOPE_DIR;
  if (!dir) return;
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  const stem = path.join(dir, index > 1 ? `${slug}.${index}` : slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${stem}.envelope`, record.raw);
  fs.writeFileSync(
    `${stem}.meta.json`,
    JSON.stringify({ method: record.method, path: record.path, query: record.queryString, headers: record.headers }, null, 2),
  );
}

export async function launchBrowser() {
  const type = playwright[BROWSER_NAME];
  assert.ok(type, `unknown BROWSER "${BROWSER_NAME}"`);
  const options = {};
  if (BROWSER_NAME === 'chromium') {
    // No proxy from the environment, and no name resolves: only 127.0.0.1 is reachable.
    options.args = ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
  }
  return type.launch(options);
}

/**
 * Registers suite-level hooks that start one browser and one static site for the test file,
 * and returns `open(t, options)` which gives each test its own browser context, page and sink.
 */
export function useBrowser({ mounts, routes } = {}) {
  const suite = { browser: null, site: null };

  before(async () => {
    suite.site = await startSite({
      mounts: mounts || { '/dist/': DIST, '/': FIXTURES },
      routes,
    });
    suite.browser = await launchBrowser();
  });

  after(async () => {
    await suite.browser?.close();
    await suite.site?.close();
  });

  suite.open = async (t, { path: pagePath = '/', ready = () => Boolean(window.Monitorio) } = {}) => {
    const sink = await startSink({ label: t.name });
    const context = await suite.browser.newContext();
    context.setDefaultTimeout(WAIT_MS);
    const page = await context.newPage();

    const external = [];
    context.on('request', (request) => {
      const url = request.url();
      if (/^(?:https?|wss?):/.test(url) && new URL(url).hostname !== '127.0.0.1') external.push(url);
    });
    const pageErrors = [];
    const pageErrorWaiters = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error);
      for (const waiter of pageErrorWaiters.splice(0)) waiter();
    });
    const consoleMessages = [];
    page.on('console', (message) => consoleMessages.push({ type: message.type(), text: message.text() }));

    t.after(async () => {
      await context.close();
      await sink.close();
      assert.deepEqual(external, [], 'the page only talks to 127.0.0.1');
    });

    await page.goto(suite.site.url + pagePath);
    await page.waitForFunction(ready);

    const ctx = {
      page,
      context,
      sink,
      site: suite.site,
      pageErrors,
      consoleMessages,
      /** `Monitorio.init` with the sink as ingest host. Options must be serializable. */
      init: (options = {}) => initSdk(page, sink, options),
      /** Waits until everything the SDK has in flight was answered by the sink. */
      flush: () => flushSdk(page),
      /** Resolves once the browser reported `count` uncaught errors or rejections. */
      async waitForPageErrors(count) {
        const deadline = Date.now() + WAIT_MS;
        while (pageErrors.length < count) {
          const left = deadline - Date.now();
          assert.ok(left > 0, `expected ${count} page error(s), got ${pageErrors.length}`);
          let timer;
          await Promise.race([
            new Promise((resolve) => pageErrorWaiters.push(resolve)),
            new Promise((resolve) => {
              timer = setTimeout(resolve, left);
            }),
          ]);
          clearTimeout(timer);
        }
      },
      /** See `settle()`. */
      settle: () => settle(ctx),
    };
    return ctx;
  };

  return suite;
}

export function initSdk(page, sink, options = {}) {
  return page.evaluate(
    ([ingestKey, ingestUrl, extra]) => {
      window.Monitorio.init({ ingestKey, ingestUrl, ...extra });
    },
    [INGEST_KEY, sink.url, options],
  );
}

export async function flushSdk(page) {
  const drained = await page.evaluate(() => window.Monitorio.flush(5000));
  assert.equal(drained, true, 'flush() drained before its timeout');
}

let markers = 0;

/**
 * Sends a marker message, waits until the sink answered everything, and returns the events
 * that arrived, without the marker. This is how a test proves that something was NOT sent,
 * or that exactly N events were: whatever the SDK captured before the marker is in the sink.
 */
export async function settle({ page, sink }) {
  const text = `test marker ${++markers}`;
  await page.evaluate((message) => window.Monitorio.captureMessage(message, 'debug'), text);
  await flushSdk(page);
  const isMarker = (event) => /^test marker \d+$/.test(event.message || '');
  assert.equal(sink.events.filter((event) => event.message === text).length, 1, 'the marker event arrived');
  return sink.events.filter((event) => !isMarker(event));
}

/**
 * Runs `code` as an inline classic script in a task of its own (see `app.run` in the fixture).
 * Unlike `page.evaluate`, an exception thrown by it is a real uncaught error that reaches
 * `window.onerror`, and its stack holds no frames of the test driver.
 */
export function runInlineScript(page, code) {
  return page.evaluate((source) => window.app.run(source), code);
}

/** What an event says: its message, or the value of its primary exception. */
export function textOf(event) {
  return event.message ?? primaryException(event).value;
}

/**
 * Events keyed by `textOf()`. Each event travels in its own request, so the order in which
 * they reach the sink is not the order in which they were captured.
 */
export function byText(events) {
  const map = {};
  for (const event of events) {
    const text = textOf(event);
    assert.equal(text in map, false, `two events say ${JSON.stringify(text)}`);
    map[text] = event;
  }
  return map;
}

/** The exception the server reads `handled`, the title and the culprit from. */
export function primaryException(event) {
  const values = event.exception?.values;
  assert.ok(Array.isArray(values) && values.length > 0, 'event has exception.values');
  return values[values.length - 1];
}

/** The frame that threw: frames are oldest call first. */
export function topFrame(event) {
  const frames = primaryException(event).stacktrace?.frames;
  assert.ok(Array.isArray(frames) && frames.length > 0, 'primary exception has stack frames');
  return frames[frames.length - 1];
}
