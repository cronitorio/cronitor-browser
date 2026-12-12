import {
  captureException as browserCaptureException,
  captureMessage as browserCaptureMessage,
  setUser,
  setTag,
  setTags,
  setContext,
  setExtra,
  setExtras,
  addBreadcrumb,
  withScope,
  flush,
  close,
  lastEventId,
  _getActiveClient,
  type CaptureContext,
  type MonitorioBrowserOptions,
  type MonitorioClient,
  type EventHint,
  type SeverityLevel,
} from './index.js';
import { filterUrlQuery } from './context.js';
import { init as reactInit, ErrorBoundary, reactErrorHandler, withErrorBoundary } from './react.js';

let lastKnownRoute = '';

// One client navigation reaches the SDK twice: through `onRouterTransitionStart`
// and through the history instrumentation of the browser core (pushState,
// popstate). The two must leave one breadcrumb.
/**
 * Where the router said it is going, filtered like the breadcrumb of the
 * history instrumentation. The history change to it is the same navigation
 * (link, router.push).
 */
let pendingTransitionTo: string | null = null;
/** The last breadcrumb of the history instrumentation. On back/forward it comes before the router's call. */
let lastHistoryNavigation: { to: string; data: Record<string, unknown> } | null = null;
/** True while `onRouterTransitionStart` adds its own breadcrumb. */
let addingTransitionBreadcrumb = false;

/** The route as the history instrumentation writes it: path, query and hash. Next.js passes a full URL on back/forward. */
function routeOf(href: string): string {
  if (typeof location === 'undefined' || !href) return href;
  try {
    const url = new URL(href, location.href);
    return url.origin === location.origin ? `${url.pathname}${url.search}${url.hash}` : href;
  } catch {
    return href;
  }
}

function currentRoute(): string {
  if (typeof location === 'undefined') return '';
  return `${location.pathname || ''}${location.search || ''}${location.hash || ''}`;
}

/**
 * True for the copy of a server error that Next.js hands to the browser. When
 * a Server Component or a Server Action throws, the browser gets an error with
 * a `digest` and, in a production build, a placeholder message and no stack.
 * `app/error.js`, an error boundary or an unhandled rejection would report
 * that copy next to the real error, which the server reports through
 * `onRequestError`; all the copies would also land in one group.
 */
function isServerErrorCopy(error: unknown): boolean {
  return error !== null && typeof error === 'object' && typeof (error as { digest?: unknown }).digest === 'string';
}

/**
 * Next.js 15 and later call `onRequestError` on the server. Next.js 14 has no
 * such hook: there the copy in the browser is the only report of the error.
 * The browser runtime of Next.js publishes its version as `window.next.version`.
 */
function serverReportsRequestErrors(): boolean {
  const version = (globalThis as { next?: { version?: unknown } }).next?.version;
  if (typeof version !== 'string') return true;
  const major = parseInt(version, 10);
  return !(major < 15);
}

export function init(options: MonitorioBrowserOptions = {}): MonitorioClient {
  const userBeforeSend = options.beforeSend;
  const userBeforeBreadcrumb = options.beforeBreadcrumb;
  pendingTransitionTo = null;
  lastHistoryNavigation = null;
  const client = reactInit({
    ...options,
    beforeBreadcrumb(crumb, hint) {
      if (crumb.category === 'navigation' && !addingTransitionBreadcrumb) {
        const to = crumb.data && typeof crumb.data.to === 'string' ? crumb.data.to : null;
        if (to !== null && to === pendingTransitionTo) {
          // `onRouterTransitionStart` has recorded this navigation.
          pendingTransitionTo = null;
          return null;
        }
        pendingTransitionTo = null;
        lastHistoryNavigation = to !== null && crumb.data ? { to, data: crumb.data } : null;
      }
      return typeof userBeforeBreadcrumb === 'function' ? userBeforeBreadcrumb(crumb, hint) : crumb;
    },
    beforeSend(event, hint) {
      if (isServerErrorCopy(hint?.originalException) && serverReportsRequestErrors()) return null;
      return typeof userBeforeSend === 'function' ? userBeforeSend(event, hint) : event;
    },
  });
  client.addIntegrationName('Nextjs');
  client.scope.setTag('runtime', 'browser');
  if (typeof location !== 'undefined') {
    lastKnownRoute = currentRoute();
  }
  return client;
}

const WARNED_SERVER_USE = Symbol.for('monitorio.nextjs.warnedServerUse');

/**
 * This entry reports from the browser. Next.js also loads it on the server
 * (it renders client components there), where no client is initialised and a
 * capture call returns null. Server code that imports it by mistake would
 * lose its reports without a word: say so, once per runtime.
 */
function warnIfOnServer(method: string): void {
  if (typeof window !== 'undefined' || _getActiveClient()) return;
  const g = globalThis as Record<symbol, unknown>;
  if (g[WARNED_SERVER_USE]) return;
  g[WARNED_SERVER_USE] = true;
  console.warn(
    `[monitorio-browser/nextjs] ${method}() was called on the server and sent nothing: this entry reports ` +
      'from the browser only. In server code (route handlers, Server Components, Server Actions, middleware, ' +
      "instrumentation.js) import from '@monitorio/browser/nextjs/server'.",
  );
}

export function captureException(error: unknown, hint?: EventHint): string | null {
  warnIfOnServer('captureException');
  return browserCaptureException(error, hint);
}

export function captureMessage(
  message: string,
  levelOrContext?: SeverityLevel | CaptureContext,
  hint?: EventHint,
): string | null {
  warnIfOnServer('captureMessage');
  return browserCaptureMessage(message, levelOrContext, hint);
}

/**
 * Next.js instrumentation-client.js hook:
 *   export { onRouterTransitionStart } from '@monitorio/browser/nextjs';
 */
export function onRouterTransitionStart(href: string, navigationType?: string): void {
  const client = _getActiveClient();
  if (!client || !client.enabled) return;

  const from = lastKnownRoute || currentRoute();
  const to = routeOf(href) || currentRoute();
  if (!to || from === to) return;
  lastKnownRoute = to;

  // The breadcrumbs carry the routes with their query filtered (see sendDefaultPii).
  const sendDefaultPii = client.options.sendDefaultPii === true;
  const safeFrom = filterUrlQuery(from, sendDefaultPii);
  const safeTo = filterUrlQuery(to, sendDefaultPii);

  const recorded = lastHistoryNavigation;
  lastHistoryNavigation = null;
  if (recorded && recorded.to === safeTo && currentRoute() === to) {
    // Back or forward: the URL has changed already and the history
    // instrumentation has recorded the navigation. Say what kind it was on
    // that breadcrumb instead of adding a second one.
    if (navigationType) recorded.data.navigationType = navigationType;
    return;
  }

  pendingTransitionTo = safeTo;
  addingTransitionBreadcrumb = true;
  try {
    client.addBreadcrumb({
      category: 'navigation',
      data: {
        from: safeFrom,
        to: safeTo,
        ...(navigationType ? { navigationType } : {}),
      },
    });
  } finally {
    addingTransitionBreadcrumb = false;
  }
}

export {
  ErrorBoundary,
  reactErrorHandler,
  withErrorBoundary,
  setUser,
  setTag,
  setTags,
  setContext,
  setExtra,
  setExtras,
  addBreadcrumb,
  withScope,
  flush,
  close,
  lastEventId,
};

export type {
  ErrorBoundaryProps,
  FallbackRender,
  FallbackRenderProps,
  React19ErrorInfo,
} from './react.js';

export type {
  Breadcrumb,
  BreadcrumbHint,
  CaptureContext,
  MonitorioBrowserOptions,
  MonitorioEvent,
  DebugImage,
  EventHint,
  ExceptionValue,
  Mechanism,
  RequestInfo,
  Scope,
  SdkInfo,
  SeverityLevel,
  StackFrame,
  TransportFn,
  TransportRequest,
  TransportResponse,
  User,
} from './index.js';
