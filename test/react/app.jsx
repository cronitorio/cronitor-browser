// A small React application for the browser tests. It is bundled with esbuild the way an
// application would be: `@monitorio/browser/react` from dist/, plus the installed react and
// react-dom. The tests pick a scenario with `testApp.mount(name)`.
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import * as Monitorio from '@monitorio/browser/react';

const { ErrorBoundary, withErrorBoundary, reactErrorHandler } = Monitorio;

const state = {
  // What the boundary callbacks were called with.
  calls: [],
  // Read by <Flaky>: lets a test make the next render succeed.
  shouldFail: true,
  root: null,
};

function record(name, ...args) {
  state.calls.push({
    name,
    args: args.map((arg) => (arg instanceof Error ? `Error: ${arg.message}` : arg)),
  });
}

function Bomb({ message }) {
  throw new Error(message);
}

function Flaky() {
  if (state.shouldFail) throw new Error('flaky render failed');
  return <p id="content">rendered fine</p>;
}

function Cart({ children }) {
  return <section className="cart">{children}</section>;
}

function EffectBomb() {
  React.useEffect(() => {
    throw new Error('effect failed');
  }, []);
  return <p id="content">before the effect</p>;
}

function ClickBomb() {
  function onClick() {
    throw new Error('click handler failed');
  }
  return (
    <button id="click-bomb" type="button" onClick={onClick}>
      Throw
    </button>
  );
}

function Reporter() {
  React.useEffect(() => {
    Monitorio.captureMessage('reporter mounted', 'info');
  }, []);
  return (
    <button id="report" type="button" onClick={() => Monitorio.captureMessage('report clicked', 'warning')}>
      Report
    </button>
  );
}

function Fallback({ error, componentStack, eventId, resetError }) {
  return (
    <div id="fallback">
      <p id="fallback-message">{String(error && error.message)}</p>
      <p id="fallback-event-id">{String(eventId)}</p>
      <p id="fallback-stack">{componentStack ? 'has stack' : 'no stack'}</p>
      <button id="retry" type="button" onClick={resetError}>
        Retry
      </button>
    </div>
  );
}

const fallbackElement = <p id="fallback">Something went wrong</p>;
const WrappedBomb = withErrorBoundary(Bomb, { fallback: fallbackElement });

const scenarios = {
  'fallback-element': () => (
    <ErrorBoundary fallback={fallbackElement}>
      <Cart>
        <Bomb message="render failed" />
      </Cart>
    </ErrorBoundary>
  ),
  'fallback-function': () => (
    <ErrorBoundary
      fallback={(props) => <Fallback {...props} />}
      onError={(error, componentStack, eventId) => record('onError', error, Boolean(componentStack), eventId)}
      onReset={(error, componentStack, eventId) => record('onReset', error, Boolean(componentStack), eventId)}
    >
      <Cart>
        <Flaky />
      </Cart>
    </ErrorBoundary>
  ),
  'no-fallback': () => (
    <div id="shell">
      <ErrorBoundary onError={() => record('onError')}>
        <Bomb message="no fallback" />
      </ErrorBoundary>
    </div>
  ),
  'handled-false': () => (
    <ErrorBoundary handled={false} fallback={fallbackElement}>
      <Bomb message="marked unhandled" />
    </ErrorBoundary>
  ),
  'handled-true': () => (
    <div id="shell">
      <ErrorBoundary handled onError={() => record('onError')}>
        <Bomb message="marked handled" />
      </ErrorBoundary>
    </div>
  ),
  'before-capture': () => (
    <ErrorBoundary
      fallback={fallbackElement}
      beforeCapture={(scope, error, componentStack) => {
        scope.setTag('boundary', 'cart');
        scope.setExtra('hasComponentStack', Boolean(componentStack));
        scope.setExtra('errorMessage', error.message);
      }}
    >
      <Bomb message="with beforeCapture" />
    </ErrorBoundary>
  ),
  hoc: () => <WrappedBomb message="inside the HOC" />,
  nested: () => (
    <ErrorBoundary fallback={<p id="outer-fallback">outer</p>} onError={() => record('outer onError')}>
      <Cart>
        <ErrorBoundary fallback={<p id="fallback">inner</p>} onError={() => record('inner onError')}>
          <Bomb message="caught by the inner boundary" />
        </ErrorBoundary>
      </Cart>
    </ErrorBoundary>
  ),
  effect: () => (
    <ErrorBoundary fallback={fallbackElement}>
      <EffectBomb />
    </ErrorBoundary>
  ),
  'click-handler': () => (
    <ErrorBoundary fallback={fallbackElement}>
      <ClickBomb />
    </ErrorBoundary>
  ),
  message: () => <Reporter />,
  'no-boundary': () => (
    <Cart>
      <Bomb message="nobody catches this" />
    </Cart>
  ),
};

// React 19 root options. Earlier versions ignore them.
const rootOptions = {
  none: () => undefined,
  handlers: () => ({
    onCaughtError: reactErrorHandler(),
    onUncaughtError: reactErrorHandler(),
  }),
  'handlers-with-callback': () => ({
    onCaughtError: reactErrorHandler((error, errorInfo, eventId) =>
      record('onCaughtError', error, Boolean(errorInfo.componentStack), eventId),
    ),
    onUncaughtError: reactErrorHandler((error, errorInfo, eventId) =>
      record('onUncaughtError', error, Boolean(errorInfo.componentStack), eventId),
    ),
  }),
};

// Taken before the SDK wraps timers. Before React 18 an uncaught render error is thrown out of
// render() itself, so the tests mount from a task of the page, not from the test driver's call.
const nativeSetTimeout = window.setTimeout.bind(window);

function mount(scenario, options = 'none') {
  nativeSetTimeout(() => {
    const container = document.getElementById('root');
    state.root = createRoot(container, rootOptions[options]());
    state.root.render(scenarios[scenario]());
  }, 0);
}

window.Monitorio = Monitorio;
window.testApp = { state, mount, reactVersion: React.version };
