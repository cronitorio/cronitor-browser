import type { Breadcrumb, BreadcrumbHint, EventHint, SeverityLevel } from './types.js';
import { jsonSafe, nowSeconds, safeString } from './serialize.js';
import { parseStack } from './stack.js';
import { filterUrlQuery } from './context.js';

export interface BreadcrumbHooks {
  addBreadcrumb: (crumb: Breadcrumb, hint?: BreadcrumbHint) => void;
  captureException: (err: unknown, hint?: EventHint) => string | null;
  captureMessage: (msg: string, level?: SeverityLevel, hint?: EventHint) => string | null;
  isIngestUrl: (url: string) => boolean;
  /** True while a hook of the application runs. Its console lines and requests are not recorded. */
  inHook: () => boolean;
  captureConsoleErrors: boolean;
  httpClientErrors: boolean;
  /** Keep query values in the URLs of breadcrumbs (sensitive names are filtered either way). */
  sendDefaultPii: boolean;
  nativeAddEventListener?: typeof EventTarget.prototype.addEventListener;
  nativeRemoveEventListener?: typeof EventTarget.prototype.removeEventListener;
}

const INPUT_DEBOUNCE_MS = 1000;
const MAX_SELECTOR_LEN = 80;
const MAX_SELECTOR_DEPTH = 5;

export function cssSelector(node: unknown): string {
  if (!node || typeof node !== 'object') return '<unknown>';
  const parts: string[] = [];
  let cur = node as {
    tagName?: string;
    id?: string;
    className?: unknown;
    parentElement?: unknown;
  } | null;

  let len = 0;
  for (let depth = 0; cur && depth < MAX_SELECTOR_DEPTH; depth++) {
    if (!cur.tagName) break;
    const tag = cur.tagName.toLowerCase();
    if (tag === 'html') break;
    let seg = tag;
    if (cur.id) seg += `#${cur.id}`;
    if (typeof cur.className === 'string' && cur.className.trim()) {
      const classes = cur.className.trim().split(/\s+/).filter(Boolean);
      if (classes.length > 0) seg += `.${classes.join('.')}`;
    }
    const nextLen = len + seg.length + (parts.length > 0 ? 3 : 0);
    if (parts.length > 0 && nextLen > MAX_SELECTOR_LEN) break;
    parts.unshift(seg);
    len = nextLen;
    if (tag === 'body') break;
    cur = (cur.parentElement as typeof cur) || null;
  }
  return parts.join(' > ') || '<unknown>';
}

function currentHrefPath(): string {
  if (typeof location === 'undefined') return '';
  return `${location.pathname || ''}${location.search || ''}${location.hash || ''}`;
}

function resolveFullUrl(rawUrl: string): string {
  try {
    if (typeof location !== 'undefined' && location.href) {
      return new URL(rawUrl, location.href).href;
    }
    return new URL(rawUrl).href;
  } catch {
    return rawUrl;
  }
}

function extractHost(rawUrl: string): string | null {
  try {
    const parsed =
      typeof location !== 'undefined' && location.href ? new URL(rawUrl, location.href) : new URL(rawUrl);
    return parsed.host || null;
  } catch {
    return null;
  }
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    headers.forEach((val, key) => {
      out[key.toLowerCase()] = val;
    });
  } catch {
    // ignore
  }
  return out;
}

function parseXhrHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const line of raw.trim().split(/[\r\n]+/)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      out[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
  }
  return out;
}

const xhrMeta = new WeakMap<XMLHttpRequest, { method: string; url: string }>();

export function installBreadcrumbs(hooks: BreadcrumbHooks): {
  teardown: () => void;
  nativeConsoleWarn: (...args: unknown[]) => void;
} {
  const cleanups: Array<() => void> = [];
  // Every URL that a breadcrumb or an HTTP client event records goes through this.
  const safeUrl = (rawUrl: string): string => filterUrlQuery(rawUrl, hooks.sendDefaultPii);
  const addListener =
    hooks.nativeAddEventListener ||
    (typeof EventTarget !== 'undefined' ? EventTarget.prototype.addEventListener : undefined);
  const removeListener =
    hooks.nativeRemoveEventListener ||
    (typeof EventTarget !== 'undefined' ? EventTarget.prototype.removeEventListener : undefined);

  // Capture native console.warn before wrapping so SDK logs never recurse.
  const nativeConsoleWarn =
    typeof console !== 'undefined' && typeof console.warn === 'function'
      ? console.warn.bind(console)
      : () => undefined;

  // 1. DOM click & debounced input breadcrumbs (never record input values)
  if (typeof document !== 'undefined' && addListener && removeListener) {
    const onClick = (ev: Event) => {
      try {
        hooks.addBreadcrumb({ category: 'ui.click', message: cssSelector(ev.target) }, { event: ev });
      } catch {
        // ignore
      }
    };
    addListener.call(document, 'click', onClick, true);
    cleanups.push(() => removeListener.call(document, 'click', onClick, true));

    let lastInputTarget: EventTarget | null = null;
    let lastInputAt = 0;
    const onInput = (ev: Event) => {
      try {
        const now = Date.now();
        if (ev.target === lastInputTarget && now - lastInputAt < INPUT_DEBOUNCE_MS) {
          return;
        }
        lastInputTarget = ev.target;
        lastInputAt = now;
        hooks.addBreadcrumb({ category: 'ui.input', message: cssSelector(ev.target) }, { event: ev });
      } catch {
        // ignore
      }
    };
    addListener.call(document, 'input', onInput, true);
    cleanups.push(() => removeListener.call(document, 'input', onInput, true));
  }

  // 2. Console breadcrumbs (+ opt-in captureConsoleErrors)
  if (typeof console !== 'undefined') {
    const levels: Array<['debug' | 'info' | 'log' | 'warn' | 'error', Breadcrumb['level']]> = [
      ['debug', 'debug'],
      ['info', 'info'],
      ['log', 'log'],
      ['warn', 'warning'],
      ['error', 'error'],
    ];
    for (const [method, level] of levels) {
      const orig = console[method];
      if (typeof orig !== 'function') continue;
      const wrapped = {
        __monitorio_console__(...args: unknown[]) {
          if (hooks.inHook()) return orig.apply(console, args);
          try {
            const safeArgs = jsonSafe(args, 4, 30) as unknown[];
            const msg = args
              .map((a) => (typeof a === 'string' ? a : safeString(a)))
              .join(' ');
            hooks.addBreadcrumb(
              {
                category: 'console',
                level,
                message: msg,
                data: { arguments: safeArgs, logger: 'console' },
              },
              { input: args },
            );

            if (method === 'error' && hooks.captureConsoleErrors) {
              const errArg = args.find((a) => a instanceof Error);
              const extra = { arguments: safeArgs };
              if (errArg) {
                hooks.captureException(errArg, {
                  level: 'error',
                  logger: 'console',
                  mechanism: { type: 'auto.core.capture_console', handled: true },
                  extra,
                });
              } else {
                hooks.captureMessage(msg, 'error', {
                  level: 'error',
                  logger: 'console',
                  extra,
                });
              }
            }
          } catch {
            // never break console
          }
          return orig.apply(console, args);
        },
      }.__monitorio_console__;
      console[method] = wrapped;
      cleanups.push(() => {
        if (console[method] === wrapped) console[method] = orig;
      });
    }
  }

  // 3. Fetch breadcrumbs (+ opt-in httpClientErrors)
  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch;
    const wrappedFetch = {
      __monitorio_fetch__(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        let method = 'GET';
        let rawUrl = '';
        try {
          if (typeof input === 'string') {
            rawUrl = input;
          } else if (typeof URL !== 'undefined' && input instanceof URL) {
            rawUrl = input.href;
          } else if (input && typeof input === 'object') {
            rawUrl = (input as Request).url || '';
            if ((input as Request).method) method = (input as Request).method;
          }
          if (init && init.method) method = String(init.method);
          method = method.toUpperCase();
        } catch {
          // ignore
        }

        // A request made by a hook is decided here: its answer comes after the hook returned.
        if ((rawUrl && hooks.isIngestUrl(rawUrl)) || hooks.inHook()) {
          return origFetch.call(globalThis, input, init);
        }

        const callStack = hooks.httpClientErrors ? new Error().stack : undefined;

        return origFetch.call(globalThis, input, init).then(
          (response) => {
            try {
              const status = response.status;
              const crumb: Breadcrumb = {
                type: 'http',
                category: 'fetch',
                data: { method, url: safeUrl(rawUrl), status_code: status },
              };
              if (status >= 500) crumb.level = 'error';
              else if (status >= 400) crumb.level = 'warning';
              hooks.addBreadcrumb(crumb, { input: [input, init], response });

              if (hooks.httpClientErrors && status >= 500 && status <= 599) {
                const msg = `HTTP Client Error with status code: ${status}`;
                const respHeaders = headersToRecord(response.headers);
                const contentLen = respHeaders['content-length']
                  ? Number(respHeaders['content-length'])
                  : undefined;
                const syntheticErr = new Error(msg);
                if (callStack) syntheticErr.stack = callStack;
                hooks.captureException(syntheticErr, {
                  mechanism: { type: 'auto.http.client.fetch', handled: false },
                  request: {
                    method,
                    url: safeUrl(resolveFullUrl(rawUrl)),
                    headers:
                      typeof navigator !== 'undefined' && navigator.userAgent
                        ? { 'User-Agent': navigator.userAgent }
                        : undefined,
                  },
                  contexts: {
                    response: {
                      status_code: status,
                      headers: respHeaders,
                      ...(contentLen !== undefined && Number.isFinite(contentLen)
                        ? { body_size: contentLen }
                        : {}),
                    },
                  },
                });
              }
            } catch {
              // ignore
            }
            return response;
          },
          (error) => {
            try {
              hooks.addBreadcrumb(
                {
                  type: 'http',
                  category: 'fetch',
                  level: 'error',
                  data: { method, url: safeUrl(rawUrl) },
                },
                { input: [input, init] },
              );
              // Append target host to generic Chrome "Failed to fetch" network errors for debugging.
              if (error instanceof TypeError && error.message === 'Failed to fetch' && rawUrl) {
                const host = extractHost(rawUrl);
                if (host) {
                  try {
                    error.message = `Failed to fetch (${host})`;
                  } catch {
                    // ignore frozen error
                  }
                }
              }
            } catch {
              // ignore
            }
            throw error;
          },
        );
      },
    }.__monitorio_fetch__;

    globalThis.fetch = wrappedFetch as typeof fetch;
    cleanups.push(() => {
      if (globalThis.fetch === wrappedFetch) globalThis.fetch = origFetch;
    });
  }

  // 4. XHR breadcrumbs (+ opt-in httpClientErrors)
  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    const wrappedOpen = {
      __monitorio_xhr_open__(this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
        try {
          xhrMeta.set(this, {
            method: String(method || 'GET').toUpperCase(),
            url: typeof url === 'string' ? url : String(url),
          });
        } catch {
          // ignore
        }
        return (origOpen as (...a: unknown[]) => void).apply(this, [method, url, ...rest]);
      },
    }.__monitorio_xhr_open__;

    const wrappedSend = {
      __monitorio_xhr_send__(this: XMLHttpRequest, ...args: unknown[]) {
        const xhr = this;
        const meta = xhrMeta.get(xhr);
        if (meta && !hooks.isIngestUrl(meta.url) && !hooks.inHook() && addListener) {
          const callStack = hooks.httpClientErrors ? new Error().stack : undefined;
          let recorded = false;
          const onReady = () => {
            if (xhr.readyState !== 4 || recorded) return;
            recorded = true;
            try {
              const status = xhr.status;
              const crumb: Breadcrumb = {
                type: 'http',
                category: 'xhr',
                data: { method: meta.method, url: safeUrl(meta.url), status_code: status },
              };
              if (status >= 500 || status === 0) crumb.level = 'error';
              else if (status >= 400) crumb.level = 'warning';
              hooks.addBreadcrumb(crumb, { xhr });

              if (hooks.httpClientErrors && status >= 500 && status <= 599) {
                const msg = `HTTP Client Error with status code: ${status}`;
                const respHeaders = parseXhrHeaders(xhr.getAllResponseHeaders());
                const syntheticErr = new Error(msg);
                if (callStack) syntheticErr.stack = callStack;
                hooks.captureException(syntheticErr, {
                  mechanism: { type: 'auto.http.client.xhr', handled: false },
                  request: {
                    method: meta.method,
                    url: safeUrl(resolveFullUrl(meta.url)),
                    headers:
                      typeof navigator !== 'undefined' && navigator.userAgent
                        ? { 'User-Agent': navigator.userAgent }
                        : undefined,
                  },
                  contexts: {
                    response: {
                      status_code: status,
                      headers: respHeaders,
                    },
                  },
                });
              }
            } catch {
              // ignore
            }
          };
          addListener.call(xhr, 'readystatechange', onReady);
        }
        return (origSend as (...a: unknown[]) => void).apply(this, args);
      },
    }.__monitorio_xhr_send__;

    XMLHttpRequest.prototype.open = wrappedOpen as typeof XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.send = wrappedSend as typeof XMLHttpRequest.prototype.send;
    cleanups.push(() => {
      if (XMLHttpRequest.prototype.open === wrappedOpen) XMLHttpRequest.prototype.open = origOpen;
      if (XMLHttpRequest.prototype.send === wrappedSend) XMLHttpRequest.prototype.send = origSend;
    });
  }

  // 5. Navigation breadcrumbs (pushState, replaceState, popstate, hashchange)
  // Compared as they are, sent filtered: a change of a query value alone is a navigation.
  let lastHref = currentHrefPath();
  const recordNav = () => {
    const to = currentHrefPath();
    if (!to) return;
    const from = lastHref;
    if (from === to) return;
    lastHref = to;
    hooks.addBreadcrumb({
      category: 'navigation',
      data: { from: safeUrl(from), to: safeUrl(to) },
      timestamp: nowSeconds(),
    });
  };

  if (typeof history !== 'undefined') {
    for (const method of ['pushState', 'replaceState'] as const) {
      const orig = history[method];
      if (typeof orig !== 'function') continue;
      const wrapped = {
        __monitorio_history__(this: History, ...args: unknown[]) {
          const result = (orig as (...a: unknown[]) => unknown).apply(this, args);
          try {
            recordNav();
          } catch {
            // ignore
          }
          return result;
        },
      }.__monitorio_history__;
      history[method] = wrapped as History['pushState'];
      cleanups.push(() => {
        if (history[method] === wrapped) history[method] = orig;
      });
    }
  }

  if (typeof window !== 'undefined' && addListener && removeListener) {
    const onPop = () => {
      try {
        recordNav();
      } catch {
        // ignore
      }
    };
    addListener.call(window, 'popstate', onPop);
    addListener.call(window, 'hashchange', onPop);
    cleanups.push(() => {
      removeListener.call(window, 'popstate', onPop);
      removeListener.call(window, 'hashchange', onPop);
    });
  }

  return {
    nativeConsoleWarn,
    teardown: () => {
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

export { parseStack };
