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
} from './index';
import { init as reactInit, ErrorBoundary, reactErrorHandler, withErrorBoundary } from './react';

let lastKnownRoute = '';

function currentRoute(): string {
  if (typeof location === 'undefined') return '';
  return `${location.pathname || ''}${location.search || ''}${location.hash || ''}`;
}

function extractPathname(href: string): string {
  try {
    const base = typeof location !== 'undefined' && location.origin ? location.origin : 'http://localhost';
    return new URL(href, base).pathname;
  } catch {
    return href.split('?')[0].split('#')[0] || '/';
  }
}

export function init(options: CronitorBrowserOptions = {}): CronitorClient {
  const client = reactInit(options);
  client.addIntegrationName('Nextjs');
  client.scope.setTag('runtime', 'browser');
  if (typeof location !== 'undefined') {
    lastKnownRoute = currentRoute();
    if (location.pathname) {
      client.scope.setTransaction(location.pathname);
    }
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
  lastKnownRoute = to;

  client.addBreadcrumb({
    category: 'navigation',
    data: {
      from,
      to,
      ...(navigationType ? { navigationType } : {}),
    },
  });

  const pathname = extractPathname(to);
  if (pathname) {
    client.scope.setTransaction(pathname);
  }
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
} from './react';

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
} from './index';
