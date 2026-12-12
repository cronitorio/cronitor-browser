// A strict TypeScript consumer of `@monitorio/browser/nextjs`, as in instrumentation-client.ts.
import * as Monitorio from '@monitorio/browser/nextjs';
import type { MonitorioBrowserOptions } from '@monitorio/browser/nextjs';

const options: MonitorioBrowserOptions = { ingestKey: '0'.repeat(32), environment: 'test' };
Monitorio.init(options);

export const onRouterTransitionStart: (href: string, navigationType?: string) => void =
  Monitorio.onRouterTransitionStart;
export const boundary: typeof Monitorio.ErrorBoundary = Monitorio.ErrorBoundary;
export const eventId: string | null = Monitorio.captureException(new Error('typed'));

// @ts-expect-error the href is a string
Monitorio.onRouterTransitionStart(42);
