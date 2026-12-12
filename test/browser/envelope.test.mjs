// The request and the envelope the built SDK sends from a real page.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INGEST_KEY, SDK_VERSION, primaryException, useBrowser } from './harness.mjs';

const suite = useBrowser();

test('posts one envelope per event to /e with the key in the query string', async (t) => {
  const { page, sink, init, flush } = await suite.open(t);
  await init();

  const returnedId = await page.evaluate(() => window.Monitorio.captureMessage('wire check'));
  await flush();

  assert.equal(sink.requests.length, 1, 'one request, so no CORS preflight either');
  const [request] = sink.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.path, '/e');
  assert.deepEqual(request.query, {
    sentry_key: INGEST_KEY,
    sentry_version: '7',
    sentry_client: `monitorio-browser/${SDK_VERSION}`,
  });
  // A "simple" CORS content type: anything else would cost a preflight on every event.
  assert.equal(request.headers['content-type'], 'text/plain;charset=UTF-8');
  assert.equal(request.headers['content-encoding'], undefined);
  assert.equal(request.headers['x-sentry-auth'], undefined);
  assert.equal(request.headers.authorization, undefined);
  assert.equal(request.headers.origin, new URL(page.url()).origin);

  assert.match(request.header.event_id, /^[0-9a-f]{32}$/);
  assert.equal(request.header.event_id, returnedId);
  assert.equal(request.header.event_id, request.event.event_id);
  assert.deepEqual(request.header.sdk, { name: 'monitorio-browser', version: SDK_VERSION });
  assert.match(request.header.sent_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.ok(Math.abs(Date.parse(request.header.sent_at) - Date.now()) < 60_000);
  assert.equal(request.header.dsn, undefined, 'the key travels in the query string only');
  assert.deepEqual(Object.keys(request.itemHeader).sort(), ['length', 'type']);
  assert.equal(request.itemHeader.type, 'event');
});

test('item length counts UTF-8 bytes, not characters', async (t) => {
  const { page, sink, init, flush } = await suite.open(t);
  await init();

  const message = 'café ☃ \u{1F600} 日本語';
  await page.evaluate((text) => window.Monitorio.captureMessage(text), message);
  await flush();

  // parseEnvelope() already checked that `length` bytes are followed by exactly one newline.
  const [envelope] = sink.envelopes;
  assert.equal(envelope.event.message, message);
  assert.ok(envelope.payloadBytes > JSON.stringify(envelope.event).length);
});

test('event carries platform, sdk, environment, request and browser contexts', async (t) => {
  const { page, sink, init, flush } = await suite.open(t, { path: '/?tab=billing#invoices' });
  await init({ release: 'web@1.2.3', environment: 'staging' });

  const before = Date.now() / 1000;
  await page.evaluate(() => window.Monitorio.captureException(new Error('shape')));
  await flush();
  const after = Date.now() / 1000;

  const [event] = sink.events;
  assert.equal(event.platform, 'javascript');
  assert.equal(event.level, 'error');
  assert.equal(event.release, 'web@1.2.3');
  assert.equal(event.environment, 'staging');
  assert.equal(typeof event.timestamp, 'number');
  assert.ok(event.timestamp >= before - 1 && event.timestamp <= after + 1, 'timestamp is epoch seconds');

  assert.equal(event.sdk.name, 'monitorio-browser');
  assert.equal(event.sdk.version, SDK_VERSION);
  assert.deepEqual(event.sdk.packages, [{ name: 'npm:@monitorio/browser', version: SDK_VERSION }]);
  assert.deepEqual(event.sdk.integrations, [
    'EventFilters',
    'LinkedErrors',
    'Dedupe',
    'GlobalHandlers',
    'BrowserApiErrors',
    'Breadcrumbs',
    'BrowserContext',
  ]);

  const userAgent = await page.evaluate(() => navigator.userAgent);
  // Without sendDefaultPii the query keeps its names and loses its values; a fragment without pairs stays.
  assert.equal(event.request.url, page.url().replace('?tab=billing', '?tab=[Filtered]'));
  assert.ok(event.request.url.endsWith('/?tab=[Filtered]#invoices'));
  assert.deepEqual(event.request.headers, { 'User-Agent': userAgent });
  assert.equal(event.request.method, undefined);
  assert.equal(event.request.cookies, undefined);
  assert.equal(event.request.data, undefined);

  assert.equal(typeof event.contexts.browser.name, 'string');
  assert.match(event.contexts.browser.version, /^\d+(\.\d+)*$/);
  assert.equal(typeof event.contexts.os.name, 'string');
  assert.equal(typeof event.contexts.culture.timezone, 'string');

  const exception = primaryException(event);
  assert.equal(exception.type, 'Error');
  assert.equal(exception.value, 'shape');
});

test('defaults: environment is production and no release is sent', async (t) => {
  const { page, sink, init, flush } = await suite.open(t);
  await init();

  await page.evaluate(() => window.Monitorio.captureMessage('defaults'));
  await flush();

  const [event] = sink.events;
  assert.equal(event.environment, 'production');
  assert.equal('release' in event, false);
});

test('sends the referrer of the page as a Referer header', async (t) => {
  const { page, sink, site, init, flush } = await suite.open(t);
  const referrer = page.url();
  await page.evaluate(() => {
    const link = document.createElement('a');
    link.href = '/?from=link';
    link.id = 'next-page';
    link.textContent = 'next';
    document.body.appendChild(link);
  });
  await Promise.all([page.waitForURL(`${site.url}/?from=link`), page.click('#next-page')]);
  await page.waitForFunction(() => Boolean(window.Monitorio));
  await init();

  await page.evaluate(() => window.Monitorio.captureMessage('after navigation'));
  await flush();

  const [event] = sink.events;
  assert.equal(event.request.url, `${site.url}/?from=[Filtered]`);
  assert.equal(event.request.headers.Referer, referrer);
});

async function openAfterResetPage(t, options) {
  const { page, sink, site, init, flush } = await suite.open(t, {
    path: '/?reset_token=RESETSECRET&plan=pro&api%5Fkey=KEYSECRET&sid',
  });
  await page.evaluate(() => {
    const link = document.createElement('a');
    link.href = '/?email=PAGEVALUE%40example.com&page=2#results?tab=a';
    link.id = 'next-page';
    link.textContent = 'next';
    document.body.appendChild(link);
  });
  await Promise.all([page.waitForURL(/email=PAGEVALUE/), page.click('#next-page')]);
  await page.waitForFunction(() => Boolean(window.Monitorio));
  assert.match(await page.evaluate(() => document.referrer), /reset_token=RESETSECRET/);
  await init(options);

  await page.evaluate(() => window.Monitorio.captureMessage('after the reset page'));
  await flush();
  return { envelope: sink.envelopes[0], site };
}

test('without sendDefaultPii no query value of the page URL or the Referer leaves the page', async (t) => {
  const { envelope, site } = await openAfterResetPage(t);
  assert.equal(
    envelope.event.request.headers.Referer,
    `${site.url}/?reset_token=[Filtered]&plan=[Filtered]&api%5Fkey=[Filtered]&sid`,
  );
  assert.equal(envelope.event.request.url, `${site.url}/?email=[Filtered]&page=[Filtered]#results?tab=[Filtered]`);
  assert.doesNotMatch(envelope.raw.toString('utf8'), /RESETSECRET|KEYSECRET|plan=pro|PAGEVALUE|page=2/);
});

test('with sendDefaultPii the Referer and the page URL keep their query values except sensitive ones', async (t) => {
  const { envelope, site } = await openAfterResetPage(t, { sendDefaultPii: true });
  assert.equal(
    envelope.event.request.headers.Referer,
    `${site.url}/?reset_token=[Filtered]&plan=pro&api%5Fkey=[Filtered]&sid`,
  );
  assert.equal(envelope.event.request.url, `${site.url}/?email=PAGEVALUE%40example.com&page=2#results?tab=a`);
  assert.doesNotMatch(envelope.raw.toString('utf8'), /RESETSECRET|KEYSECRET/);
});

test('default PII: no user, no IP address, no cookies and no storage leave the page', async (t) => {
  const { page, sink, init, flush } = await suite.open(t);
  await page.evaluate(() => {
    document.cookie = 'session=COOKIE-SECRET-1; path=/';
    localStorage.setItem('token', 'STORAGE-SECRET-2');
    sessionStorage.setItem('token', 'STORAGE-SECRET-3');
  });
  await init();

  await page.evaluate(() => {
    window.Monitorio.captureException(new Error('pii check'));
    window.Monitorio.captureMessage('pii check message');
  });
  await flush();

  assert.equal(sink.envelopes.length, 2);
  for (const envelope of sink.envelopes) {
    // Cookies are scoped by host, not port, so the browser would send this one to the sink
    // if the SDK asked for credentials.
    assert.equal(envelope.headers.cookie, undefined);
    const body = envelope.raw.toString('utf8');
    assert.doesNotMatch(body, /COOKIE-SECRET|STORAGE-SECRET/);
    assert.equal('user' in envelope.event, false);
    assert.doesNotMatch(body, /ip_address|\{\{auto\}\}/);
    assert.deepEqual(Object.keys(envelope.event.request.headers), ['User-Agent']);
  }
});

test('accepts a DSN instead of ingestKey and ingestUrl', async (t) => {
  const { page, sink, flush } = await suite.open(t);
  await page.evaluate(
    ([key, port]) => {
      window.Monitorio.init({ dsn: `http://${key}@127.0.0.1:${port}/1` });
      window.Monitorio.captureMessage('via dsn');
    },
    [INGEST_KEY, sink.port],
  );
  await flush();

  const [request] = sink.requests;
  assert.equal(request.path, '/e');
  assert.equal(request.query.sentry_key, INGEST_KEY);
  assert.equal(request.event.message, 'via dsn');
});

test('keeps a path prefix of ingestUrl in front of /e', async (t) => {
  const { page, sink, flush } = await suite.open(t);
  await page.evaluate(
    ([key, base]) => {
      window.Monitorio.init({ ingestKey: key, ingestUrl: `${base}/proxy/errors/` });
      window.Monitorio.captureMessage('via prefix');
    },
    [INGEST_KEY, sink.url],
  );
  await flush();

  assert.equal(sink.requests[0].path, '/proxy/errors/e');
});

test('an invalid ingest key disables the SDK with one warning and installs nothing', async (t) => {
  const { page, sink, consoleMessages, pageErrors } = await suite.open(t);

  const result = await page.evaluate((base) => {
    const natives = [window.fetch, window.setTimeout, console.error, EventTarget.prototype.addEventListener];
    const client = window.Monitorio.init({ ingestKey: 'not-a-key', ingestUrl: base });
    const eventId = window.Monitorio.captureException(new Error('never sent'));
    const messageId = window.Monitorio.captureMessage('never sent');
    return {
      enabled: client.enabled,
      eventId,
      messageId,
      untouched:
        natives[0] === window.fetch &&
        natives[1] === window.setTimeout &&
        natives[2] === console.error &&
        natives[3] === EventTarget.prototype.addEventListener,
    };
  }, sink.url);
  assert.deepEqual(result, { enabled: false, eventId: null, messageId: null, untouched: true });

  assert.equal(await page.evaluate(() => window.Monitorio.flush()), true);
  assert.equal(sink.requests.length, 0);
  const warnings = consoleMessages.filter((m) => m.type === 'warning');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].text, /Missing or invalid ingestKey/);
  assert.deepEqual(pageErrors, []);
});

test('enabled: false sends nothing and logs nothing', async (t) => {
  const { page, sink, init, consoleMessages } = await suite.open(t);
  await init({ enabled: false });

  const ids = await page.evaluate(() => [
    window.Monitorio.captureException(new Error('disabled')),
    window.Monitorio.captureMessage('disabled'),
    window.Monitorio.lastEventId(),
  ]);
  assert.deepEqual(ids, [null, null, null]);
  assert.equal(await page.evaluate(() => window.Monitorio.flush()), true);
  assert.equal(sink.requests.length, 0);
  assert.deepEqual(consoleMessages, []);
});

test('calls made before init() are safe no-ops', async (t) => {
  const { page, sink, pageErrors } = await suite.open(t);

  const result = await page.evaluate(async () => {
    const C = window.Monitorio;
    C.setUser({ id: 'u1' });
    C.setTag('a', 'b');
    C.addBreadcrumb({ message: 'early' });
    const scoped = C.withScope((scope) => {
      scope.setTag('x', 'y');
      return 'ran';
    });
    return [C.captureException(new Error('early')), C.captureMessage('early'), scoped, await C.flush(), await C.close()];
  });
  assert.deepEqual(result, [null, null, 'ran', true, true]);
  assert.equal(sink.requests.length, 0);
  assert.deepEqual(pageErrors, []);
});
