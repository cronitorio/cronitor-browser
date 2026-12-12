import type {
  Breadcrumb,
  BreadcrumbHint,
  CaptureContext,
  MonitorioBrowserOptions,
  MonitorioEvent,
  EventHint,
  ExceptionValue,
  Mechanism,
  SeverityLevel,
} from './types.js';
import { SDK_NAME, SDK_PACKAGE, SDK_VERSION } from './version.js';
import { resolveCredentials, type ResolvedCredentials } from './protocol.js';
import { BrowserTransport } from './transport.js';
import { MAX_BREADCRUMBS, Scope } from './scope.js';
import { collectBrowserContexts, collectRequestInfo } from './context.js';
import { parseStack } from './stack.js';
import { attachDebugMeta } from './debug-ids-runtime.js';
import { isDuplicateEvent, shouldFilterEvent } from './dedupe.js';
import { installBreadcrumbs } from './breadcrumbs.js';
import { installHandlers } from './handlers.js';
import {
  generateEventId,
  isErrorLike,
  jsonSafe,
  normalizeLevel,
  nowSeconds,
  safeString,
  truncate,
} from './serialize.js';

const MAX_CHAIN_DEPTH = 10;
const MAX_TYPE_LEN = 128;
const MAX_VALUE_LEN = 4000;
const CAPTURED_SYMBOL = Symbol.for('monitorio.browser.captured');
const CAPTURED_EVENT_ID_SYMBOL = Symbol.for('monitorio.browser.capturedEventId');
const GLOBAL_STATE_KEY = Symbol.for('monitorio.browser.state');
const PRIMITIVE_CAPTURE_TTL_MS = 2000;

interface GlobalSdkState {
  client: MonitorioClient | null;
  captured: WeakSet<object>;
  capturedEventIds: WeakMap<object, string>;
  lastCapturedPrimitive: { value: unknown; eventId: string; ts: number } | null;
}

function getGlobalState(): GlobalSdkState {
  const g = globalThis as Record<symbol, GlobalSdkState | undefined>;
  if (!g[GLOBAL_STATE_KEY]) {
    g[GLOBAL_STATE_KEY] = {
      client: null,
      captured: new WeakSet<object>(),
      capturedEventIds: new WeakMap<object, string>(),
      lastCapturedPrimitive: null,
    };
  }
  return g[GLOBAL_STATE_KEY]!;
}

export function getActiveClient(): MonitorioClient | null {
  return getGlobalState().client;
}

export function setActiveClient(client: MonitorioClient | null): void {
  const state = getGlobalState();
  state.client = client;
  state.lastCapturedPrimitive = null;
}

export function markCaptured(err: unknown, eventId?: string | null): void {
  const state = getGlobalState();
  if (!err || typeof err !== 'object') {
    if (eventId) {
      state.lastCapturedPrimitive = { value: err, eventId, ts: Date.now() };
    }
    return;
  }
  state.captured.add(err);
  if (eventId) {
    state.capturedEventIds.set(err, eventId);
  }
  try {
    Object.defineProperty(err, CAPTURED_SYMBOL, {
      value: true,
      enumerable: false,
      configurable: true,
    });
    if (eventId) {
      Object.defineProperty(err, CAPTURED_EVENT_ID_SYMBOL, {
        value: eventId,
        enumerable: false,
        configurable: true,
      });
    }
  } catch {
    // frozen object; WeakSet / WeakMap still tracks it
  }
}

export function wasCaptured(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (getGlobalState().captured.has(err)) return true;
  try {
    return (err as Record<symbol, unknown>)[CAPTURED_SYMBOL] === true;
  } catch {
    return false;
  }
}

export function getCapturedEventId(err: unknown): string | null {
  const state = getGlobalState();
  if (!err || typeof err !== 'object') {
    const last = state.lastCapturedPrimitive;
    if (last && Object.is(last.value, err) && Date.now() - last.ts <= PRIMITIVE_CAPTURE_TTL_MS) {
      return last.eventId;
    }
    return null;
  }
  const id = state.capturedEventIds.get(err);
  if (id) return id;
  try {
    const symId = (err as Record<symbol, unknown>)[CAPTURED_EVENT_ID_SYMBOL];
    return typeof symId === 'string' ? symId : null;
  } catch {
    return null;
  }
}

interface ChainNode {
  error: Error;
  id: number;
  parentId?: number;
  source?: string;
  isGroup?: boolean;
}

function collectExceptionChain(root: Error): ChainNode[] {
  const seen = new Set<object>();
  let nextId = 0;
  const result: ChainNode[] = [];

  function visit(err: unknown, parentId?: number, source?: string): void {
    if (nextId >= MAX_CHAIN_DEPTH || !isErrorLike(err) || seen.has(err)) return;
    seen.add(err);
    const id = nextId++;
    const errWithMembers = err as Error & { cause?: unknown; errors?: unknown[] };
    const isGroup = Array.isArray(errWithMembers.errors) && errWithMembers.errors.length > 0;
    const node: ChainNode = { error: err, id, parentId, source, isGroup };

    // Collect children first so the resulting list is oldest-cause-first, primary last.
    if (errWithMembers.cause !== undefined) {
      visit(errWithMembers.cause, id, 'cause');
    }
    if (isGroup) {
      for (let i = 0; i < errWithMembers.errors!.length; i++) {
        visit(errWithMembers.errors![i], id, `errors[${i}]`);
      }
    }
    result.push(node);
  }

  visit(root);
  return result;
}

export function buildExceptionValues(
  err: unknown,
  mechanism: Mechanism,
  componentStack?: string,
): ExceptionValue[] {
  if (!isErrorLike(err)) {
    const text =
      err !== null && typeof err === 'object'
        ? (() => {
            try {
              return JSON.stringify(jsonSafe(err, 4, 30));
            } catch {
              return safeString(err);
            }
          })()
        : safeString(err);
    return [
      {
        type: 'Error',
        value: truncate(text, MAX_VALUE_LEN),
        mechanism: { ...mechanism, synthetic: true },
      },
    ];
  }

  const nodes = collectExceptionChain(err);
  const hasMultiple = nodes.length > 1 || Boolean(componentStack);
  const values: ExceptionValue[] = [];

  // Optional React componentStack chained as cause of the primary exception (oldest first).
  let nextExtraId = nodes.length;
  if (componentStack) {
    const primaryType = truncate(
      safeString(err.name || (err.constructor && err.constructor.name) || 'Error'),
      MAX_TYPE_LEN,
    );
    const compFrames = parseStack(componentStack, { componentStack: true });
    values.push({
      type: `React ErrorBoundary ${primaryType}`,
      value: truncate(safeString(err.message || ''), MAX_VALUE_LEN),
      mechanism: {
        type: 'chained',
        handled: true,
        exception_id: nextExtraId++,
        parent_id: 0,
        source: 'cause',
      },
      ...(compFrames.length > 0 ? { stacktrace: { frames: compFrames } } : {}),
    });
  }

  for (const node of nodes) {
    const link = node.error;
    const typeName = truncate(
      safeString(link.name || (link.constructor && link.constructor.name) || 'Error'),
      MAX_TYPE_LEN,
    );
    const val = truncate(safeString(link.message || ''), MAX_VALUE_LEN);
    // The stack of a V8 error starts with its name and message. They are not frames.
    const frames = parseStack(link.stack, { name: link.name, message: link.message });
    const isPrimary = node.id === 0;

    const mech: Mechanism = isPrimary
      ? { ...mechanism }
      : {
          type: 'chained',
          handled: mechanism.handled,
        };
    if (hasMultiple) {
      mech.exception_id = node.id;
      if (node.parentId !== undefined) mech.parent_id = node.parentId;
      if (node.source) mech.source = node.source;
      if (node.isGroup) mech.is_exception_group = true;
    }

    const entry: ExceptionValue = {
      type: typeName,
      value: val,
      mechanism: mech,
    };
    if (frames.length > 0) {
      entry.stacktrace = { frames };
    }
    values.push(entry);
  }

  return values;
}

/** How long an async `beforeSend` may take, the same as one request to the ingest host. */
const HOOK_TIMEOUT_MS = 30_000;

export class MonitorioClient {
  public readonly options: MonitorioBrowserOptions;
  public readonly enabled: boolean;
  public readonly credentials: ResolvedCredentials | null;
  public readonly scope = new Scope();
  /** The scopes of the `withScope` callbacks that are running, the innermost last. */
  private scopeStack: Scope[] = [];
  private transport: BrowserTransport | null = null;
  private lastEvent: MonitorioEvent | null = null;
  private _lastEventId: string | null = null;
  private isCapturing = false;
  /** True while `beforeBreadcrumb` or `beforeSend` runs: what a hook does is not recorded. */
  private inHook = false;
  private closed = false;
  private pendingTasks = new Set<Promise<void>>();
  private teardowns: Array<() => void> = [];
  private integrations: string[] = [];
  private extraContextProviders: Array<() => Record<string, Record<string, unknown>>> = [];
  private nativeWarn: (...args: unknown[]) => void;
  private nativeSetTimeout: typeof setTimeout;
  private hookTimeoutMs: number;
  /** The share of events that is sent: `options.sampleRate` when it is valid, otherwise all. */
  private sampleRate = 1;

  constructor(
    options: MonitorioBrowserOptions,
    config: { installBrowserHooks?: boolean; sdkName?: string; hookTimeoutMs?: number } = {},
  ) {
    this.options = options;
    this.hookTimeoutMs = config.hookTimeoutMs || HOOK_TIMEOUT_MS;
    this.nativeWarn =
      typeof console !== 'undefined' && typeof console.warn === 'function'
        ? console.warn.bind(console)
        : () => undefined;
    this.nativeSetTimeout = globalThis.setTimeout.bind(globalThis);

    if (options.enabled === false) {
      this.enabled = false;
      this.credentials = null;
      return;
    }

    // The value often comes from an environment variable, so a string that holds a number counts.
    const rawRate: unknown = options.sampleRate;
    if (rawRate !== undefined && rawRate !== null) {
      const rate = typeof rawRate === 'string' && rawRate.trim() ? Number(rawRate) : rawRate;
      if (typeof rate === 'number' && rate >= 0 && rate <= 1) {
        this.sampleRate = rate;
      } else {
        this.nativeWarn(
          `[monitorio-browser] sampleRate must be a number between 0 and 1, not ${safeString(rawRate)}. Every event is sent.`,
        );
      }
    }

    const sdkName = config.sdkName || SDK_NAME;
    this.credentials = resolveCredentials(options, sdkName);
    if (!this.credentials) {
      this.enabled = false;
      this.nativeWarn(
        '[monitorio-browser] Missing or invalid ingestKey/dsn; SDK disabled as a no-op.',
      );
      return;
    }

    this.enabled = true;

    // Capture native fetch before breadcrumb instrumentation wraps globalThis.fetch.
    const nativeFetch =
      typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;

    this.transport = new BrowserTransport({
      envelopeUrl: this.credentials.envelopeUrl,
      sdkName,
      debug: options.debug,
      customTransport: options.transport,
      nativeFetch,
      nativeWarn: this.nativeWarn,
      nativeSetTimeout: this.nativeSetTimeout,
    });

    this.integrations.push('EventFilters', 'LinkedErrors');
    if (options.dedupe !== false) this.integrations.push('Dedupe');

    if (config.installBrowserHooks !== false && typeof window !== 'undefined') {
      // Install global error / rejection / browser API handlers first so we capture native addEventListener.
      const handlerHandle = installHandlers({
        captureException: (err, hint) => this.captureException(err, hint),
        wasCaptured,
        markCaptured,
        onPageHide: () => this.transport?.pageHide(),
        onPageShow: () => this.transport?.pageShow(),
      });
      this.teardowns.push(handlerHandle.teardown);
      this.integrations.push('GlobalHandlers', 'BrowserApiErrors');

      const crumbHandle = installBreadcrumbs({
        addBreadcrumb: (crumb, hint) => this.addBreadcrumb(crumb, hint),
        captureException: (err, hint) => this.captureException(err, hint),
        captureMessage: (msg, level, hint) => this.captureMessage(msg, level, hint),
        isIngestUrl: (url) => this._isOwnIngestUrl(url),
        inHook: () => this.inHook,
        captureConsoleErrors: Boolean(options.captureConsoleErrors),
        httpClientErrors: Boolean(options.httpClientErrors),
        sendDefaultPii: options.sendDefaultPii === true,
        nativeAddEventListener: handlerHandle.nativeAddEventListener,
        nativeRemoveEventListener: handlerHandle.nativeRemoveEventListener,
      });
      this.nativeWarn = crumbHandle.nativeConsoleWarn;
      this.teardowns.push(crumbHandle.teardown);
      this.integrations.push('Breadcrumbs', 'BrowserContext');
      if (options.captureConsoleErrors) this.integrations.push('CaptureConsole');
      if (options.httpClientErrors) this.integrations.push('HttpClient');
    }
  }

  public addIntegrationName(name: string): void {
    if (!this.integrations.includes(name)) {
      this.integrations.push(name);
    }
  }

  public addContextProvider(provider: () => Record<string, Record<string, unknown>>): void {
    this.extraContextProviders.push(provider);
  }

  private _isOwnIngestUrl(rawUrl: string): boolean {
    if (!this.credentials || !rawUrl) return false;
    return (
      rawUrl.startsWith(this.credentials.endpointUrl) ||
      rawUrl.startsWith(this.credentials.baseUrl + '/e')
    );
  }

  /** The scope that setters and captures act on: the one of the innermost `withScope` callback. */
  public currentScope(): Scope {
    return this.scopeStack[this.scopeStack.length - 1] || this.scope;
  }

  public withScope<T>(callback: (scope: Scope) => T): T {
    const depth = this.scopeStack.length;
    const forked = this.currentScope().clone();
    this.scopeStack.push(forked);
    try {
      return callback(forked);
    } finally {
      this.scopeStack.length = depth;
    }
  }

  /** Runs a hook of the application. A breadcrumb the hook causes would call the hook again. */
  private _callHook<T>(hook: () => T): T {
    const outer = this.inHook;
    this.inHook = true;
    try {
      return hook();
    } finally {
      this.inHook = outer;
    }
  }

  public addBreadcrumb(crumb: Breadcrumb, hint?: BreadcrumbHint): void {
    if (!this.enabled || this.closed || this.inHook) return;
    const rawMax = typeof this.options.maxBreadcrumbs === 'number' ? this.options.maxBreadcrumbs : MAX_BREADCRUMBS;
    const maxBreadcrumbs = Math.min(rawMax, MAX_BREADCRUMBS);
    if (maxBreadcrumbs <= 0) return;

    let finalCrumb: Breadcrumb | null = {
      ...crumb,
      timestamp: crumb.timestamp ?? nowSeconds(),
    };
    const beforeBreadcrumb = this.options.beforeBreadcrumb;
    if (typeof beforeBreadcrumb === 'function') {
      try {
        const given = finalCrumb;
        finalCrumb = this._callHook(() => beforeBreadcrumb(given, hint));
      } catch {
        // drop if hook throws
        return;
      }
    }
    if (!finalCrumb) return;
    // A breadcrumb says what happened on the page. It is kept after a `withScope` callback
    // returned, so it goes to the base scope as well as to the scopes of running callbacks.
    for (const scope of [this.scope, ...this.scopeStack]) scope.addBreadcrumb(finalCrumb, maxBreadcrumbs);
  }

  public lastEventId(): string | null {
    return this._lastEventId;
  }

  public captureException(error: unknown, hint?: EventHint): string | null {
    if (!this.enabled || this.closed || this.isCapturing) return null;
    this.isCapturing = true;
    try {
      const mechanism: Mechanism = hint?.mechanism || { type: 'generic', handled: true };
      const event = this._buildBaseEvent(
        hint?.level || hint?.captureContext?.level || 'error',
        hint,
      );
      const values = buildExceptionValues(error, mechanism, hint?.componentStack);
      // A thrown value without a stack of its own takes the frames of the synthetic exception.
      const primary = values[values.length - 1];
      const synthetic = hint?.syntheticException;
      if (!primary.stacktrace && synthetic && typeof synthetic.stack === 'string') {
        const frames = parseStack(synthetic.stack, { name: synthetic.name, message: synthetic.message });
        if (frames.length > 0) primary.stacktrace = { frames };
      }
      event.exception = { values };
      // If httpClientErrors attaches a message, mirror it on event.message.
      if (mechanism.type.startsWith('auto.http.client.') && isErrorLike(error) && error.message) {
        event.message = error.message;
      }
      attachDebugMeta(event);
      markCaptured(error);
      const eventId = this._processAndSend(event, { ...hint, originalException: hint?.originalException ?? error });
      if (eventId) markCaptured(error, eventId);
      return eventId;
    } catch (err) {
      if (this.options.debug) this.nativeWarn('[monitorio-browser] captureException failed:', err);
      return null;
    } finally {
      this.isCapturing = false;
    }
  }

  public captureMessage(
    message: string,
    levelOrContext?: SeverityLevel | CaptureContext,
    hint?: EventHint,
  ): string | null {
    if (!this.enabled || this.closed || this.isCapturing) return null;
    if (message === undefined || message === null) return null;
    this.isCapturing = true;
    try {
      let level: SeverityLevel = 'info';
      let captureContext: CaptureContext | undefined = hint?.captureContext;
      if (typeof levelOrContext === 'string') {
        level = normalizeLevel(levelOrContext, 'info');
      } else if (levelOrContext && typeof levelOrContext === 'object') {
        captureContext = levelOrContext;
        if (levelOrContext.level) level = normalizeLevel(levelOrContext.level, 'info');
      }
      if (hint?.level) level = normalizeLevel(hint.level, level);

      const event = this._buildBaseEvent(level, { ...hint, captureContext });
      event.message = truncate(safeString(message), MAX_VALUE_LEN);
      return this._processAndSend(event, { ...hint, captureContext });
    } catch (err) {
      if (this.options.debug) this.nativeWarn('[monitorio-browser] captureMessage failed:', err);
      return null;
    } finally {
      this.isCapturing = false;
    }
  }

  private _buildBaseEvent(level: SeverityLevel, hint?: EventHint): MonitorioEvent {
    const scope = hint?.captureContext ? this.currentScope().clone() : this.currentScope();
    if (hint?.captureContext) {
      scope.applyContext(hint.captureContext);
    }

    const eventId = generateEventId();
    const contexts: Record<string, Record<string, unknown>> = {
      ...collectBrowserContexts(),
    };
    for (const provider of this.extraContextProviders) {
      try {
        Object.assign(contexts, provider());
      } catch {
        // ignore
      }
    }
    for (const key of Object.keys(scope.contexts)) {
      contexts[key] = { ...(contexts[key] || {}), ...scope.contexts[key] };
    }
    if (hint?.contexts) {
      for (const key of Object.keys(hint.contexts)) {
        contexts[key] = { ...(contexts[key] || {}), ...hint.contexts[key] };
      }
    }

    const tags: Record<string, string> = { ...scope.tags, ...(hint?.tags || {}) };
    const extra: Record<string, unknown> = { ...scope.extra, ...(hint?.extra || {}) };

    const event: MonitorioEvent = {
      event_id: eventId,
      timestamp: nowSeconds(),
      level: normalizeLevel(level, 'error'),
      platform: 'javascript',
      environment: this.options.environment || 'production',
      sdk: {
        name: SDK_NAME,
        version: SDK_VERSION,
        integrations: this.integrations.slice(),
        packages: [{ name: `npm:${SDK_PACKAGE}`, version: SDK_VERSION }],
      },
    };

    if (this.options.release) event.release = this.options.release;
    if (hint?.logger) event.logger = hint.logger;

    const req = hint?.request || collectRequestInfo(this.options.sendDefaultPii === true);
    if (req) event.request = req;

    if (scope.transaction) event.transaction = scope.transaction;

    if (Object.keys(contexts).length > 0) event.contexts = contexts;
    if (scope.user) event.user = { ...scope.user };
    if (Object.keys(tags).length > 0) event.tags = tags;
    if (Object.keys(extra).length > 0) event.extra = extra;
    if (scope.breadcrumbs.length > 0) event.breadcrumbs = scope.breadcrumbs.slice();
    if (scope.fingerprint && scope.fingerprint.length > 0) {
      event.fingerprint = scope.fingerprint.slice();
    }

    return event;
  }

  private _processAndSend(event: MonitorioEvent, hint: EventHint): string | null {
    const sampleRate = this.sampleRate;
    if (sampleRate < 1) {
      if (sampleRate <= 0 || Math.random() >= sampleRate) {
        if (this.options.debug) this.nativeWarn('[monitorio-browser] Event dropped by sampleRate.');
        return null;
      }
    }

    if (shouldFilterEvent(event, this.options)) {
      if (this.options.debug) this.nativeWarn('[monitorio-browser] Event dropped by filters.');
      return null;
    }

    if (this.options.dedupe !== false && isDuplicateEvent(event, this.lastEvent)) {
      if (this.options.debug) this.nativeWarn('[monitorio-browser] Duplicate event dropped.');
      return null;
    }

    const beforeSend = this.options.beforeSend;
    if (typeof beforeSend === 'function') {
      let modified: MonitorioEvent | null | Promise<MonitorioEvent | null>;
      try {
        const given = event;
        modified = this._callHook(() => beforeSend(given, hint));
      } catch (err) {
        if (this.options.debug) this.nativeWarn('[monitorio-browser] beforeSend threw:', err);
        return null;
      }

      if (modified && typeof (modified as Promise<MonitorioEvent | null>).then === 'function') {
        this._lastEventId = event.event_id;
        const pending = this._withDeadline(modified as Promise<MonitorioEvent | null>)
          .then((resolved) => {
            if (!resolved) return;
            this.lastEvent = resolved;
            const sendPromise = this.transport?.send(resolved);
            return sendPromise || undefined;
          })
          .catch((err) => {
            if (this.options.debug) this.nativeWarn('[monitorio-browser] async beforeSend failed:', err);
          })
          .finally(() => {
            this.pendingTasks.delete(pending);
          });
        this.pendingTasks.add(pending);
        return event.event_id;
      }

      if (!modified) {
        if (this.options.debug) this.nativeWarn('[monitorio-browser] Event dropped by beforeSend.');
        return null;
      }
      event = modified as MonitorioEvent;
    }

    this.lastEvent = event;
    this._lastEventId = event.event_id;
    const sendPromise = this.transport?.send(event);
    if (sendPromise) {
      const tracked = sendPromise.finally(() => {
        this.pendingTasks.delete(tracked);
      });
      this.pendingTasks.add(tracked);
    }
    return event.event_id;
  }

  /**
   * An async `beforeSend` that never settles would keep `flush()` and `close()` waiting for
   * ever. After the deadline its event is dropped.
   */
  private _withDeadline<T>(hook: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = this.nativeSetTimeout(
        () => reject(new Error(`beforeSend did not settle within ${this.hookTimeoutMs} ms; event dropped`)),
        this.hookTimeoutMs,
      );
      // In Node.js a hook that is still pending must not keep the process alive.
      (timer as { unref?: () => void }).unref?.();
      const done = () => clearTimeout(timer);
      hook.then(resolve, reject).then(done, done);
    });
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
      timer = this.nativeSetTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([allTasks, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  public teardown(): void {
    this.closed = true;
    for (let i = this.teardowns.length - 1; i >= 0; i--) {
      try {
        this.teardowns[i]();
      } catch {
        // ignore
      }
    }
    this.teardowns = [];
    if (getActiveClient() === this) {
      setActiveClient(null);
    }
  }

  public async close(timeoutMs?: number): Promise<boolean> {
    const wasClosed = this.closed;
    this.teardown();
    if (wasClosed) return true;
    return this.flush(timeoutMs);
  }
}
