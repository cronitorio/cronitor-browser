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

export function init(options: CronitorBrowserOptions = {}): CronitorClient {
  const client = reactInit(options);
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
