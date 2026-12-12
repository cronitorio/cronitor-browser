// `@monitorio/browser/react` with the installed react and react-dom, rendered in a real browser.
// Runs against React's production and development builds. CI repeats it for each supported
// React major (see the `react` job).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, describe, test } from 'node:test';
import { byText, primaryException, topFrame, useBrowser } from '../browser/harness.mjs';
import { MODES, REACT_MAJOR, REACT_VERSION, buildReactApps } from './build-app.mjs';

const built = await buildReactApps();
const suite = useBrowser({ mounts: { '/': built } });
after(() => fs.rmSync(built, { recursive: true, force: true }));

const BOUNDARY = 'auto.function.react.error_boundary';
const ROOT_HANDLER = 'auto.function.react.error_handler';
const HAS_ROOT_HANDLERS = REACT_MAJOR >= 19;

async function openApp(t, mode, scenario, rootOptions = 'none', sdkOptions = {}) {
  const ctx = await suite.open(t, { path: `/${mode}/`, ready: () => Boolean(window.testApp) });
  await ctx.init(sdkOptions);
  await ctx.page.evaluate(([name, options]) => window.testApp.mount(name, options), [scenario, rootOptions]);
  return ctx;
}

const calls = (ctx) => ctx.page.evaluate(() => window.testApp.state.calls);
const componentNames = (value) => (value.stacktrace?.frames || []).map((frame) => frame.function);

for (const mode of MODES) {
  // The development builds of React 16 to 18 run a failing render or effect inside a fake DOM
  // event so that the error also reaches window.onerror, and React 18 retries a failed render,
  // which throws a second Error object. The SDK does not report from that fake event, so one
  // error is one event in every build, reported by whoever gets the error from React.
  const oneEventPerError = true;
  // What React does there is seen by the page as an uncaught error, with or without the SDK.
  const reactReportsToWindow = mode === 'development' && REACT_MAJOR < 19;

  describe(`React ${REACT_VERSION}, ${mode} build`, () => {
    test('ErrorBoundary renders its fallback and reports the render error once', async (t) => {
      const ctx = await openApp(t, mode, 'fallback-element');

      await ctx.page.waitForSelector('#fallback');
      assert.equal(await ctx.page.innerHTML('#root'), '<p id="fallback">Something went wrong</p>');
      const events = await ctx.settle();

      for (const event of events) assert.equal(primaryException(event).value, 'render failed');
      if (!oneEventPerError) {
        assert.ok(events.length >= 1);
        return;
      }

      assert.equal(events.length, 1);
      const [event] = events;
      assert.equal(event.level, 'error');
      assert.deepEqual(event.contexts.react, { version: REACT_VERSION });
      assert.ok(event.sdk.integrations.includes('React'));

      // The thrown error is last: the server reads `handled`, title and culprit from it.
      assert.equal(event.exception.values.length, 2);
      const exception = primaryException(event);
      assert.equal(exception.type, 'Error');
      assert.deepEqual(exception.mechanism, { type: BOUNDARY, handled: true, exception_id: 0 });
      assert.match(topFrame(event).function, /Bomb$/);

      // The component stack travels as the cause of the error, outermost component first.
      const [components] = event.exception.values;
      assert.equal(components.type, 'React ErrorBoundary Error');
      assert.equal(components.value, 'render failed');
      assert.deepEqual(components.mechanism, {
        type: 'chained',
        handled: true,
        exception_id: 1,
        parent_id: 0,
        source: 'cause',
      });
      assert.deepEqual(componentNames(components), ['ErrorBoundary', 'Cart', 'section', 'Bomb']);

      if (!reactReportsToWindow) assert.deepEqual(ctx.pageErrors, [], 'the boundary contained the error');
    });

    test('ErrorBoundary without a fallback renders nothing and marks the event unhandled', async (t) => {
      const ctx = await openApp(t, mode, 'no-fallback');

      await ctx.page.waitForFunction(() => window.testApp.state.calls.length > 0);
      assert.equal(await ctx.page.innerHTML('#root'), '<div id="shell"></div>');
      const events = await ctx.settle();

      if (!oneEventPerError) return;
      assert.equal(events.length, 1);
      assert.deepEqual(primaryException(events[0]).mechanism, { type: BOUNDARY, handled: false, exception_id: 0 });
    });

    test('the handled prop overrides the default in both directions', async (t) => {
      const withFallback = await openApp(t, mode, 'handled-false');
      await withFallback.page.waitForSelector('#fallback');
      const unhandled = await withFallback.settle();

      const withoutFallback = await openApp(t, mode, 'handled-true');
      await withoutFallback.page.waitForFunction(() => window.testApp.state.calls.length > 0);
      const handled = await withoutFallback.settle();

      if (!oneEventPerError) return;
      assert.equal(unhandled.length, 1);
      assert.equal(primaryException(unhandled[0]).mechanism.handled, false);
      assert.equal(handled.length, 1);
      assert.equal(primaryException(handled[0]).mechanism.handled, true);
    });

    test('a fallback function gets the error, the event id and resetError; reset renders the children again', async (t) => {
      const ctx = await openApp(t, mode, 'fallback-function');

      await ctx.page.waitForSelector('#fallback');
      assert.equal(await ctx.page.textContent('#fallback-message'), 'flaky render failed');
      assert.equal(await ctx.page.textContent('#fallback-stack'), 'has stack');
      const shownId = await ctx.page.textContent('#fallback-event-id');
      assert.match(shownId, /^[0-9a-f]{32}$/);

      const events = await ctx.settle();
      assert.ok(events.some((event) => event.event_id === shownId), 'the id shown belongs to an event that was sent');
      assert.deepEqual(await calls(ctx), [{ name: 'onError', args: ['Error: flaky render failed', true, shownId] }]);
      if (oneEventPerError) {
        assert.equal(events.length, 1);
        assert.equal(primaryException(events[0]).mechanism.type, BOUNDARY);
      }

      await ctx.page.evaluate(() => {
        window.testApp.state.shouldFail = false;
      });
      await ctx.page.click('#retry');
      await ctx.page.waitForSelector('#content');
      assert.equal(await ctx.page.innerHTML('#root'), '<section class="cart"><p id="content">rendered fine</p></section>');
      assert.deepEqual((await calls(ctx))[1], { name: 'onReset', args: ['Error: flaky render failed', true, shownId] });
      assert.equal((await ctx.settle()).length, events.length, 'a reset sends nothing');
    });

    test('beforeCapture changes the scope of the boundary event only', async (t) => {
      const ctx = await openApp(t, mode, 'before-capture');

      await ctx.page.waitForSelector('#fallback');
      await ctx.page.evaluate(() => window.Monitorio.captureMessage('after the boundary'));
      const events = await ctx.settle();

      const later = byText(events.filter((event) => event.message))['after the boundary'];
      assert.equal('tags' in later, false);
      assert.equal('extra' in later, false);
      if (!oneEventPerError) return;
      const boundary = events.find((event) => event.exception);
      assert.deepEqual(boundary.tags, { boundary: 'cart' });
      assert.deepEqual(boundary.extra, { hasComponentStack: true, errorMessage: 'with beforeCapture' });
    });

    test('withErrorBoundary wraps a component in a boundary', async (t) => {
      const ctx = await openApp(t, mode, 'hoc');

      await ctx.page.waitForSelector('#fallback');
      const events = await ctx.settle();

      if (!oneEventPerError) return;
      assert.equal(events.length, 1);
      assert.equal(primaryException(events[0]).value, 'inside the HOC');
      assert.deepEqual(primaryException(events[0]).mechanism, { type: BOUNDARY, handled: true, exception_id: 0 });
      // The development build of React 16 writes "in Bomb (created by withErrorBoundary(Bomb))".
      // The parser does not read a line with brackets inside the brackets (a known gap).
      if (!(mode === 'development' && REACT_MAJOR < 17)) {
        assert.equal(componentNames(events[0].exception.values[0]).at(-1), 'Bomb');
      }
    });

    test('only the nearest boundary handles and reports an error', async (t) => {
      const ctx = await openApp(t, mode, 'nested');

      await ctx.page.waitForSelector('#fallback');
      assert.equal(await ctx.page.innerHTML('#root'), '<section class="cart"><p id="fallback">inner</p></section>');
      const events = await ctx.settle();

      assert.deepEqual(await calls(ctx), [{ name: 'inner onError', args: [] }]);
      if (!oneEventPerError) return;
      assert.equal(events.length, 1);
      assert.deepEqual(componentNames(events[0].exception.values[0]), [
        'ErrorBoundary',
        'Cart',
        'section',
        'ErrorBoundary',
        'Bomb',
      ]);
    });

    test('an error thrown in an effect is caught and reported by the boundary', async (t) => {
      const ctx = await openApp(t, mode, 'effect');

      await ctx.page.waitForSelector('#fallback');
      const events = await ctx.settle();

      for (const event of events) assert.equal(primaryException(event).value, 'effect failed');
      if (!oneEventPerError) return;
      assert.equal(events.length, 1);
      assert.deepEqual(primaryException(events[0]).mechanism, { type: BOUNDARY, handled: true, exception_id: 0 });
      assert.equal(componentNames(events[0].exception.values[0]).at(-1), 'EffectBomb');
    });

    test('an error thrown in an event handler is not caught by a boundary and is reported once, unhandled', async (t) => {
      const ctx = await openApp(t, mode, 'click-handler');

      await ctx.page.click('#click-bomb');
      await ctx.waitForPageErrors(1);
      const events = await ctx.settle();

      assert.equal(await ctx.page.locator('#fallback').count(), 0);
      assert.equal(events.length, 1);
      const exception = primaryException(events[0]);
      assert.equal(exception.value, 'click handler failed');
      assert.equal(exception.mechanism.handled, false);
      assert.match(topFrame(events[0]).function, /onClick$/);
      assert.deepEqual(events[0].contexts.react, { version: REACT_VERSION });
    });

    test('a render error with no boundary is reported once, unhandled', async (t) => {
      const ctx = await openApp(t, mode, 'no-boundary');

      await ctx.waitForPageErrors(1);
      const events = await ctx.settle();

      assert.equal(await ctx.page.innerHTML('#root'), '');
      for (const event of events) {
        assert.equal(primaryException(event).value, 'nobody catches this');
        assert.equal(primaryException(event).mechanism.handled, false);
      }
      if (oneEventPerError) assert.equal(events.length, 1);
    });

    test('captureMessage works from an effect and from an event handler', async (t) => {
      const ctx = await openApp(t, mode, 'message');

      await ctx.page.click('#report');
      const events = byText(await ctx.settle());

      assert.deepEqual(Object.keys(events).sort(), ['report clicked', 'reporter mounted']);
      assert.equal(events['reporter mounted'].level, 'info');
      assert.equal(events['report clicked'].level, 'warning');
      for (const event of Object.values(events)) {
        assert.equal('exception' in event, false);
        assert.deepEqual(event.contexts.react, { version: REACT_VERSION });
        assert.ok(event.sdk.integrations.includes('React'));
      }
      assert.deepEqual(
        events['report clicked'].breadcrumbs.filter((crumb) => crumb.category === 'ui.click').map((crumb) => crumb.message),
        ['body > div#root > button#report'],
      );
    });

    const rootHandlers = { skip: HAS_ROOT_HANDLERS ? false : 'createRoot error handlers need React 19' };

    test('reactErrorHandler on the root reports an uncaught render error with its component stack', rootHandlers, async (t) => {
      const ctx = await openApp(t, mode, 'no-boundary', 'handlers');

      await ctx.sink.waitForEvents(1);
      const events = await ctx.settle();

      assert.equal(events.length, 1);
      assert.deepEqual(primaryException(events[0]).mechanism, { type: ROOT_HANDLER, handled: false, exception_id: 0 });
      assert.deepEqual(componentNames(events[0].exception.values[0]), ['Cart', 'section', 'Bomb']);
      assert.deepEqual(events[0].contexts.react, { version: REACT_VERSION });
      assert.deepEqual(ctx.pageErrors, [], 'React hands the error to the handler instead of window.onerror');
    });

    test('reactErrorHandler with a callback marks the event handled and passes the event id on', rootHandlers, async (t) => {
      const ctx = await openApp(t, mode, 'no-boundary', 'handlers-with-callback');

      await ctx.sink.waitForEvents(1);
      const events = await ctx.settle();

      assert.equal(events.length, 1);
      assert.deepEqual(primaryException(events[0]).mechanism, { type: ROOT_HANDLER, handled: true, exception_id: 0 });
      assert.deepEqual(await calls(ctx), [
        { name: 'onUncaughtError', args: ['Error: nobody catches this', true, events[0].event_id] },
      ]);
    });

    test('root handler and boundary together report one event, and the boundary shows its id', rootHandlers, async (t) => {
      const ctx = await openApp(t, mode, 'fallback-function', 'handlers-with-callback');

      await ctx.page.waitForSelector('#fallback');
      const events = await ctx.settle();

      assert.equal(events.length, 1);
      const [event] = events;
      assert.deepEqual(primaryException(event).mechanism, { type: ROOT_HANDLER, handled: true, exception_id: 0 });
      assert.deepEqual(componentNames(event.exception.values[0]), ['ErrorBoundary', 'Cart', 'section', 'Flaky']);
      assert.equal(await ctx.page.textContent('#fallback-event-id'), event.event_id);
      assert.deepEqual(await calls(ctx), [
        { name: 'onCaughtError', args: ['Error: flaky render failed', true, event.event_id] },
        { name: 'onError', args: ['Error: flaky render failed', true, event.event_id] },
      ]);
    });

    // React calls onCaughtError before the boundary's componentDidCatch, so the root handler
    // sends the event. The boundary that caught the error still says whether it was handled.
    for (const [scenario, handlers, expected, why] of [
      ['fallback-element', 'handlers', true, 'the boundary shows a fallback'],
      ['no-fallback', 'handlers', false, 'the boundary renders nothing'],
      ['no-fallback', 'handlers-with-callback', true, 'the root handler has a callback'],
      ['handled-false', 'handlers-with-callback', false, 'the handled prop of the boundary says so'],
      ['handled-true', 'handlers', true, 'the handled prop of the boundary says so'],
    ]) {
      test(`root handler and boundary together: ${scenario} with ${handlers} is handled: ${expected}`, rootHandlers, async (t) => {
        const ctx = await openApp(t, mode, scenario, handlers);

        await ctx.sink.waitForEvents(1);
        const events = await ctx.settle();

        assert.equal(events.length, 1);
        assert.deepEqual(primaryException(events[0]).mechanism, { type: ROOT_HANDLER, handled: expected, exception_id: 0 }, why);
      });
    }

    test('root handler and boundary together report one event with dedupe: false too', rootHandlers, async (t) => {
      const ctx = await openApp(t, mode, 'fallback-function', 'handlers-with-callback', { dedupe: false });

      await ctx.page.waitForSelector('#fallback');
      const events = await ctx.settle();

      assert.equal(events.length, 1);
      assert.equal(primaryException(events[0]).mechanism.type, ROOT_HANDLER);
      assert.equal(await ctx.page.textContent('#fallback-event-id'), events[0].event_id);
    });
  });
}
