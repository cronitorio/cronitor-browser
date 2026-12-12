// A strict TypeScript consumer of `@monitorio/browser/react`. Typechecked, never run.
import * as React from 'react';
import {
  ErrorBoundary,
  captureException,
  init,
  reactErrorHandler,
  withErrorBoundary,
} from '@monitorio/browser/react';
import type { ErrorBoundaryProps, FallbackRenderProps } from '@monitorio/browser/react';

init({ ingestKey: '0'.repeat(32) });

const props: ErrorBoundaryProps = {
  fallback: (fallbackProps: FallbackRenderProps) =>
    React.createElement('button', { onClick: fallbackProps.resetError }, String(fallbackProps.eventId)),
  onError(error: unknown, componentStack: string, eventId: string | null) {
    captureException(error, { extra: { componentStack, eventId } });
  },
  beforeCapture(scope) {
    scope.setTag('boundary', 'app');
  },
  handled: true,
};

export const tree = React.createElement(ErrorBoundary, props, React.createElement('main'));
export const withElementFallback = React.createElement(ErrorBoundary, { fallback: React.createElement('p') });

// Props declared the two usual ways: a type alias and an interface.
type AliasProps = { label: string };
interface InterfaceProps {
  label: string;
}
const FromAlias = (aliasProps: AliasProps) => React.createElement('p', null, aliasProps.label);
const FromInterface = (interfaceProps: InterfaceProps) => React.createElement('p', null, interfaceProps.label);

export const WrappedAlias = withErrorBoundary(FromAlias, { fallback: null });
export const WrappedInterface = withErrorBoundary(FromInterface, { fallback: null });
export const rendered = React.createElement(WrappedInterface, { label: 'typed' });

export const onCaughtError = reactErrorHandler((error, errorInfo, eventId) => {
  const stack: string | undefined = errorInfo.componentStack;
  const id: string | null | undefined = eventId;
  return [error, stack, id];
});
export const onUncaughtError: (error: unknown, errorInfo: { componentStack?: string }) => void = reactErrorHandler();

// @ts-expect-error handled is a boolean
React.createElement(ErrorBoundary, { handled: 'yes' });
// @ts-expect-error the wrapped component needs its own props
React.createElement(WrappedAlias, {});
