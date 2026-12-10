import {
  captureException,
  captureMessage,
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
  type CronitorBrowserOptions,
  type CronitorClient,
} from './index.js';
import { init as reactInit, ErrorBoundary, reactErrorHandler, withErrorBoundary } from './react.js';

let lastKnownRoute = '';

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

export function init(options: CronitorBrowserOptions = {}): CronitorClient {
  const userBeforeSend = options.beforeSend;
  const client = reactInit({
    ...options,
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

/**
 * Next.js instrumentation-client.js hook:
 *   export { onRouterTransitionStart } from 'cronitor-browser/nextjs';
 */
export function onRouterTransitionStart(href: string, navigationType?: string): void {
  const client = _getActiveClient();
  if (!client || !client.enabled) return;

  const from = lastKnownRoute || currentRoute();
  const to = href || currentRoute();
  if (!to || from === to) return;
  lastKnownRoute = to;

  client.addBreadcrumb({
    category: 'navigation',
    data: {
      from,
      to,
      ...(navigationType ? { navigationType } : {}),
    },
  });
}

export {
  ErrorBoundary,
  reactErrorHandler,
  withErrorBoundary,
  captureException,
  captureMessage,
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
  CronitorBrowserOptions,
  CronitorEvent,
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
