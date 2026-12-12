import * as React from 'react';
import {
  init as coreInit,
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
  _getCapturedEventId,
  _markCaptured,
  _wasCaptured,
  type MonitorioBrowserOptions,
  type MonitorioClient,
  type Scope,
} from './index.js';

function registerReactContext(client: MonitorioClient | null): void {
  if (!client) return;
  client.addIntegrationName('React');
  if (React.version) {
    client.addContextProvider(() => ({ react: { version: React.version } }));
  }
}

export function init(options: MonitorioBrowserOptions = {}): MonitorioClient {
  const client = coreInit(options);
  registerReactContext(client);
  return client;
}

export interface FallbackRenderProps {
  error: unknown;
  componentStack: string;
  eventId: string | null;
  resetError: () => void;
}

export type FallbackRender = (props: FallbackRenderProps) => React.ReactNode;

export interface ErrorBoundaryProps {
  fallback?: React.ReactNode | FallbackRender;
  onError?: (error: unknown, componentStack: string, eventId: string | null) => void;
  onReset?: (error: unknown, componentStack: string | null, eventId: string | null) => void;
  beforeCapture?: (scope: Scope, error: unknown, componentStack: string | null) => void;
  showFallback?: boolean;
  handled?: boolean;
  children?: React.ReactNode;
}

interface ErrorBoundaryState {
  error: unknown;
  componentStack: string | null;
  eventId: string | null;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public state: ErrorBoundaryState = {
    error: null,
    componentStack: null,
    eventId: null,
  };

  public componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    const componentStack = errorInfo?.componentStack || '';
    const client = _getActiveClient();
    registerReactContext(client);

    const handled = this.props.handled ?? Boolean(this.props.fallback);
    const previousEventId = _getCapturedEventId(error);
    let eventId: string | null = previousEventId;
    if (!_wasCaptured(error)) {
      const capturedId = withScope((scope) => {
        if (React.version) {
          scope.setContext('react', { version: React.version });
        }
        if (typeof this.props.beforeCapture === 'function') {
          try {
            this.props.beforeCapture(scope, error, componentStack || null);
          } catch {
            // ignore user hook failure
          }
        }
        const id = captureException(error, {
          mechanism: { type: 'auto.function.react.error_boundary', handled },
          componentStack: componentStack || undefined,
        });
        _markCaptured(error, id);
        return id;
      });
      eventId = capturedId ?? previousEventId;
    } else if (!eventId) {
      eventId = lastEventId();
    }

    this.setState({ error, componentStack, eventId });
    if (typeof this.props.onError === 'function') {
      this.props.onError(error, componentStack, eventId);
    }
  }

  public resetError = (): void => {
    const { error, componentStack, eventId } = this.state;
    if (typeof this.props.onReset === 'function') {
      this.props.onReset(error, componentStack, eventId);
    }
    this.setState({ error: null, componentStack: null, eventId: null });
  };

  public render(): React.ReactNode {
    const { error, componentStack, eventId } = this.state;
    if (error && this.props.showFallback !== false) {
      const { fallback } = this.props;
      if (typeof fallback === 'function') {
        return (fallback as FallbackRender)({
          error,
          componentStack: componentStack || '',
          eventId,
          resetError: this.resetError,
        });
      }
      if (fallback !== undefined) {
        return fallback;
      }
      return null;
    }
    return this.props.children ?? null;
  }
}

export interface React19ErrorInfo {
  componentStack?: string;
  errorBoundary?: React.Component<unknown, unknown>;
}

/**
 * React 19 root error handler for createRoot(el, { onUncaughtError, onCaughtError, onRecoverableError }).
 */
export function reactErrorHandler(
  callback?: (error: unknown, errorInfo: React19ErrorInfo, eventId?: string | null) => void,
): (error: unknown, errorInfo: React19ErrorInfo) => void {
  return (error: unknown, errorInfo: React19ErrorInfo) => {
    const client = _getActiveClient();
    registerReactContext(client);

    const previousEventId = _getCapturedEventId(error);
    let eventId: string | null = previousEventId;
    if (!_wasCaptured(error)) {
      // React calls this handler before `componentDidCatch` of the boundary that caught the
      // error. The boundary then finds the event sent, so what it would say is said here.
      const boundary = errorInfo?.errorBoundary;
      const boundaryProps = boundary instanceof ErrorBoundary ? boundary.props : undefined;
      const handled = boundaryProps?.handled ?? (Boolean(callback) || Boolean(boundaryProps?.fallback));
      const capturedId = withScope((scope) => {
        if (React.version) {
          scope.setContext('react', { version: React.version });
        }
        const id = captureException(error, {
          mechanism: {
            type: 'auto.function.react.error_handler',
            handled,
          },
          componentStack: errorInfo?.componentStack || undefined,
        });
        _markCaptured(error, id);
        return id;
      });
      eventId = capturedId ?? previousEventId;
    } else if (!eventId) {
      eventId = lastEventId();
    }

    if (typeof callback === 'function') {
      callback(error, errorInfo, eventId);
    }
  };
}

// `object`, not `Record<string, unknown>`: props declared with an interface have no index signature.
export function withErrorBoundary<P extends object>(
  WrappedComponent: React.ComponentType<P>,
  errorBoundaryProps: ErrorBoundaryProps = {},
): React.FC<P> {
  const name = WrappedComponent.displayName || WrappedComponent.name || 'Component';
  const Wrapped: React.FC<P> = (props: P) =>
    React.createElement(
      ErrorBoundary,
      errorBoundaryProps,
      React.createElement(WrappedComponent, props),
    );
  Wrapped.displayName = `withErrorBoundary(${name})`;
  return Wrapped;
}

export {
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
