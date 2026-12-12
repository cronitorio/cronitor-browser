// The browser APIs the SDK wraps must keep behaving as the application expects, and must be
// handed back when the SDK is closed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INGEST_KEY, primaryException, useBrowser } from './harness.mjs';

const suite = useBrowser({
  routes: {
    '/api/ok': (req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    },
  },
});

test('timers keep their arguments, their ids and clearTimeout', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const result = await ctx.page.evaluate(
    () =>
      new Promise((resolve) => {
        const log = [];
        const cancelled = setTimeout(() => log.push('cancelled timer ran'), 0);
        clearTimeout(cancelled);
        let ticks = 0;
        const interval = setInterval(
          (label) => {
            ticks += 1;
            log.push(`${label} ${ticks}`);
            if (ticks === 2) clearInterval(interval);
          },
          1,
          'tick',
        );
        setTimeout(
          (a, b) => {
            log.push(`args ${a} ${b}`);
            requestAnimationFrame((time) => {
              log.push(`frame ${typeof time}`);
              setTimeout(() => resolve({ log, idType: typeof cancelled }), 20);
            });
          },
          5,
          'x',
          'y',
        );
      }),
  );

  assert.equal(result.idType, 'number');
  assert.deepEqual(result.log.sort(), ['args x y', 'frame number', 'tick 1', 'tick 2']);
  assert.deepEqual(await ctx.settle(), []);
});

test('event listeners keep this, the event, options and handleEvent objects', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const log = await ctx.page.evaluate(() => {
    const out = [];
    const button = document.getElementById('save');
    button.addEventListener('click', function (event) {
      out.push(`function: this=${this.id} type=${event.type}`);
    });
    button.addEventListener('click', {
      name: 'object listener',
      handleEvent(event) {
        out.push(`${this.name}: type=${event.type}`);
      },
    });
    button.addEventListener('click', () => out.push('once'), { once: true });
    const twice = () => out.push('added twice, runs once');
    button.addEventListener('click', twice);
    button.addEventListener('click', twice);
    document.body.addEventListener('click', () => out.push('capture phase'), true);
    button.click();
    button.click();
    return out;
  });

  assert.deepEqual(log, [
    'capture phase',
    'function: this=save type=click',
    'object listener: type=click',
    'once',
    'added twice, runs once',
    'capture phase',
    'function: this=save type=click',
    'object listener: type=click',
    'added twice, runs once',
  ]);
});

test('removeEventListener removes listeners added before init, after init and across re-init', async (t) => {
  const ctx = await suite.open(t);

  await ctx.page.evaluate(() => {
    window.calls = [];
    window.button = document.getElementById('save');
    window.listeners = {};
    for (const name of ['beforeInit', 'afterInit', 'acrossReinit', 'afterClose', 'kept']) {
      window.listeners[name] = () => window.calls.push(name);
    }
    window.button.addEventListener('click', window.listeners.beforeInit);
  });
  await ctx.init();
  await ctx.page.evaluate(() => {
    const { button, listeners } = window;
    button.addEventListener('click', listeners.afterInit);
    button.addEventListener('click', listeners.acrossReinit);
    button.addEventListener('click', listeners.afterClose);
    button.addEventListener('click', listeners.kept);
    button.removeEventListener('click', listeners.beforeInit);
    button.removeEventListener('click', listeners.afterInit);
  });
  await ctx.init();
  await ctx.page.evaluate(() => {
    window.button.removeEventListener('click', window.listeners.acrossReinit);
  });
  await ctx.page.evaluate(() => window.Monitorio.close());
  const calls = await ctx.page.evaluate(() => {
    window.button.removeEventListener('click', window.listeners.afterClose);
    window.button.click();
    return window.calls;
  });

  assert.deepEqual(calls, ['kept']);
});

// The DOM registers a listener once for one type and one capture flag, however often it is added.
test('a listener that is added again is called once: before and after init(), and after a second init()', async (t) => {
  const ctx = await suite.open(t);

  await ctx.page.evaluate(() => {
    window.calls = [];
    window.button = document.getElementById('save');
    window.listeners = {};
    for (const name of ['beforeAndAfterInit', 'underBothInits', 'bothPhases', 'throws']) {
      window.listeners[name] = () => window.calls.push(name);
    }
    window.listeners.throws = () => {
      window.calls.push('throws');
      throw new Error('listener added twice');
    };
    window.button.addEventListener('click', window.listeners.beforeAndAfterInit);
    window.button.addEventListener('click', window.listeners.bothPhases, true);
    window.button.addEventListener('click', window.listeners.throws);
  });
  await ctx.init();
  await ctx.page.evaluate(() => {
    const { button, listeners } = window;
    button.addEventListener('click', listeners.beforeAndAfterInit);
    button.addEventListener('click', listeners.underBothInits);
    // The other phase is a registration of its own.
    button.addEventListener('click', listeners.bothPhases, { capture: false });
    button.addEventListener('click', listeners.throws);
  });
  await ctx.init();
  const calls = await ctx.page.evaluate(() => {
    const { button, listeners } = window;
    button.addEventListener('click', listeners.beforeAndAfterInit);
    button.addEventListener('click', listeners.underBothInits);
    button.addEventListener('click', listeners.bothPhases, { capture: true });
    button.addEventListener('click', listeners.throws);
    button.click();
    return window.calls.splice(0).sort();
  });
  assert.deepEqual(calls, ['beforeAndAfterInit', 'bothPhases', 'bothPhases', 'throws', 'underBothInits']);

  // One call, so one event, and it is reported as the error of a listener.
  const events = await ctx.settle();
  assert.equal(events.length, 1);
  assert.equal(primaryException(events[0]).value, 'listener added twice');
  assert.equal(primaryException(events[0]).mechanism.type, 'auto.browser.browserapierrors.addEventListener');

  const callsAfterRemoval = await ctx.page.evaluate(() => {
    const { button, listeners } = window;
    for (const listener of Object.values(listeners)) button.removeEventListener('click', listener);
    button.removeEventListener('click', listeners.bothPhases, true);
    button.click();
    return window.calls;
  });
  assert.deepEqual(callsAfterRemoval, []);
});

// The development builds of React 16 to 18 run render functions inside a listener for an event
// of their own. React takes the error from there and gives it to an error boundary, or throws it
// again. `test:react` shows the result with those versions; this is the rule on its own.
test('an error in the listener React uses in development is reported by who gets it from React, once', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const seenByReact = await ctx.page.evaluate(() => {
    window.renderError = new Error('render failed in a development build');
    const node = document.createElement('react');
    const event = document.createEvent('Event');
    let seen = null;
    const onWindowError = (errorEvent) => {
      seen = errorEvent.error;
    };
    const callCallback = () => {
      throw window.renderError;
    };
    window.addEventListener('error', onWindowError);
    node.addEventListener('react-invokeguardedcallback', callCallback, false);
    event.initEvent('react-invokeguardedcallback', false, false);
    node.dispatchEvent(event);
    node.removeEventListener('react-invokeguardedcallback', callCallback, false);
    window.removeEventListener('error', onWindowError);
    return seen === window.renderError;
  });
  assert.equal(seenByReact, true);
  await ctx.waitForPageErrors(1);
  assert.deepEqual(await ctx.settle(), [], 'nothing is reported from the listener or from window.onerror');

  // What an error boundary does next: the error is not marked as reported.
  await ctx.page.evaluate(() => window.Monitorio.captureException(window.renderError));
  const events = await ctx.settle();
  assert.equal(events.length, 1);
  assert.equal(primaryException(events[0]).value, 'render failed in a development build');
  assert.equal(primaryException(events[0]).mechanism.handled, true);
});

test('fetch and XMLHttpRequest give the application the same results as before', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const result = await ctx.page.evaluate(async () => {
    const response = await fetch('/api/ok', { headers: { 'X-Test': '1' } });
    const xhr = await new Promise((resolve) => {
      const request = new XMLHttpRequest();
      request.open('GET', '/api/ok');
      request.responseType = 'json';
      request.onreadystatechange = function () {
        if (this.readyState === 4) resolve({ sameThis: this === request, body: this.response, status: this.status });
      };
      request.send();
    });
    const controller = new AbortController();
    controller.abort();
    const aborted = await fetch('/api/ok', { signal: controller.signal }).catch((error) => error.name);
    return { isResponse: response instanceof Response, status: response.status, body: await response.json(), xhr, aborted };
  });

  assert.deepEqual(result, {
    isResponse: true,
    status: 200,
    body: { ok: true },
    xhr: { sameThis: true, body: { ok: true }, status: 200 },
    aborted: 'AbortError',
  });
});

const SNAPSHOT = `({
  fetch: window.fetch,
  setTimeout: window.setTimeout,
  setInterval: window.setInterval,
  requestAnimationFrame: window.requestAnimationFrame,
  addEventListener: EventTarget.prototype.addEventListener,
  xhrOpen: XMLHttpRequest.prototype.open,
  xhrSend: XMLHttpRequest.prototype.send,
  pushState: history.pushState,
  replaceState: history.replaceState,
  consoleDebug: console.debug,
  consoleInfo: console.info,
  consoleLog: console.log,
  consoleWarn: console.warn,
  consoleError: console.error,
})`;

test('close() hands every wrapped browser API back', async (t) => {
  const ctx = await suite.open(t);
  await ctx.page.evaluate((snapshot) => {
    window.natives = (0, eval)(snapshot);
  }, SNAPSHOT);
  await ctx.init();

  const result = await ctx.page.evaluate(async (snapshot) => {
    const compare = () => {
      const current = (0, eval)(snapshot);
      return Object.keys(current).filter((name) => current[name] !== window.natives[name]);
    };
    const whileActive = compare();
    await window.Monitorio.close();
    return { whileActive, afterClose: compare() };
  }, SNAPSHOT);

  assert.deepEqual(result.whileActive.sort(), [
    'addEventListener',
    'consoleDebug',
    'consoleError',
    'consoleInfo',
    'consoleLog',
    'consoleWarn',
    'fetch',
    'pushState',
    'replaceState',
    'requestAnimationFrame',
    'setInterval',
    'setTimeout',
    'xhrOpen',
    'xhrSend',
  ]);
  assert.deepEqual(result.afterClose, []);
});

test('close() leaves a wrapper alone that the application installed on top', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init();

  const result = await ctx.page.evaluate(async () => {
    const sdkFetch = window.fetch;
    const calls = [];
    const appFetch = function appFetch(input, init) {
      calls.push(String(input));
      return sdkFetch.call(window, input, init);
    };
    window.fetch = appFetch;
    await window.Monitorio.close();
    const response = await fetch('/api/ok');
    return { stillAppFetch: window.fetch === appFetch, status: response.status, calls };
  });

  assert.deepEqual(result, { stillAppFetch: true, status: 200, calls: ['/api/ok'] });
});

test('a callback registered before close() still runs after it, and its error is not sent', async (t) => {
  const ctx = await suite.open(t);
  await ctx.page.evaluate((sinkUrl) => {
    window.sends = 0;
    const nativeFetch = window.fetch;
    window.fetch = function countingFetch(input, init) {
      if (String(input).startsWith(sinkUrl)) window.sends += 1;
      return nativeFetch.call(this, input, init);
    };
  }, ctx.sink.url);
  await ctx.init();

  await ctx.page.evaluate(async () => {
    window.clicks = 0;
    document.getElementById('save').addEventListener('click', function onSave() {
      window.clicks += 1;
      window.app.throwError('thrown after close');
    });
    await window.Monitorio.close();
  });
  await ctx.page.click('#save');
  await ctx.waitForPageErrors(1);

  assert.deepEqual(await ctx.page.evaluate(() => [window.clicks, window.sends]), [1, 0]);
  assert.equal(ctx.pageErrors[0].message, 'thrown after close');
});

test('a listener registered under an earlier init() still reports its errors', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ environment: 'first' });
  await ctx.page.evaluate(() => {
    window.app.listen(document.getElementById('save'), 'click', () => window.app.throwError('old listener'));
  });
  await ctx.init({ environment: 'second' });

  await ctx.page.click('#save');
  await ctx.waitForPageErrors(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  assert.equal(primaryException(events[0]).value, 'old listener');
  assert.equal(events[0].environment, 'second');
  assert.equal(primaryException(events[0]).mechanism.handled, false);
});

test('a timer started under an earlier init() still reports its error', async (t) => {
  const ctx = await suite.open(t);
  await ctx.init({ environment: 'first' });

  await ctx.page.evaluate(
    ([ingestKey, ingestUrl]) => {
      window.app.scheduleTimeout(() => window.app.throwError('old timer'));
      window.Monitorio.init({ ingestKey, ingestUrl, environment: 'second' });
    },
    [INGEST_KEY, ctx.sink.url],
  );
  await ctx.waitForPageErrors(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  assert.equal(primaryException(events[0]).value, 'old timer');
  assert.equal(events[0].environment, 'second');
});
