// A strict TypeScript consumer of `@monitorio/browser/nextjs/server`, as in instrumentation.ts.
import * as Cronitor from '@monitorio/browser/nextjs/server';
import type { NextRequestErrorContext, NextRequestInfo } from '@monitorio/browser/nextjs/server';

export function register(): void {
  Cronitor.init({ ingestKey: '0'.repeat(32), environment: 'test' });
}

export const onRequestError = Cronitor.onRequestError;

const request: NextRequestInfo = { path: '/orders?page=2', method: 'GET', headers: { accept: ['a', 'b'] } };
const context: NextRequestErrorContext = { routerKind: 'App Router', routePath: '/orders', routeType: 'render' };
export const reported: Promise<void> = Cronitor.onRequestError(new Error('typed'), request, context);
export const eventId: string | null = Cronitor.captureMessage('typed', 'warning');

// @ts-expect-error the context is required
Cronitor.onRequestError(new Error('typed'), request);
