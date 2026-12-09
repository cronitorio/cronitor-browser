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
} from './types';
import { SDK_NAME, SDK_VERSION } from './version';
import { resolveCredentials, type ResolvedCredentials } from './protocol';
import { BrowserTransport } from './transport';
import { Scope } from './scope';
import { buildExceptionValues } from './client';
import { attachDebugMeta } from './debug-ids-runtime';
import { isDuplicateEvent, shouldFilterEvent } from './dedupe';
import { generateEventId, normalizeLevel, nowSeconds, safeString, truncate } from './serialize';

const SERVER_STATE_KEY = Symbol.for('cronitor.nextjs.server.state');
const SENSITIVE_HEADERS = new Set([
  'cookie',
  'set-cookie',
  'authorization',
  'proxy-authorization',
  'x-api-key',
]);

const NEXT_SERVER_PATH_RE = /(?:^|[/\\])\.next[/\\](server[/\\].+)$/;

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
    if (SENSITIVE_HEADERS.has(lower)) {
      out[lower] = '[Filtered]';
    } else {
      out[lower] = Array.isArray(val) ? val.join(', ') : String(val);
    }
  }
  return out;
}

function buildNextRequestInfo(request: NextRequestInfo): RequestInfo {
  const headers = filterRequestHeaders(request.headers);
  const rawPath = request.path || '/';
  const qIdx = rawPath.indexOf('?');
  const queryString = qIdx >= 0 ? rawPath.slice(qIdx + 1) : undefined;
  const host = headers['x-forwarded-host'] || headers['host'];
  const proto = headers['x-forwarded-proto'] || 'http';
  const url = host ? `${proto}://${host}${rawPath}` : rawPath;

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
  public readonly scope = new Scope();
  private activeScope: Scope | null = null;
  private transport: BrowserTransport | null = null;
  private lastEvent: CronitorEvent | null = null;
  private _lastEventId: string | null = null;
  private pendingTasks = new Set<Promise<void>>();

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

  private currentScope(): Scope {
    return this.activeScope || this.scope;
  }

  public withScope<T>(callback: (scope: Scope) => T): T {
    const parent = this.currentScope();
    const forked = parent.clone();
    this.activeScope = forked;
    try {
      return callback(forked);
    } finally {
      this.activeScope = parent === this.scope ? null : parent;
    }
  }

  public addBreadcrumb(crumb: Breadcrumb, hint?: BreadcrumbHint): void {
    if (!this.enabled) return;
    const max = typeof this.options.maxBreadcrumbs === 'number' ? this.options.maxBreadcrumbs : 100;
    if (max <= 0) return;
    let finalCrumb: Breadcrumb | null = { ...crumb, timestamp: crumb.timestamp ?? nowSeconds() };
    if (typeof this.options.beforeBreadcrumb === 'function') {
      try {
        finalCrumb = this.options.beforeBreadcrumb(finalCrumb, hint);
      } catch {
        return;
      }
    }
    if (finalCrumb) this.currentScope().addBreadcrumb(finalCrumb, max);
  }

  public lastEventId(): string | null {
    return this._lastEventId;
  }

  public captureException(error: unknown, hint?: EventHint): string | null {
    if (!this.enabled) return null;
    try {
      const mechanism = hint?.mechanism || { type: 'generic', handled: true };
      const event = this._buildBaseEvent(hint?.level || hint?.captureContext?.level || 'error', hint);
      event.exception = {
        values: buildExceptionValues(error, mechanism, hint?.componentStack),
      };
      attachDebugMeta(event);
      rewriteEventFrames(event);
      return this._sendEvent(event, { ...hint, originalException: hint?.originalException ?? error });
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
    const scope = hint?.captureContext ? this.currentScope().clone() : this.currentScope();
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
    if (scope.user) event.user = { ...scope.user };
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
    if (this.options.dedupe !== false && isDuplicateEvent(event, this.lastEvent)) return null;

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
            this.lastEvent = resolved;
            return this.transport?.send(resolved) || undefined;
          })
          .catch(() => undefined)
          .finally(() => {
            this.pendingTasks.delete(pending);
          });
        this.pendingTasks.add(pending);
        return event.event_id;
      }
      if (!modified) return null;
      event = modified as CronitorEvent;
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

  public async flush(timeoutMs = 2000): Promise<boolean> {
    if (!this.transport) return true;
    const allTasks = Promise.all(Array.from(this.pendingTasks)).then(() =>
      this.transport ? this.transport.flush(timeoutMs) : true,
    );
    if (!timeoutMs || timeoutMs <= 0) return false;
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

function getServerState(): { client: NextServerClient | null } {
  const g = globalThis as Record<symbol, { client: NextServerClient | null } | undefined>;
  if (!g[SERVER_STATE_KEY]) {
    g[SERVER_STATE_KEY] = { client: null };
  }
  return g[SERVER_STATE_KEY]!;
}

export function init(options: CronitorBrowserOptions = {}): NextServerClient {
  const client = new NextServerClient(options);
  getServerState().client = client;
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
  getServerState().client?.scope.setUser(user);
}

export function setTag(key: string, value: string): void {
  getServerState().client?.scope.setTag(key, value);
}

export function setTags(tags: Record<string, string>): void {
  getServerState().client?.scope.setTags(tags);
}

export function setContext(name: string, context: Record<string, unknown> | null): void {
  getServerState().client?.scope.setContext(name, context);
}

export function setExtra(key: string, value: unknown): void {
  getServerState().client?.scope.setExtra(key, value);
}

export function setExtras(extras: Record<string, unknown>): void {
  getServerState().client?.scope.setExtras(extras);
}

export function addBreadcrumb(breadcrumb: Breadcrumb, hint?: BreadcrumbHint): void {
  getServerState().client?.addBreadcrumb(breadcrumb, hint);
}

export function withScope<T>(callback: (scope: Scope) => T): T {
  const client = getServerState().client;
  if (!client) return callback(new Scope());
  return client.withScope(callback);
}

export function flush(timeoutMs = 2000): Promise<boolean> {
  const client = getServerState().client;
  return client ? client.flush(timeoutMs) : Promise.resolve(true);
}

export function close(timeoutMs = 2000): Promise<boolean> {
  const state = getServerState();
  const client = state.client;
  state.client = null;
  return client ? client.flush(timeoutMs) : Promise.resolve(true);
}

export function lastEventId(): string | null {
  return getServerState().client?.lastEventId() ?? null;
}

/**
 * Next.js instrumentation.js onRequestError hook for both Node.js and Edge runtimes.
 * Awaits envelope delivery so the edge runtime does not drop the request.
 */
export async function onRequestError(
  error: unknown,
  request: NextRequestInfo,
  context: NextRequestErrorContext,
): Promise<boolean> {
  const client = getServerState().client;
  if (!client || !client.enabled) return true;

  const method = (request?.method || 'GET').toUpperCase();
  const rawPath = request?.path || '/';
  const route = context?.routePath || rawPath.split('?')[0] || '/';
  const reqInfo = buildNextRequestInfo(request || { path: '/', method: 'GET', headers: {} });

  const nextjsCtx: Record<string, unknown> = {
    request_path: rawPath,
    route_type: context?.routeType,
    router_kind: context?.routerKind,
    router_path: context?.routePath,
  };
  if (context?.renderSource) nextjsCtx.render_source = context.renderSource;
  if (context?.revalidateReason) nextjsCtx.revalidate_reason = context.revalidateReason;

  client.withScope((scope) => {
    scope.setTransaction(`${method} ${route}`);
    client.captureException(error, {
      mechanism: {
        type: 'auto.function.nextjs.on_request_error',
        handled: false,
      },
      request: reqInfo,
      contexts: {
        nextjs: nextjsCtx,
      },
    });
  });

  return client.flush(2000);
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
} from './types';
