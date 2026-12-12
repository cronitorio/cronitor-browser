// Automatic and manual breadcrumbs, their cap, and the two opt-in capture modes built on them.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { INGEST_KEY, byText, primaryException, textOf, useBrowser } from './harness.mjs';

const suite = useBrowser({
  routes: {
    '/api/ok': (req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    },
    '/api/fail': (req, res) => {
      req.resume();
      res.writeHead(500, { 'Content-Type': 'text/plain', 'X-Request-Id': 'req-1' }).end('server error');
    },
  },
});

/** A port on 127.0.0.1 that refuses connections. */
async function closedPort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function crumbs(event, category) {
  return (event.breadcrumbs || []).filter((b) => b.category === category);
}

test('console calls become breadcrumbs and still reach the console', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const before = Date.now() / 1000;
  await ctx.page.evaluate(() => {
    console.debug('debug line');
    console.info('info line');
    console.log('log line', 42, { cart: [1, 2] });
    console.warn('warn line');
    console.error('error line', new Error('logged error'));
    window.Monitorio.captureMessage('after console');
  });
  const [event] = await ctx.settle();

  const trail = crumbs(event, 'console');
  assert.deepEqual(
    trail.map((b) => [b.level, b.message]),
    [
      ['debug', 'debug line'],
      ['info', 'info line'],
      ['log', 'log line 42 [object Object]'],
      ['warning', 'warn line'],
      ['error', 'error line Error: logged error'],
    ],
  );
  assert.deepEqual(trail[2].data, { arguments: ['log line', 42, { cart: [1, 2] }], logger: 'console' });
  assert.equal(trail[4].data.arguments[1].message, 'logged error');
  for (const crumb of trail) {
    assert.ok(crumb.timestamp >= before - 1 && crumb.timestamp <= Date.now() / 1000 + 1, 'epoch seconds');
  }

  assert.deepEqual(
    ctx.consoleMessages.map((m) => m.type),
    ['debug', 'info', 'log', 'warning', 'error'],
  );
  assert.equal(event.breadcrumbs.length, 5, 'console.error is a breadcrumb only, not an event');
});

test('a click becomes a ui.click breadcrumb with a selector for the target', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.click('#save');
  await ctx.page.evaluate(() => window.Monitorio.captureMessage('after click'));
  const [event] = await ctx.settle();

  assert.deepEqual(
    event.breadcrumbs.map((b) => [b.category, b.message]),
    [['ui.click', 'body > main#main.app.shell > button#save.btn.primary']],
  );
});

test('typing becomes one ui.input breadcrumb and the typed value is never sent', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.locator('#secret').pressSequentially('hunter2-PASSWORD');
  await ctx.page.evaluate(() => window.Monitorio.captureMessage('after typing'));
  await ctx.settle();

  const envelope = ctx.sink.envelopes.find((e) => e.event.message === 'after typing');
  const inputs = crumbs(envelope.event, 'ui.input');
  assert.equal(inputs.length, 1, 'keystrokes in one field within a second are one breadcrumb');
  assert.equal(inputs[0].message, 'body > main#main.app.shell > input#secret.field');
  assert.equal(inputs[0].data, undefined);
  assert.doesNotMatch(envelope.raw.toString('utf8'), /hunter2|PASSWORD/);
});

test('fetch calls become http breadcrumbs with method, URL and status', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();
  const refused = `http://127.0.0.1:${await closedPort()}/down`;

  const failure = await ctx.page.evaluate(async (refusedUrl) => {
    await fetch('/api/ok?page=2');
    await fetch('/api/missing', { method: 'post', body: 'x' });
    await fetch(new Request('/api/fail', { method: 'PUT' }));
    await fetch(new URL('/api/ok', location.href));
    let message = null;
    try {
      await fetch(refusedUrl);
    } catch (error) {
      message = `${error.name}: ${error.message}`;
    }
    window.Monitorio.captureMessage('after fetch');
    return message;
  }, refused);
  const [event] = await ctx.settle();

  assert.deepEqual(
    crumbs(event, 'fetch').map(({ timestamp, ...rest }) => rest),
    [
      // Without sendDefaultPii a query value becomes [Filtered]; the name stays.
      { type: 'http', category: 'fetch', data: { method: 'GET', url: '/api/ok?page=[Filtered]', status_code: 200 } },
      { type: 'http', category: 'fetch', level: 'warning', data: { method: 'POST', url: '/api/missing', status_code: 404 } },
      { type: 'http', category: 'fetch', level: 'error', data: { method: 'PUT', url: `${ctx.site.url}/api/fail`, status_code: 500 } },
      { type: 'http', category: 'fetch', data: { method: 'GET', url: `${ctx.site.url}/api/ok`, status_code: 200 } },
      { type: 'http', category: 'fetch', level: 'error', data: { method: 'GET', url: refused } },
    ],
  );
  assert.match(failure, /^TypeError: /, 'the rejection still reaches the caller');
  assert.equal(event.breadcrumbs.length, 5, 'a 5xx answer is a breadcrumb only, not an event');
});

test('XMLHttpRequest calls become http breadcrumbs with method, URL and status', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();
  const refused = `http://127.0.0.1:${await closedPort()}/down`;

  await ctx.page.evaluate(async (refusedUrl) => {
    const request = (method, url) =>
      new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, url);
        xhr.onloadend = () => resolve(xhr.status);
        xhr.send();
      });
    await request('GET', '/api/ok');
    await request('post', '/api/missing');
    await request('GET', '/api/fail');
    await request('GET', refusedUrl);
    window.Monitorio.captureMessage('after xhr');
  }, refused);
  const [event] = await ctx.settle();

  assert.deepEqual(
    crumbs(event, 'xhr').map(({ timestamp, ...rest }) => rest),
    [
      { type: 'http', category: 'xhr', data: { method: 'GET', url: '/api/ok', status_code: 200 } },
      { type: 'http', category: 'xhr', level: 'warning', data: { method: 'POST', url: '/api/missing', status_code: 404 } },
      { type: 'http', category: 'xhr', level: 'error', data: { method: 'GET', url: '/api/fail', status_code: 500 } },
      { type: 'http', category: 'xhr', level: 'error', data: { method: 'GET', url: refused, status_code: 0 } },
    ],
  );
});

test('history and hash changes become navigation breadcrumbs', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(async () => {
    history.pushState({}, '', '/orders?page=2');
    history.replaceState({}, '', '/orders?page=3');
    history.pushState({}, '', '/orders?page=3'); // same URL: no breadcrumb
    history.pushState({}, '', '/checkout');
    const popped = window.app.nextWindowEvent('popstate');
    history.back();
    await popped;
    const hashed = window.app.nextWindowEvent('hashchange');
    location.hash = 'details';
    await hashed;
    window.Monitorio.captureMessage('after navigation');
  });
  const [event] = await ctx.settle();

  assert.deepEqual(
    crumbs(event, 'navigation').map((b) => b.data),
    [
      // Without sendDefaultPii a query value becomes [Filtered]. A change of
      // a value alone is still a navigation.
      { from: '/', to: '/orders?page=[Filtered]' },
      { from: '/orders?page=[Filtered]', to: '/orders?page=[Filtered]' },
      { from: '/orders?page=[Filtered]', to: '/checkout' },
      { from: '/checkout', to: '/orders?page=[Filtered]' },
      { from: '/orders?page=[Filtered]', to: '/orders?page=[Filtered]#details' },
    ],
  );
  assert.equal(event.request.url, `${ctx.site.url}/orders?page=[Filtered]#details`);
});

test('addBreadcrumb records what the application passes and stamps the time', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(() => {
    const C = window.Monitorio;
    C.addBreadcrumb({ category: 'cart', message: 'added item', level: 'info', data: { sku: 'A-1' } });
    C.addBreadcrumb({ message: 'with own time', timestamp: 1700000000 });
    C.captureMessage('first');
    C.addBreadcrumb({ message: 'later' });
    C.captureMessage('second');
  });
  const { first, second } = byText(await ctx.settle());

  assert.deepEqual(first.breadcrumbs.map((b) => b.message), ['added item', 'with own time']);
  const { timestamp, ...rest } = first.breadcrumbs[0];
  assert.deepEqual(rest, { category: 'cart', message: 'added item', level: 'info', data: { sku: 'A-1' } });
  assert.ok(Math.abs(timestamp - Date.now() / 1000) < 60);
  assert.equal(first.breadcrumbs[1].timestamp, 1700000000);
  // The trail is kept after an event was sent.
  assert.deepEqual(second.breadcrumbs.map((b) => b.message), ['added item', 'with own time', 'later']);
});

test('beforeBreadcrumb can change or drop a breadcrumb; a throwing hook drops it', async (t) => {
  const ctx = await suite.open(t);

  await ctx.page.evaluate(
    ([ingestKey, ingestUrl]) => {
      const C = window.Monitorio;
      window.hints = [];
      C.init({
        ingestKey,
        ingestUrl,
        beforeBreadcrumb(crumb, hint) {
          window.hints.push(hint ? Object.keys(hint) : null);
          if (crumb.category === 'console') return null;
          if (crumb.message === 'explode') throw new Error('hook failed');
          if (crumb.category === 'fetch') return { ...crumb, data: { ...crumb.data, url: '[redacted]' } };
          return crumb;
        },
      });
      console.log('dropped by the hook');
      C.addBreadcrumb({ message: 'explode' });
      C.addBreadcrumb({ message: 'kept' });
    },
    ['0'.repeat(32), ctx.sink.url],
  );
  await ctx.page.evaluate(async () => {
    await fetch('/api/ok?token=SECRET-TOKEN');
    window.Monitorio.captureMessage('after hook');
  });
  await ctx.settle();

  const envelope = ctx.sink.envelopes.find((e) => e.event.message === 'after hook');
  assert.deepEqual(
    envelope.event.breadcrumbs.map((b) => b.message || b.data.url),
    ['kept', '[redacted]'],
  );
  assert.doesNotMatch(envelope.raw.toString('utf8'), /SECRET-TOKEN/);
  assert.deepEqual(await ctx.page.evaluate(() => window.hints.slice(0, 4)), [['input'], null, null, ['input', 'response']]);
  assert.deepEqual(ctx.pageErrors, []);
});

// A hook that uses the console, fetch or the SDK itself must not be called for what it did.
test('beforeBreadcrumb is not called again for what the hook itself logs or records', async (t) => {
  const ctx = await suite.open(t);

  const hookCalls = await ctx.page.evaluate(
    ([ingestKey, ingestUrl]) => {
      const C = window.Monitorio;
      let calls = 0;
      C.init({
        ingestKey,
        ingestUrl,
        captureConsoleErrors: true,
        beforeBreadcrumb(crumb) {
          calls += 1;
          // Without the guard each call leads to three more: the test stops that.
          if (calls > 20) return crumb;
          console.log('crumb:', crumb.category);
          console.error('crumb as error:', crumb.category);
          C.addBreadcrumb({ message: 'recorded by the hook' });
          return crumb;
        },
      });
      console.log('one application log line');
      C.captureMessage('after the log line');
      return calls;
    },
    [INGEST_KEY, ctx.sink.url],
  );
  const events = await ctx.settle();

  assert.equal(hookCalls, 1);
  assert.deepEqual(
    ctx.consoleMessages.map((m) => m.text),
    ['crumb: console', 'crumb as error: console', 'one application log line'],
  );
  // The console.error of the hook is no event either, although captureConsoleErrors is on.
  assert.deepEqual(events.map(textOf), ['after the log line']);
  assert.deepEqual(events[0].breadcrumbs.map((b) => b.message), ['one application log line']);
  assert.deepEqual(ctx.pageErrors, []);
});

test('beforeBreadcrumb is not called again for a request the hook itself makes', async (t) => {
  const ctx = await suite.open(t);

  const counts = await ctx.page.evaluate(
    async ([ingestKey, ingestUrl]) => {
      const C = window.Monitorio;
      const requests = [];
      let calls = 0;
      C.init({
        ingestKey,
        ingestUrl,
        beforeBreadcrumb(crumb) {
          calls += 1;
          requests.push(fetch('/api/ok?crumb=' + crumb.category));
          requests.push(
            new Promise((resolve) => {
              const xhr = new XMLHttpRequest();
              xhr.open('GET', '/api/ok?xhr-crumb=' + crumb.category);
              xhr.onloadend = resolve;
              xhr.send();
            }),
          );
          return crumb;
        },
      });
      C.addBreadcrumb({ category: 'app', message: 'one breadcrumb' });
      // A request of the hook is over before its promise resolves here. If the SDK made a
      // breadcrumb of it, the hook has run again by then and has added to `requests`.
      // Without the guard this does not end: the loop stops after some rounds.
      for (let i = 0; i < requests.length && i < 20; i++) await requests[i];
      C.captureMessage('after the requests');
      return { calls, requests: requests.length };
    },
    [INGEST_KEY, ctx.sink.url],
  );
  const events = await ctx.settle();

  assert.deepEqual(counts, { calls: 1, requests: 2 });
  assert.deepEqual(events[0].breadcrumbs.map((b) => b.message), ['one breadcrumb']);
  assert.deepEqual(ctx.pageErrors, []);
});

test('what beforeSend logs or requests is no breadcrumb and no event', async (t) => {
  const ctx = await suite.open(t);

  await ctx.page.evaluate(
    async ([ingestKey, ingestUrl]) => {
      const C = window.Monitorio;
      const requests = [];
      C.init({
        ingestKey,
        ingestUrl,
        httpClientErrors: true,
        captureConsoleErrors: true,
        beforeSend(event) {
          console.error('sending', event.message);
          requests.push(fetch('/api/fail?event=' + event.event_id));
          C.addBreadcrumb({ message: 'recorded by the hook' });
          return event;
        },
      });
      C.captureMessage('first');
      for (let i = 0; i < requests.length && i < 20; i++) await requests[i];
      C.captureMessage('second');
      for (let i = 0; i < requests.length && i < 20; i++) await requests[i];
    },
    [INGEST_KEY, ctx.sink.url],
  );
  const events = await ctx.settle();

  // Without the guard the answer 500 to the request of the hook is an event of its own.
  assert.deepEqual(events.map(textOf).sort(), ['first', 'second']);
  for (const event of events) assert.equal(event.breadcrumbs, undefined);
  assert.deepEqual(ctx.pageErrors, []);
});

for (const [label, option, expected] of [
  ['the default cap is 100', undefined, 100],
  ['maxBreadcrumbs lowers the cap', 5, 5],
  ['maxBreadcrumbs cannot raise the cap above 100', 500, 100],
  ['maxBreadcrumbs: 0 turns breadcrumbs off', 0, 0],
]) {
  test(`breadcrumb cap: ${label}`, async (t) => {
    const ctx = await suite.open(t);
    await ctx.init(option === undefined ? {} : { maxBreadcrumbs: option });

    await ctx.page.evaluate(() => {
      for (let i = 1; i <= 150; i++) window.Monitorio.addBreadcrumb({ message: `crumb ${i}` });
      window.Monitorio.captureMessage('after many');
    });
    const [event] = await ctx.settle();

    const messages = (event.breadcrumbs || []).map((b) => b.message);
    assert.equal(messages.length, expected);
    if (expected > 0) {
      assert.equal(messages.at(-1), 'crumb 150', 'the newest breadcrumbs are kept');
      assert.equal(messages[0], `crumb ${150 - expected + 1}`);
    } else {
      assert.equal('breadcrumbs' in event, false);
    }
  });
}

test("the SDK's own requests to the ingest host leave no breadcrumb", async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(async () => {
    window.Monitorio.captureMessage('one');
    await window.Monitorio.flush();
    window.Monitorio.captureMessage('two');
    await window.Monitorio.flush();
    await fetch('/api/ok');
    window.Monitorio.captureMessage('three');
  });
  const { one, two, three } = byText(await ctx.settle());

  assert.equal('breadcrumbs' in one, false);
  assert.equal('breadcrumbs' in two, false);
  assert.deepEqual(three.breadcrumbs.map((b) => b.data.url), ['/api/ok']);
});

test('a request the page itself makes to the ingest endpoint leaves no breadcrumb', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  await ctx.page.evaluate(async (sinkUrl) => {
    await fetch(`${sinkUrl}/e/from-fetch`);
    await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', `${sinkUrl}/e/from-xhr`);
      xhr.onloadend = resolve;
      xhr.send();
    });
    await fetch('/api/ok');
    window.Monitorio.captureMessage('after three requests');
  }, ctx.sink.url);
  const [event] = await ctx.settle();

  assert.deepEqual(
    ctx.sink.requests.filter((r) => r.method === 'GET').map((r) => r.path),
    ['/e/from-fetch', '/e/from-xhr'],
  );
  assert.deepEqual(event.breadcrumbs.map((b) => b.data.url), ['/api/ok']);
});

test('captureConsoleErrors: console.error also sends an event', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ captureConsoleErrors: true });

  await ctx.page.evaluate(() => {
    console.warn('only a breadcrumb');
    console.error('payment widget failed', { code: 7 });
    console.error('wrapped', window.app.makeError('logged with console.error'));
  });
  const events = byText(await ctx.settle());
  const asMessage = events['payment widget failed [object Object]'];
  const asException = events['logged with console.error'];

  assert.equal(asMessage.message, 'payment widget failed [object Object]');
  assert.equal(asMessage.level, 'error');
  assert.equal(asMessage.logger, 'console');
  assert.deepEqual(asMessage.extra.arguments, ['payment widget failed', { code: 7 }]);
  assert.equal('exception' in asMessage, false);

  const exception = primaryException(asException);
  assert.equal(exception.value, 'logged with console.error');
  assert.deepEqual(exception.mechanism, { type: 'auto.core.capture_console', handled: true });
  assert.equal(asException.logger, 'console');
  assert.ok(asMessage.sdk.integrations.includes('CaptureConsole'));
  assert.equal(ctx.consoleMessages.filter((m) => m.type === 'error').length, 2, 'still printed');
});

test('httpClientErrors: a 5xx answer to fetch or XHR also sends an event', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ httpClientErrors: true });

  await ctx.page.evaluate(async () => {
    await fetch('/api/missing');
    await fetch('/api/fail?via=fetch', { method: 'POST', body: 'x' });
    await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/api/fail?via=xhr');
      xhr.onloadend = resolve;
      xhr.send();
    });
  });
  const events = await ctx.settle();

  assert.equal(events.length, 2, 'a 404 is not an event');
  const viaFetch = events.find((e) => e.exception.values[0].mechanism.type === 'auto.http.client.fetch');
  const viaXhr = events.find((e) => e.exception.values[0].mechanism.type === 'auto.http.client.xhr');
  const userAgent = await ctx.page.evaluate(() => navigator.userAgent);

  assert.equal(primaryException(viaFetch).value, 'HTTP Client Error with status code: 500');
  assert.deepEqual(primaryException(viaFetch).mechanism, { type: 'auto.http.client.fetch', handled: false });
  assert.equal(viaFetch.message, 'HTTP Client Error with status code: 500');
  assert.deepEqual(viaFetch.request, {
    method: 'POST',
    url: `${ctx.site.url}/api/fail?via=[Filtered]`,
    headers: { 'User-Agent': userAgent },
  });
  assert.equal(viaFetch.contexts.response.status_code, 500);
  assert.equal(viaFetch.contexts.response.headers['x-request-id'], 'req-1');

  assert.deepEqual(primaryException(viaXhr).mechanism, { type: 'auto.http.client.xhr', handled: false });
  assert.equal(viaXhr.request.method, 'GET');
  assert.equal(viaXhr.request.url, `${ctx.site.url}/api/fail?via=[Filtered]`);
  assert.equal(viaXhr.contexts.response.status_code, 500);
  assert.ok(viaFetch.sdk.integrations.includes('HttpClient'));
});

test('without sendDefaultPii no query value of a request or a navigation is recorded', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ httpClientErrors: true });

  await ctx.page.evaluate(async () => {
    await fetch('/api/ok?email=QVALUE1%40example.com&flag&page=2#frag?x=1');
    await fetch(new Request('/api/fail?order=QVALUE2'));
    await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', new URL('/api/ok?q=QVALUE3&q=QVALUE4', location.href));
      xhr.onloadend = resolve;
      xhr.send();
    });
    history.pushState({}, '', '/orders?customer=QVALUE5#tab?x=y');
    window.Monitorio.captureMessage('after requests');
  });
  await ctx.settle();

  const envelope = ctx.sink.envelopes.find((e) => e.event.message === 'after requests');
  const event = envelope.event;
  assert.deepEqual(
    event.breadcrumbs.filter((b) => b.type === 'http').map((b) => b.data.url),
    [
      '/api/ok?email=[Filtered]&flag&page=[Filtered]#frag?x=[Filtered]',
      `${ctx.site.url}/api/fail?order=[Filtered]`,
      `${ctx.site.url}/api/ok?q=[Filtered]&q=[Filtered]`,
    ],
  );
  assert.deepEqual(crumbs(event, 'navigation').map((b) => b.data), [
    { from: '/', to: '/orders?customer=[Filtered]#tab?x=[Filtered]' },
  ]);
  const asEvent = ctx.sink.envelopes.find((e) => e.event.exception);
  assert.equal(asEvent.event.request.url, `${ctx.site.url}/api/fail?order=[Filtered]`);
  for (const { raw } of ctx.sink.envelopes) assert.doesNotMatch(raw.toString('utf8'), /QVALUE/);
});

test('with sendDefaultPii query values of requests and navigations are kept, except sensitive ones', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ httpClientErrors: true, sendDefaultPii: true });

  await ctx.page.evaluate(async () => {
    await fetch('/api/ok?page=2&access_token=SECRET1');
    await fetch('/api/fail?order=7&password=SECRET2');
    await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/api/ok?q=shoes&session=SECRET3');
      xhr.onloadend = resolve;
      xhr.send();
    });
    history.pushState({}, '', '/orders?page=2&reset_token=SECRET4');
    window.Monitorio.captureMessage('after requests');
  });
  await ctx.settle();

  const envelope = ctx.sink.envelopes.find((e) => e.event.message === 'after requests');
  const event = envelope.event;
  assert.deepEqual(
    event.breadcrumbs.filter((b) => b.type === 'http').map((b) => b.data.url),
    ['/api/ok?page=2&access_token=[Filtered]', '/api/fail?order=7&password=[Filtered]', '/api/ok?q=shoes&session=[Filtered]'],
  );
  assert.deepEqual(crumbs(event, 'navigation').map((b) => b.data), [
    { from: '/', to: '/orders?page=2&reset_token=[Filtered]' },
  ]);
  const asEvent = ctx.sink.envelopes.find((e) => e.event.exception);
  assert.equal(asEvent.event.request.url, `${ctx.site.url}/api/fail?order=7&password=[Filtered]`);
  for (const { raw } of ctx.sink.envelopes) assert.doesNotMatch(raw.toString('utf8'), /SECRET\d/);
});
