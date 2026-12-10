// Application code for the test page. A classic script with named functions, so stack frames
// have a real file name and function names that the tests can look for.
(function () {
  'use strict';

  // Taken before the SDK wraps timers, so `run()` below is a task the SDK has not instrumented.
  var nativeSetTimeout = window.setTimeout.bind(window);

  class CheckoutError extends Error {
    constructor(message) {
      super(message);
      this.name = 'CheckoutError';
    }
  }

  function throwError(message) {
    throw new Error(message);
  }

  function throwCheckoutError(message) {
    throw new CheckoutError(message);
  }

  function throwTypeError() {
    const account = null;
    return account.balance;
  }

  function throwWithCause(message, causeMessage) {
    try {
      throwError(causeMessage);
    } catch (cause) {
      throw new Error(message, { cause });
    }
  }

  function makeError(message) {
    return new Error(message);
  }

  function rejectWith(reason) {
    Promise.reject(reason);
  }

  function rejectWithError(message) {
    Promise.reject(makeError(message));
  }

  // Callbacks handed to browser APIs. They are named, and live in this file, so the tests can
  // find them in a stack trace.
  function scheduleTimeout(thrower) {
    return window.setTimeout(function onTimeout() { thrower(); }, 0);
  }

  function scheduleInterval(thrower) {
    var id = window.setInterval(function onInterval() {
      window.clearInterval(id);
      thrower();
    }, 1);
    return id;
  }

  function scheduleFrame(thrower) {
    return window.requestAnimationFrame(function onFrame() { thrower(); });
  }

  function listen(target, type, thrower) {
    target.addEventListener(type, function onEvent() { thrower(); });
  }

  function requestThenThrow(url, thrower) {
    var xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.onload = function onLoad() { thrower(); };
    xhr.send();
  }

  // Resolves once the browser dispatched `type` on window, after the SDK's own listener ran.
  function nextWindowEvent(type) {
    return new Promise(function (resolve) {
      window.addEventListener(type, function () { resolve(); }, { once: true });
    });
  }

  // Runs `code` as an inline classic script in a task of its own. An exception thrown by it is
  // a plain uncaught error: it reaches `window.onerror` only, with no test-driver frames.
  function run(code) {
    nativeSetTimeout(function () {
      var script = document.createElement('script');
      script.textContent = code;
      document.head.appendChild(script);
      script.remove();
    }, 0);
  }

  window.app = {
    run: run,
    CheckoutError: CheckoutError,
    throwError: throwError,
    throwCheckoutError: throwCheckoutError,
    throwTypeError: throwTypeError,
    throwWithCause: throwWithCause,
    makeError: makeError,
    rejectWith: rejectWith,
    rejectWithError: rejectWithError,
    scheduleTimeout: scheduleTimeout,
    scheduleInterval: scheduleInterval,
    scheduleFrame: scheduleFrame,
    listen: listen,
    requestThenThrow: requestThenThrow,
    nextWindowEvent: nextWindowEvent,
  };
})();
