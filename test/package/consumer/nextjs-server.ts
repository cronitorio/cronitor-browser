// A strict TypeScript consumer of `@monitorio/browser/nextjs/server`, as in instrumentation.ts.
import * as Monitorio from '@monitorio/browser/nextjs/server';
import type { NextRequestErrorContext, NextRequestInfo } from '@monitorio/browser/nextjs/server';

export function register(): void {
  Monitorio.init({ ingestKey: '0'.repeat(32), environment: 'test' });
}

export const onRequestError = Monitorio.onRequestError;

const request: NextRequestInfo = { path: '/orders?page=2', method: 'GET', headers: { accept: ['a', 'b'] } };
const context: NextRequestErrorContext = { routerKind: 'App Router', routePath: '/orders', routeType: 'render' };
export const reported: Promise<void> = Monitorio.onRequestError(new Error('typed'), request, context);
export const eventId: string | null = Monitorio.captureMessage('typed', 'warning');

// @ts-expect-error the context is required
Monitorio.onRequestError(new Error('typed'), request);
