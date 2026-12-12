import type { EventHint, Mechanism } from './types.js';
import { isErrorLike, jsonSafe, safeString } from './serialize.js';

export interface HandlerHooks {
  captureException: (err: unknown, hint?: EventHint) => string | null;
  wasCaptured: (err: unknown) => boolean;
  markCaptured: (err: unknown) => void;
  onPageHide: () => void;
  onPageShow: () => void;
}

const XHR_PROPS = ['onreadystatechange', 'onload', 'onerror', 'onprogress'] as const;
const EVENT_TARGET_STATE_KEY = Symbol.for('monitorio.browser.eventTargetState');
const OWN_ADD_MARKER = Symbol.for('monitorio.browser.wrappedAdd');
const OWN_REMOVE_MARKER = Symbol.for('monitorio.browser.removeShim');

interface EventTargetPatchState {
  nativeAdd: typeof EventTarget.prototype.addEventListener;
  nativeRemove: typeof EventTarget.prototype.removeEventListener;
  allWrappers: WeakMap<Function, Set<Function>>;
  wrappedFlag: WeakSet<Function>;
}

function unwrapMarked<T extends Function>(fn: T, marker: symbol): T {
  let cur: unknown = fn;
  const seen = new Set<unknown>();
  while (typeof cur === 'function' && !seen.has(cur)) {
    seen.add(cur);
    const next = (cur as unknown as Record<symbol, unknown>)[marker];
    if (typeof next === 'function') {
      cur = next;
    } else {
      break;
    }
  }
  return cur as T;
}

function getEventTargetState(): EventTargetPatchState | null {
  if (typeof EventTarget === 'undefined' || !EventTarget.prototype) return null;
  const g = globalThis as Record<symbol, EventTargetPatchState | undefined>;
  if (!g[EVENT_TARGET_STATE_KEY]) {
    g[EVENT_TARGET_STATE_KEY] = {
      nativeAdd: unwrapMarked(EventTarget.prototype.addEventListener, OWN_ADD_MARKER),
      nativeRemove: unwrapMarked(EventTarget.prototype.removeEventListener, OWN_REMOVE_MARKER),
      allWrappers: new WeakMap<Function, Set<Function>>(),
      wrappedFlag: new WeakSet<Function>(),
    };
  }
  return g[EVENT_TARGET_STATE_KEY]!;
}

export function installHandlers(hooks: HandlerHooks): {
  teardown: () => void;
  nativeAddEventListener?: typeof EventTarget.prototype.addEventListener;
  nativeRemoveEventListener?: typeof EventTarget.prototype.removeEventListener;
} {
  const cleanups: Array<() => void> = [];
  const wrappedListeners = new WeakMap<Function, Function>();
  // False after teardown. Callbacks wrapped by this installation can outlive it.
  let installed = true;

  const etState = getEventTargetState();
  const wrappedFlag = etState ? etState.wrappedFlag : new WeakSet<Function>();
  const nativeAddEventListener = etState?.nativeAdd;
  const nativeRemoveEventListener = etState?.nativeRemove;
  const rawSetTimeout = typeof globalThis.setTimeout === 'function' ? globalThis.setTimeout : undefined;

  const ignoredErrors: Array<{ value: unknown }> = [];
  function ignoreNextOnError(err: unknown): void {
    const entry = { value: err };
    ignoredErrors.push(entry);
    if (rawSetTimeout) {
      rawSetTimeout.call(
        globalThis,
        () => {
          const idx = ignoredErrors.indexOf(entry);
          if (idx >= 0) ignoredErrors.splice(idx, 1);
        },
        0,
      );
    } else {
      ignoredErrors.length = 0;
    }
  }

  function consumeIgnoredError(errEv: ErrorEvent): boolean {
    if (ignoredErrors.length === 0) return false;
    const rawErr = errEv.error;
    for (let i = 0; i < ignoredErrors.length; i++) {
      const candidate = ignoredErrors[i].value;
      if (
        Object.is(candidate, rawErr) ||
        (candidate === undefined && rawErr === null && errEv.message === 'Uncaught undefined')
      ) {
        ignoredErrors.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  /** Wraps a callback. Without a mechanism its error is not reported from here. */
  function wrapCallback<T extends Function>(fn: T, mechanism: Mechanism | null): T {
    if (typeof fn !== 'function' || wrappedFlag.has(fn)) return fn;
    const wrapped = {
      __monitorio_wrap__(this: unknown, ...args: unknown[]) {
        try {
          return fn.apply(this, args);
        } catch (err) {
          // After teardown the client behind `hooks` is closed. Marking the error as captured
          // here would hide it from the handlers of a later init().
          if (!installed) throw err;
          ignoreNextOnError(err);
          if (mechanism && !hooks.wasCaptured(err)) {
            hooks.markCaptured(err);
            hooks.captureException(err, {
              mechanism,
              extra: { arguments: jsonSafe(args, 3, 10) },
            });
          }
          throw err;
        }
      },
    }.__monitorio_wrap__ as unknown as T;
    wrappedFlag.add(wrapped);
    return wrapped;
  }

  if (typeof window !== 'undefined' && nativeAddEventListener && nativeRemoveEventListener) {
    const onError = (ev: Event) => {
      try {
        const errEv = ev as ErrorEvent;
        // Ignore resource loading errors that carry neither error nor message.
        if (!errEv.error && !errEv.message) return;
        if (consumeIgnoredError(errEv)) return;
        const rawErr = errEv.error;
        if (rawErr && hooks.wasCaptured(rawErr)) return;

        // The place the browser names, as an Error. A thrown value without a stack of its
        // own (a string, a number, null) takes its one frame from here.
        const synthetic = new Error(errEv.message || 'Unknown error');
        // The stack of an Error created here describes this handler, not the failure.
        synthetic.stack = '';
        if (errEv.filename) {
          const line = errEv.lineno || 0;
          const col = errEv.colno || 0;
          synthetic.stack = `${synthetic.name}: ${synthetic.message}\n    at ${errEv.filename}:${line}:${col}`;
        }

        if (rawErr !== undefined && rawErr !== null) {
          hooks.markCaptured(rawErr);
          hooks.captureException(rawErr, {
            mechanism: { type: 'auto.browser.global_handlers.onerror', handled: false },
            syntheticException: synthetic,
          });
          return;
        }

        // Fallback when only message/filename/lineno/colno are available (e.g. Script error).
        hooks.captureException(synthetic, {
          mechanism: { type: 'auto.browser.global_handlers.onerror', handled: false, synthetic: true },
        });
      } catch {
        // never throw into host
      }
    };
    nativeAddEventListener.call(window, 'error', onError);
    cleanups.push(() => nativeRemoveEventListener.call(window, 'error', onError));

    const onRejection = (ev: Event) => {
      try {
        const rejEv = ev as PromiseRejectionEvent;
        const reason = rejEv.reason;
        if (reason && hooks.wasCaptured(reason)) return;
        if (reason && typeof reason === 'object') hooks.markCaptured(reason);

        if (isErrorLike(reason)) {
          hooks.captureException(reason, {
            mechanism: { type: 'auto.browser.global_handlers.onunhandledrejection', handled: false },
          });
        } else {
          const serialized = jsonSafe(reason, 4, 50);
          let value: string;
          if (reason !== null && typeof reason === 'object' && !Array.isArray(reason)) {
            const keys = Object.keys(reason as Record<string, unknown>).sort();
            value =
              keys.length > 0
                ? `Object captured as promise rejection with keys: ${keys.join(', ')}`
                : 'Non-Error promise rejection captured with value: {}';
          } else {
            value = `Non-Error promise rejection captured with value: ${safeString(reason)}`;
          }
          const synthetic = new Error(value);
          synthetic.name = 'UnhandledRejection';
          synthetic.stack = '';
          hooks.captureException(synthetic, {
            originalException: reason,
            mechanism: {
              type: 'auto.browser.global_handlers.onunhandledrejection',
              handled: false,
              synthetic: true,
            },
            extra: { __serialized__: serialized },
          });
        }
      } catch {
        // never throw into host
      }
    };
    nativeAddEventListener.call(window, 'unhandledrejection', onRejection);
    cleanups.push(() => nativeRemoveEventListener.call(window, 'unhandledrejection', onRejection));

    for (const [type, hook] of [
      ['pagehide', hooks.onPageHide],
      ['pageshow', hooks.onPageShow],
    ] as const) {
      const listener = () => {
        try {
          hook();
        } catch {
          // ignore
        }
      };
      nativeAddEventListener.call(window, type, listener);
      cleanups.push(() => nativeRemoveEventListener.call(window, type, listener));
    }
  }

  if (typeof globalThis.setTimeout === 'function') {
    const origSetTimeout = globalThis.setTimeout;
    const wrappedSetTimeout = function (
      this: unknown,
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) {
      const fn =
        typeof handler === 'function'
          ? wrapCallback(handler, { type: 'auto.browser.browserapierrors.setTimeout', handled: false })
          : handler;
      return (origSetTimeout as (...a: unknown[]) => unknown).apply(this, [fn, timeout, ...args]);
    };
    globalThis.setTimeout = wrappedSetTimeout as typeof setTimeout;
    cleanups.push(() => {
      if (globalThis.setTimeout === wrappedSetTimeout) globalThis.setTimeout = origSetTimeout;
    });
  }

  if (typeof globalThis.setInterval === 'function') {
    const origSetInterval = globalThis.setInterval;
    const wrappedSetInterval = function (
      this: unknown,
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) {
      const fn =
        typeof handler === 'function'
          ? wrapCallback(handler, { type: 'auto.browser.browserapierrors.setInterval', handled: false })
          : handler;
      return (origSetInterval as (...a: unknown[]) => unknown).apply(this, [fn, timeout, ...args]);
    };
    globalThis.setInterval = wrappedSetInterval as typeof setInterval;
    cleanups.push(() => {
      if (globalThis.setInterval === wrappedSetInterval) globalThis.setInterval = origSetInterval;
    });
  }

  if (typeof globalThis.requestAnimationFrame === 'function') {
    const origRaf = globalThis.requestAnimationFrame;
    const wrappedRaf = function (this: unknown, callback: FrameRequestCallback) {
      const fn =
        typeof callback === 'function'
          ? wrapCallback(callback, {
              type: 'auto.browser.browserapierrors.requestAnimationFrame',
              handled: false,
            })
          : callback;
      return origRaf.call(this, fn);
    };
    globalThis.requestAnimationFrame = wrappedRaf;
    cleanups.push(() => {
      if (globalThis.requestAnimationFrame === wrappedRaf) globalThis.requestAnimationFrame = origRaf;
    });
  }

  if (etState && nativeAddEventListener && nativeRemoveEventListener) {
    const delegateAdd = unwrapMarked(EventTarget.prototype.addEventListener, OWN_ADD_MARKER);
    let active = true;
    const wrappedAdd = function (
      this: EventTarget,
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (active && typeof listener === 'function' && !wrappedFlag.has(listener)) {
        let wrapped = wrappedListeners.get(listener);
        let set = etState.allWrappers.get(listener);
        if (!wrapped) {
          // The development builds of React 16 to 18 call render functions and event
          // handlers inside a listener for an event of their own, so that a debugger can
          // pause on the error. React then gives the error to an error boundary or throws
          // it again, and it is reported from there: not here, and not from the `error`
          // event that the browser fires for this listener.
          wrapped = wrapCallback(
            listener,
            type === 'react-invokeguardedcallback'
              ? null
              : {
                  type: 'auto.browser.browserapierrors.addEventListener',
                  handled: false,
                  data: { event: type, handler: listener.name || '<anonymous>' },
                },
          );
          wrappedListeners.set(listener, wrapped);
          if (!set) {
            set = new Set<Function>();
            etState.allWrappers.set(listener, set);
          }
          set.add(wrapped);
        }
        // The DOM registers a listener once for one type and one capture flag. The listener
        // may be registered already, as itself (before init()) or through the wrapper of an
        // earlier init(). The browser cannot know that these are the same listener, so
        // this registration replaces the earlier one.
        try {
          nativeRemoveEventListener.call(this, type, listener, options);
          for (const other of set || []) {
            if (other !== wrapped) nativeRemoveEventListener.call(this, type, other as EventListener, options);
          }
        } catch {
          // not an EventTarget: the call below throws what the application expects
        }
        return delegateAdd.call(this, type, wrapped as EventListener, options);
      }
      return delegateAdd.call(this, type, listener, options);
    } as typeof EventTarget.prototype.addEventListener;
    (wrappedAdd as unknown as Record<symbol, unknown>)[OWN_ADD_MARKER] = delegateAdd;

    EventTarget.prototype.addEventListener = wrappedAdd;

    const currentRemove = EventTarget.prototype.removeEventListener;
    if (typeof (currentRemove as unknown as Record<symbol, unknown>)[OWN_REMOVE_MARKER] !== 'function') {
      const delegateRemove = currentRemove;
      const removeShim = function (
        this: EventTarget,
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | EventListenerOptions,
      ) {
        if (typeof listener === 'function') {
          const wrappers = etState.allWrappers.get(listener);
          if (wrappers) {
            for (const w of wrappers) {
              delegateRemove.call(this, type, w as EventListener, options);
            }
          }
        }
        return delegateRemove.call(this, type, listener, options);
      } as typeof EventTarget.prototype.removeEventListener;
      (removeShim as unknown as Record<symbol, unknown>)[OWN_REMOVE_MARKER] = delegateRemove;
      EventTarget.prototype.removeEventListener = removeShim;
    }

    cleanups.push(() => {
      active = false;
      if (EventTarget.prototype.addEventListener === wrappedAdd) {
        EventTarget.prototype.addEventListener = delegateAdd;
      }
    });
  }

  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
    const origSend = XMLHttpRequest.prototype.send;
    const wrappedSend = function (this: XMLHttpRequest, ...args: unknown[]) {
      for (const prop of XHR_PROPS) {
        const handler = this[prop];
        if (typeof handler === 'function' && !wrappedFlag.has(handler)) {
          try {
            (this as unknown as Record<string, unknown>)[prop] = wrapCallback(handler, {
              type: `auto.browser.browserapierrors.xhr.${prop}`,
              handled: false,
              data: { handler: handler.name || '<anonymous>' },
            });
          } catch {
            // ignore non-writable properties
          }
        }
      }
      return (origSend as (...a: unknown[]) => void).apply(this, args);
    };
    XMLHttpRequest.prototype.send = wrappedSend as typeof XMLHttpRequest.prototype.send;
    cleanups.push(() => {
      if (XMLHttpRequest.prototype.send === wrappedSend) XMLHttpRequest.prototype.send = origSend;
    });
  }

  return {
    nativeAddEventListener,
    nativeRemoveEventListener,
    teardown: () => {
      installed = false;
      for (let i = cleanups.length - 1; i >= 0; i--) {
        try {
          cleanups[i]();
        } catch {
          // ignore
        }
      }
    },
  };
}
