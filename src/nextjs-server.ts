import type {
  Breadcrumb,
  BreadcrumbHint,
  CaptureContext,
  CronitorBrowserOptions,
  CronitorEvent,
  EventHint,
  RequestInfo,
  SeverityLevel,
  User,
} from './types.js';
import { SDK_NAME, SDK_VERSION } from './version.js';
import { resolveCredentials, type ResolvedCredentials } from './protocol.js';
import { BrowserTransport } from './transport.js';
import { MAX_BREADCRUMBS, Scope } from './scope.js';
import { buildExceptionValues, getCapturedEventId, markCaptured, wasCaptured } from './client.js';
import { attachDebugMeta } from './debug-ids-runtime.js';
import { shouldFilterEvent } from './dedupe.js';
import { generateEventId, normalizeLevel, nowSeconds, safeString, truncate } from './serialize.js';

const SERVER_STATE_KEY = Symbol.for('cronitor.nextjs.server.state');
const IP_HEADERS = new Set([
  'x-forwarded-for',
  'x-forwarded',
  'forwarded-for',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'x-client-ip',
  'x-cluster-client-ip',
  'forwarded',
  'fastly-client-ip',
  'x-vercel-forwarded-for',
  'x-vercel-proxied-for',
  'fly-client-ip',
]);
// Headers that carry the address of the client or of the proxies in between:
// x-forwarded-*, via, x-envoy-external-address, x-azure-clientip,
// cf-connecting-ipv6 and the like. Proxies and CDNs each have their own, so
// the name is also matched by its parts (the same rule as the Node.js SDK).
const CLIENT_ADDRESS_HEADER_RE =
  /(?:^|-)(?:forwarded|via|remote|addr|address|ip(?:s|v4|v6|addr|address|country)?|[a-z]*(?:client|socket|remote|real|user)ip)(?:-|$)/;
const SENSITIVE_NAME_RE =
  /(?:auth|token|secret|password|passwd|pwd|csrf|xsrf|session|cookie|key|jwt|bearer|sso|saml|credentials|sid|identity)/i;

const NEXT_SERVER_PATH_RE = /(?:^|[/\\])\.next[/\\](server[/\\].+)$/;

// Where Next.js (the Edge sandbox of `next start` and `next dev`) and the
// Vercel launchers publish the context of the request that is being handled:
// an object whose get() returns one object per request. Next.js itself reads
// the request's `waitUntil` from it.
const NEXT_REQUEST_CONTEXT = Symbol.for('@next/request-context');

// How long onRequestError holds a response for its delivery where nothing
// else keeps the request alive (Edge runtime without waitUntil).
const EDGE_DELIVERY_WAIT_MS = 2000;

/** The part of AsyncLocalStorage that the SDK uses. */
interface AsyncStorage<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
  enterWith?(store: T): void;
}

/**
 * The scope data of one request, or of one withScope() call. The Scope is
 * created on the first write: most requests never set anything.
 */
interface ScopeStore {
  scope: Scope | null;
}

/** Options of `init()` in `cronitor-browser/nextjs/server`. */
export interface NextServerOptions extends CronitorBrowserOptions {
  /**
   * Node.js runtime: also report an exception that nothing caught, for example
   * one thrown in a timer or in an event listener. `onRequestError` does not
   * see those. The SDK only observes (`uncaughtExceptionMonitor`): whether
   * the process goes on or exits stays as it is without the SDK. Default: true.
   */
  captureUncaughtExceptions?: boolean;
}

export interface NextRequestInfo {
  path: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface NextRequestErrorContext {
  routerKind: string;
  routePath: string;
  routeType: string;
  renderSource?: string;
  revalidateReason?: string;
  renderType?: string;
}

function isEdgeRuntime(): boolean {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.EdgeRuntime === 'string') return true;
  if (typeof process !== 'undefined' && process && process.env && process.env.NEXT_RUNTIME === 'edge') {
    return true;
  }
  return false;
}

function runtimeContext(): Record<string, unknown> {
  if (isEdgeRuntime()) {
    return { name: 'vercel-edge' };
  }
  const version = typeof process !== 'undefined' && process && process.version ? process.version : undefined;
  return version ? { name: 'node', version } : { name: 'node' };
}

/**
 * A Node.js built-in module, or undefined where there is none (Edge runtime,
 * Node.js before 20.16). Not an import: this file must load in a runtime that
 * has no Node.js modules, and bundlers must not try to resolve one.
 */
function nodeBuiltin(name: string): Record<string, unknown> | undefined {
  if (isEdgeRuntime()) return undefined;
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    if (!proc || typeof proc.getBuiltinModule !== 'function') return undefined;
    return (proc.getBuiltinModule(name) as Record<string, unknown> | undefined) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Asks the platform to keep the current request alive until `delivery` has
 * settled, also after the response was sent. Next.js and Vercel publish the
 * request's `waitUntil` in the request context; Next.js uses the same one for
 * `after()`. Returns false where there is none (`next start` on the Node.js
 * runtime, where the process stays alive anyway).
 */
function extendRequestLifetime(delivery: Promise<unknown>): boolean {
  try {
    const holder = (globalThis as Record<symbol, { get?: () => unknown } | undefined>)[NEXT_REQUEST_CONTEXT];
    if (!holder || typeof holder.get !== 'function') return false;
    const request = holder.get() as { waitUntil?: (promise: Promise<unknown>) => void } | undefined;
    if (!request || typeof request.waitUntil !== 'function') return false;
    request.waitUntil(delivery);
    return true;
  } catch {
    return false;
  }
}

/** Next.js makes AsyncLocalStorage a global in both of its runtimes; plain Node.js has it in a module. */
function createAsyncStorage(): AsyncStorage<ScopeStore> | null {
  try {
    let Ctor = (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage;
    if (typeof Ctor !== 'function') Ctor = nodeBuiltin('node:async_hooks')?.AsyncLocalStorage;
    if (typeof Ctor !== 'function') return null;
    return new (Ctor as new () => AsyncStorage<ScopeStore>)();
  } catch {
    return null;
  }
}

/**
 * The object the platform keeps for the current request, if it has one. It
 * only identifies a request when get() returns the same object each time:
 * some adapters build a new one on every call.
 */
function platformRequestContext(): object | undefined {
  try {
    const holder = (globalThis as Record<symbol, { get?: () => unknown } | undefined>)[NEXT_REQUEST_CONTEXT];
    if (!holder || typeof holder.get !== 'function') return undefined;
    const value = holder.get();
    if (!value || typeof value !== 'object') return undefined;
    return holder.get() === value ? value : undefined;
  } catch {
    return undefined;
  }
}

function rewriteNextServerFrameFilename(raw: string): string {
  if (!raw) return raw;
  let cleaned = raw;
  if (cleaned.startsWith('file://')) {
    cleaned = cleaned.slice(7);
  }
  const match = NEXT_SERVER_PATH_RE.exec(cleaned);
  if (match) {
    return `app:///_next/${match[1].replace(/\\/g, '/')}`;
  }
  return raw;
}

function rewriteEventFrames(event: CronitorEvent): void {
  const values = event.exception?.values;
  if (values) {
    for (const exc of values) {
      const frames = exc.stacktrace?.frames;
      if (!frames) continue;
      for (const frame of frames) {
        if (frame.filename) {
          frame.filename = rewriteNextServerFrameFilename(frame.filename);
        }
        if (frame.abs_path) {
          frame.abs_path = rewriteNextServerFrameFilename(frame.abs_path);
        }
      }
    }
  }
  const images = event.debug_meta?.images;
  if (images) {
    for (const img of images) {
      if (img.code_file) {
        img.code_file = rewriteNextServerFrameFilename(img.code_file);
      }
    }
  }
}

function filterRequestHeaders(rawHeaders: Record<string, string | string[] | undefined> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return out;
  for (const key of Object.keys(rawHeaders)) {
    const val = rawHeaders[key];
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (IP_HEADERS.has(lower) || CLIENT_ADDRESS_HEADER_RE.test(lower)) continue;
    if (SENSITIVE_NAME_RE.test(lower)) {
      out[lower] = '[Filtered]';
    } else if (lower === 'referer') {
      // The referring page's URL can carry the same secrets as the request's own.
      out[lower] = filterUrlQuery(Array.isArray(val) ? val.join(', ') : String(val));
    } else {
      out[lower] = Array.isArray(val) ? val.join(', ') : String(val);
    }
  }
  return out;
}

function filterQueryString(rawQuery: string): string {
  if (!rawQuery) return rawQuery;
  return rawQuery
    .split('&')
    .map((pair) => {
      if (!pair) return pair;
      const eq = pair.indexOf('=');
      const rawKey = eq >= 0 ? pair.slice(0, eq) : pair;
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      } catch {
        // keep raw key
      }
      if (SENSITIVE_NAME_RE.test(decodedKey) || SENSITIVE_NAME_RE.test(rawKey)) {
        return eq >= 0 ? `${rawKey}=[Filtered]` : rawKey;
      }
      return pair;
    })
    .join('&');
}

/** First value of a request header, whatever the case of its name. */
function firstHeaderValue(
  rawHeaders: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string {
  if (!rawHeaders || typeof rawHeaders !== 'object') return '';
  for (const key of Object.keys(rawHeaders)) {
    if (key.toLowerCase() !== name) continue;
    const val = rawHeaders[key];
    const text = Array.isArray(val) ? val[0] : val;
    if (typeof text === 'string') return text.split(',')[0].trim();
  }
  return '';
}

/** Filters the query string of a URL the same way as the query string of the request. */
function filterUrlQuery(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx < 0) return rawUrl;
  const hashIdx = rawUrl.indexOf('#', qIdx);
  const end = hashIdx >= 0 ? hashIdx : rawUrl.length;
  return `${rawUrl.slice(0, qIdx)}?${filterQueryString(rawUrl.slice(qIdx + 1, end))}${rawUrl.slice(end)}`;
}

function buildNextRequestInfo(request: NextRequestInfo): RequestInfo {
  const headers = filterRequestHeaders(request.headers);
  const rawPath = request.path || '/';
  const qIdx = rawPath.indexOf('?');
  const pathOnly = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
  const queryString = qIdx >= 0 ? filterQueryString(rawPath.slice(qIdx + 1)) : undefined;
  const safePath = queryString !== undefined ? `${pathOnly}?${queryString}` : pathOnly;
  // The forwarding headers are not sent, but they still say how the request
  // reached the application.
  const host = firstHeaderValue(request.headers, 'x-forwarded-host') || firstHeaderValue(request.headers, 'host');
  const proto = firstHeaderValue(request.headers, 'x-forwarded-proto') || 'http';
  const url = host ? `${proto}://${host}${safePath}` : safePath;

  const info: RequestInfo = {
    method: (request.method || 'GET').toUpperCase(),
    url,
  };
  if (queryString) info.query_string = queryString;
  if (Object.keys(headers).length > 0) info.headers = headers;
  return info;
}

class NextServerClient {
  public readonly options: CronitorBrowserOptions;
  public readonly enabled: boolean;
  public readonly credentials: ResolvedCredentials | null;
  /** Process-wide data: it is on every event, under the data of the request. */
  public readonly scope = new Scope();
  private transport: BrowserTransport | null = null;
  private _lastEventId: string | null = null;
  private pendingTasks = new Set<Promise<void>>();
  /** The delivery that the last capture call started, for onRequestError. */
  public lastDelivery: { done: Promise<void>; extended: boolean } | null = null;

  constructor(options: CronitorBrowserOptions) {
    this.options = options;
    if (options.enabled === false) {
      this.enabled = false;
      this.credentials = null;
      return;
    }

    this.credentials = resolveCredentials(options, SDK_NAME);
    if (!this.credentials) {
      this.enabled = false;
      console.warn('[cronitor-browser/nextjs/server] Missing or invalid ingestKey/dsn; SDK disabled as a no-op.');
      return;
    }

    this.enabled = true;
    this.transport = new BrowserTransport({
      envelopeUrl: this.credentials.envelopeUrl,
      sdkName: SDK_NAME,
      debug: options.debug,
      customTransport: options.transport,
    });
  }

  public withScope<T>(callback: (scope: Scope) => T): T {
    return withScope(callback);
  }

  public addBreadcrumb(crumb: Breadcrumb, hint?: BreadcrumbHint): void {
    if (!this.enabled) return;
    const rawMax = typeof this.options.maxBreadcrumbs === 'number' ? this.options.maxBreadcrumbs : MAX_BREADCRUMBS;
    const max = Math.min(rawMax, MAX_BREADCRUMBS);
    if (max <= 0) return;
    let finalCrumb: Breadcrumb | null = { ...crumb, timestamp: crumb.timestamp ?? nowSeconds() };
    if (typeof this.options.beforeBreadcrumb === 'function') {
      try {
        finalCrumb = this.options.beforeBreadcrumb(finalCrumb, hint);
      } catch {
        return;
      }
    }
    if (finalCrumb) writableScope('addBreadcrumb')?.addBreadcrumb(finalCrumb, max);
  }

  public lastEventId(): string | null {
    return this._lastEventId;
  }

  public captureException(error: unknown, hint?: EventHint): string | null {
    if (!this.enabled) return null;
    try {
      // A server handles many requests, and the same failure in two of them is
      // two events: comparing an event with the one before it (what the
      // browser entry does) would drop all but the first. Only an error
      // object that was already reported is a duplicate, for example one
      // that a handler passed to captureException() and threw again, which
      // Next.js then hands to onRequestError.
      const trackable = this.options.dedupe !== false && error !== null && typeof error === 'object';
      if (trackable && wasCaptured(error)) return getCapturedEventId(error);
      const mechanism = hint?.mechanism || { type: 'generic', handled: true };
      const event = this._buildBaseEvent(hint?.level || hint?.captureContext?.level || 'error', hint);
      event.exception = {
        values: buildExceptionValues(error, mechanism, hint?.componentStack),
      };
      attachDebugMeta(event);
      rewriteEventFrames(event);
      // Marked even when the event is sampled out or filtered: the decision
      // holds for the error, whoever reports it next.
      if (trackable) markCaptured(error);
      const eventId = this._sendEvent(event, { ...hint, originalException: hint?.originalException ?? error });
      if (trackable && eventId) markCaptured(error, eventId);
      return eventId;
    } catch (err) {
      if (this.options.debug) console.warn('[cronitor-browser/nextjs/server] captureException failed:', err);
      return null;
    }
  }

  public captureMessage(
    message: string,
    levelOrContext?: SeverityLevel | CaptureContext,
    hint?: EventHint,
  ): string | null {
    if (!this.enabled || message === undefined || message === null) return null;
    try {
      let level: SeverityLevel = 'info';
      let captureContext = hint?.captureContext;
      if (typeof levelOrContext === 'string') {
        level = normalizeLevel(levelOrContext, 'info');
      } else if (levelOrContext && typeof levelOrContext === 'object') {
        captureContext = levelOrContext;
        if (levelOrContext.level) level = normalizeLevel(levelOrContext.level, 'info');
      }
      const event = this._buildBaseEvent(hint?.level || level, { ...hint, captureContext });
      event.message = truncate(safeString(message), 4000);
      return this._sendEvent(event, { ...hint, captureContext });
    } catch (err) {
      if (this.options.debug) console.warn('[cronitor-browser/nextjs/server] captureMessage failed:', err);
      return null;
    }
  }

  private _buildBaseEvent(level: SeverityLevel, hint?: EventHint): CronitorEvent {
    // The process-wide data, then the data of the current request on top.
    const scope = this.scope.clone();
    const requestScope = currentStore(getServerState(), false)?.scope;
    if (requestScope) {
      const rawMax = typeof this.options.maxBreadcrumbs === 'number' ? this.options.maxBreadcrumbs : MAX_BREADCRUMBS;
      layerScope(scope, requestScope, Math.min(rawMax, MAX_BREADCRUMBS));
    }
    if (hint?.captureContext) scope.applyContext(hint.captureContext);

    const edge = isEdgeRuntime();
    const contexts: Record<string, Record<string, unknown>> = {
      runtime: runtimeContext(),
    };
    for (const k of Object.keys(scope.contexts)) {
      contexts[k] = { ...(contexts[k] || {}), ...scope.contexts[k] };
    }
    if (hint?.contexts) {
      for (const k of Object.keys(hint.contexts)) {
        contexts[k] = { ...(contexts[k] || {}), ...hint.contexts[k] };
      }
    }

    const tags: Record<string, string> = {
      runtime: edge ? 'edge' : 'nodejs',
      ...scope.tags,
      ...(hint?.tags || {}),
    };
    const extra: Record<string, unknown> = { ...scope.extra, ...(hint?.extra || {}) };

    const event: CronitorEvent = {
      event_id: generateEventId(),
      timestamp: nowSeconds(),
      level: normalizeLevel(level, 'error'),
      platform: edge ? 'javascript' : 'node',
      environment: this.options.environment || 'production',
      sdk: {
        name: SDK_NAME,
        version: SDK_VERSION,
        integrations: ['EventFilters', 'LinkedErrors', 'NextjsServer'],
        packages: [{ name: `npm:${SDK_NAME}`, version: SDK_VERSION }],
      },
      contexts,
    };

    if (this.options.release) event.release = this.options.release;
    if (hint?.logger) event.logger = hint.logger;
    if (hint?.request) event.request = hint.request;
    if (scope.transaction) event.transaction = scope.transaction;
    if (scope.user) {
      const userCopy: User = { ...scope.user };
      delete userCopy.ip_address;
      if (Object.keys(userCopy).length > 0) event.user = userCopy;
    }
    if (Object.keys(tags).length > 0) event.tags = tags;
    if (Object.keys(extra).length > 0) event.extra = extra;
    if (scope.breadcrumbs.length > 0) event.breadcrumbs = scope.breadcrumbs.slice();
    if (scope.fingerprint && scope.fingerprint.length > 0) event.fingerprint = scope.fingerprint.slice();

    return event;
  }

  private _sendEvent(event: CronitorEvent, hint: EventHint): string | null {
    const sampleRate = this.options.sampleRate;
    if (typeof sampleRate === 'number' && sampleRate < 1) {
      if (sampleRate <= 0 || Math.random() >= sampleRate) return null;
    }
    if (shouldFilterEvent(event, this.options)) return null;

    if (typeof this.options.beforeSend === 'function') {
      let modified: CronitorEvent | null | Promise<CronitorEvent | null>;
      try {
        modified = this.options.beforeSend(event, hint);
      } catch {
        return null;
      }
      if (modified && typeof (modified as Promise<CronitorEvent | null>).then === 'function') {
        this._lastEventId = event.event_id;
        const pending = (modified as Promise<CronitorEvent | null>)
          .then((resolved) => {
            if (!resolved) return;
            return this.transport?.send(resolved) || undefined;
          })
          .catch(() => undefined)
          .finally(() => {
            this.pendingTasks.delete(pending);
          });
        this.pendingTasks.add(pending);
        this.lastDelivery = { done: pending, extended: extendRequestLifetime(pending) };
        return event.event_id;
      }
      if (!modified) return null;
      event = modified as CronitorEvent;
    }

    this._lastEventId = event.event_id;
    const sendPromise = this.transport?.send(event);
    if (sendPromise) {
      const tracked = sendPromise.finally(() => {
        this.pendingTasks.delete(tracked);
      });
      this.pendingTasks.add(tracked);
      this.lastDelivery = { done: tracked, extended: extendRequestLifetime(tracked) };
    }
    return event.event_id;
  }

  public async flush(timeoutMs?: number): Promise<boolean> {
    if (!this.transport) return true;
    const drain = async (): Promise<boolean> => {
      while (this.pendingTasks.size > 0) {
        await Promise.all(Array.from(this.pendingTasks));
      }
      return this.transport ? this.transport.flush(0) : true;
    };
    const allTasks = drain();
    if (typeof timeoutMs !== 'number' || !(timeoutMs > 0)) {
      return allTasks;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([allTasks, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

/**
 * Shared through globalThis: Next.js can bundle this module more than once
 * (instrumentation, route handlers, pages), and all copies in one runtime
 * must see the same client and the same scopes.
 */
interface ServerState {
  client: NextServerClient | null;
  /** undefined: not looked for yet. null: this runtime has no AsyncLocalStorage. */
  storage?: AsyncStorage<ScopeStore> | null;
  /** Scopes of the requests the platform identifies (see platformRequestContext). */
  byRequestContext?: WeakMap<object, ScopeStore>;
  /** The withScope() call that is running, where there is no AsyncLocalStorage. */
  syncStore?: ScopeStore | null;
  /** True from init() to the end of the synchronous code that called it. */
  starting?: boolean;
  /** Removes the listener for incoming HTTP requests (Node.js runtime). */
  stopRequestHook?: (() => void) | null;
  /** Removes the observer of uncaught exceptions (Node.js runtime). */
  stopUncaughtObserver?: (() => void) | null;
  warnedNoRequest?: boolean;
}

function getServerState(): ServerState {
  const g = globalThis as Record<symbol, ServerState | undefined>;
  if (!g[SERVER_STATE_KEY]) {
    g[SERVER_STATE_KEY] = { client: null };
  }
  return g[SERVER_STATE_KEY]!;
}

/**
 * Node.js runtime: gives every incoming HTTP request a scope store of its own
 * before any application code runs. The store is entered in the async context
 * of the request, so the route handler, everything it awaits and the
 * `onRequestError` call that Next.js makes for the request all find it.
 * Publishing on a diagnostics channel does not change how the server handles
 * the request.
 */
function installRequestHook(state: ServerState): void {
  const storage = state.storage;
  if (state.stopRequestHook || !storage || typeof storage.enterWith !== 'function') return;
  const dc = nodeBuiltin('node:diagnostics_channel') as
    | { subscribe?: (name: string, fn: () => void) => void; unsubscribe?: (name: string, fn: () => void) => void }
    | undefined;
  if (!dc || typeof dc.subscribe !== 'function' || typeof dc.unsubscribe !== 'function') return;
  const onRequestStart = (): void => {
    try {
      storage.enterWith!({ scope: null });
    } catch {
      // The request goes on without a scope of its own: writes are ignored.
    }
  };
  try {
    dc.subscribe('http.server.request.start', onRequestStart);
    state.stopRequestHook = () => {
      try {
        dc.unsubscribe!('http.server.request.start', onRequestStart);
      } catch {
        // ignore
      }
    };
  } catch {
    // ignore
  }
}

/**
 * Node.js runtime: reports exceptions that nothing caught. Next.js passes
 * `onRequestError` only what a request handler or a render throws; a throw in
 * a timer or an event listener goes to the process instead.
 *
 * `uncaughtExceptionMonitor` is an observer by contract: Node.js emits it
 * before it does what it would do anyway (call the `uncaughtException`
 * listeners, which Next.js has, or end the process), and a listener for it
 * changes neither. There is no such observer for unhandled promise
 * rejections, and an `unhandledRejection` listener does change whether a
 * process exits, so the SDK adds none. A rejection reaches this observer only
 * where nothing else listens and Node.js raises it as an uncaught exception.
 */
function installUncaughtObserver(state: ServerState): void {
  if (state.stopUncaughtObserver || isEdgeRuntime()) return;
  const proc = (globalThis as {
    process?: {
      on?: (name: string, listener: (error: unknown, origin?: string) => void) => unknown;
      removeListener?: (name: string, listener: (error: unknown, origin?: string) => void) => unknown;
    };
  }).process;
  if (!proc || typeof proc.on !== 'function' || typeof proc.removeListener !== 'function') return;
  const onUncaught = (error: unknown, origin?: string): void => {
    try {
      state.client?.captureException(error, {
        mechanism: {
          type: origin === 'unhandledRejection' ? 'auto.node.onunhandledrejection' : 'auto.node.onuncaughtexception',
          handled: false,
        },
      });
    } catch {
      // An observer must never throw.
    }
  };
  try {
    proc.on('uncaughtExceptionMonitor', onUncaught);
    state.stopUncaughtObserver = () => {
      try {
        proc.removeListener!('uncaughtExceptionMonitor', onUncaught);
      } catch {
        // ignore
      }
    };
  } catch {
    // ignore
  }
}

/**
 * The scope store of the code that is running:
 * 1. the store of the enclosing withScope() call or of the incoming HTTP
 *    request (AsyncLocalStorage);
 * 2. else the store that belongs to the platform's request context.
 * Undefined when nothing says which request is running.
 */
function currentStore(state: ServerState, create: boolean): ScopeStore | undefined {
  const own = state.storage ? state.storage.getStore() : state.syncStore;
  if (own) return own;
  const request = platformRequestContext();
  if (!request) return undefined;
  const known = (state.byRequestContext ??= new WeakMap<object, ScopeStore>());
  let store = known.get(request);
  if (!store && create) {
    store = { scope: null };
    known.set(request, store);
  }
  return store;
}

/**
 * The scope a setUser()/setTag()/addBreadcrumb() call writes to: the scope of
 * the current request, or the process-wide scope while init()'s caller is
 * still running (`register()` in instrumentation.js). Anywhere else the SDK
 * cannot tell which request the data belongs to, and writing it to the
 * process-wide scope would put it on other requests' events: it is ignored.
 */
function writableScope(method: string): Scope | null {
  const state = getServerState();
  const client = state.client;
  if (!client) return null;
  const own = state.storage ? state.storage.getStore() : state.syncStore;
  if (own) return (own.scope ??= new Scope());
  if (state.starting) return client.scope;
  const store = currentStore(state, true);
  if (store) return (store.scope ??= new Scope());
  if (!state.warnedNoRequest) {
    state.warnedNoRequest = true;
    console.warn(
      `[cronitor-browser/nextjs/server] ${method}() was called where the SDK cannot tell which request is ` +
        'running, so it was ignored: the data would otherwise appear on the events of other requests. ' +
        'Wrap the code in withScope(() => ...), or pass the data to the capture call ' +
        "(captureException(error, { captureContext: { user, tags } })). For data that belongs on every event, " +
        'call the setter right after init().',
    );
  }
  return null;
}

/** Puts the data of `top` over the data of `base`. Breadcrumbs of both are kept, the newest `maxBreadcrumbs`. */
function layerScope(base: Scope, top: Scope, maxBreadcrumbs: number): void {
  if (top.user) base.setUser(top.user);
  base.setTags(top.tags);
  for (const name of Object.keys(top.contexts)) {
    base.setContext(name, top.contexts[name]);
  }
  base.setExtras(top.extra);
  if (top.breadcrumbs.length > 0) {
    const all = base.breadcrumbs.concat(top.breadcrumbs);
    base.breadcrumbs = maxBreadcrumbs > 0 ? all.slice(-maxBreadcrumbs) : [];
  }
  if (top.fingerprint) base.setFingerprint(top.fingerprint);
  if (top.transaction !== undefined) base.setTransaction(top.transaction);
}

export function init(options: NextServerOptions = {}): NextServerClient {
  const client = new NextServerClient(options);
  const state = getServerState();
  state.client = client;
  if (state.storage === undefined) state.storage = createAsyncStorage();
  installRequestHook(state);
  if (client.enabled && options.captureUncaughtExceptions !== false) {
    installUncaughtObserver(state);
  } else if (state.stopUncaughtObserver) {
    state.stopUncaughtObserver();
    state.stopUncaughtObserver = null;
  }
  // Scope setters called by the code that called init() set process-wide
  // data. The window closes before any other code can run.
  state.starting = true;
  Promise.resolve().then(() => {
    state.starting = false;
  });
  return client;
}

export function captureException(error: unknown, hint?: EventHint): string | null {
  return getServerState().client?.captureException(error, hint) ?? null;
}

export function captureMessage(
  message: string,
  levelOrContext?: SeverityLevel | CaptureContext,
  hint?: EventHint,
): string | null {
  return getServerState().client?.captureMessage(message, levelOrContext, hint) ?? null;
}

export function setUser(user: User | null): void {
  writableScope('setUser')?.setUser(user);
}

export function setTag(key: string, value: string): void {
  writableScope('setTag')?.setTag(key, value);
}

export function setTags(tags: Record<string, string>): void {
  writableScope('setTags')?.setTags(tags);
}

export function setContext(name: string, context: Record<string, unknown> | null): void {
  writableScope('setContext')?.setContext(name, context);
}

export function setExtra(key: string, value: unknown): void {
  writableScope('setExtra')?.setExtra(key, value);
}

export function setExtras(extras: Record<string, unknown>): void {
  writableScope('setExtras')?.setExtras(extras);
}

export function addBreadcrumb(breadcrumb: Breadcrumb, hint?: BreadcrumbHint): void {
  getServerState().client?.addBreadcrumb(breadcrumb, hint);
}

/**
 * Runs `callback` with a scope of its own, a copy of the current request's.
 * What the callback sets (through the `scope` argument or the setters of this
 * module) is on the events captured inside it, also after an `await`, and on
 * no other event.
 */
export function withScope<T>(callback: (scope: Scope) => T): T {
  const state = getServerState();
  if (state.storage === undefined) state.storage = createAsyncStorage();
  const parent = currentStore(state, false);
  const scope = parent && parent.scope ? parent.scope.clone() : new Scope();
  const store: ScopeStore = { scope };
  if (state.storage) return state.storage.run(store, () => callback(scope));
  // No AsyncLocalStorage: the scope lasts for the synchronous part of the
  // callback. After an await nothing tells this call from another one.
  const previous = state.syncStore;
  state.syncStore = store;
  try {
    return callback(scope);
  } finally {
    state.syncStore = previous ?? null;
  }
}

export function flush(timeoutMs?: number): Promise<boolean> {
  const client = getServerState().client;
  return client ? client.flush(timeoutMs) : Promise.resolve(true);
}

export function close(timeoutMs?: number): Promise<boolean> {
  const state = getServerState();
  const client = state.client;
  state.client = null;
  state.starting = false;
  state.warnedNoRequest = false;
  if (state.stopRequestHook) state.stopRequestHook();
  state.stopRequestHook = null;
  if (state.stopUncaughtObserver) state.stopUncaughtObserver();
  state.stopUncaughtObserver = null;
  // The next init() looks for AsyncLocalStorage again.
  state.storage = undefined;
  return client ? client.flush(timeoutMs) : Promise.resolve(true);
}

export function lastEventId(): string | null {
  return getServerState().client?.lastEventId() ?? null;
}

/**
 * Next.js instrumentation.js onRequestError hook for both Node.js and Edge runtimes.
 *
 * Next.js awaits the hook before it answers a failing route handler or Pages
 * Router request, so the hook must not wait for the ingest:
 * - where the platform has a `waitUntil` (Edge runtime of Next.js 15+,
 *   Vercel), the delivery is handed to it and the hook returns;
 * - on the Node.js runtime without one (`next start`) the process stays
 *   alive and the delivery completes in the background;
 * - only on the Edge runtime without `waitUntil` the hook waits, for this
 *   one delivery and for EDGE_DELIVERY_WAIT_MS at most: nothing else would
 *   keep the request alive.
 *
 * Resolves with nothing, like Next.js's `Instrumentation.onRequestError` type
 * requires: a hook that resolves with a value is not assignable to it.
 */
export async function onRequestError(
  error: unknown,
  request: NextRequestInfo,
  context: NextRequestErrorContext,
): Promise<void> {
  const client = getServerState().client;
  if (!client || !client.enabled) return;

  const method = (request?.method || 'GET').toUpperCase();
  const rawPath = request?.path || '/';
  const route = context?.routePath || rawPath.split('?')[0] || '/';
  const reqInfo = buildNextRequestInfo(request || { path: '/', method: 'GET', headers: {} });

  const qIdx = rawPath.indexOf('?');
  const safeRequestPath =
    qIdx >= 0 ? `${rawPath.slice(0, qIdx)}?${filterQueryString(rawPath.slice(qIdx + 1))}` : rawPath;
  const nextjsCtx: Record<string, unknown> = {
    request_path: safeRequestPath,
    route_type: context?.routeType,
    router_kind: context?.routerKind,
    router_path: context?.routePath,
  };
  if (context?.renderSource) nextjsCtx.render_source = context.renderSource;
  if (context?.revalidateReason) nextjsCtx.revalidate_reason = context.revalidateReason;

  const hint: EventHint = {
    mechanism: {
      type: 'auto.function.nextjs.on_request_error',
      handled: false,
    },
    request: reqInfo,
    contexts: {
      nextjs: nextjsCtx,
    },
    captureContext: { transaction: `${method} ${route}` },
  };
  client.lastDelivery = null;
  client.captureException(error, hint);
  // Set by the capture call above, before any other code could run.
  const delivery = client.lastDelivery as { done: Promise<void>; extended: boolean } | null;
  if (!delivery || delivery.extended || !isEdgeRuntime()) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, EDGE_DELIVERY_WAIT_MS);
  });
  try {
    await Promise.race([delivery.done, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type {
  Breadcrumb,
  BreadcrumbHint,
  CaptureContext,
  CronitorBrowserOptions,
  CronitorEvent,
  DebugImage,
  EventHint,
  ExceptionValue,
  Mechanism,
  RequestInfo,
  SdkInfo,
  SeverityLevel,
  StackFrame,
  TransportFn,
  TransportRequest,
  TransportResponse,
  User,
} from './types.js';
