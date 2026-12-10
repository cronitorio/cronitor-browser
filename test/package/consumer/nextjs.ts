// A strict TypeScript consumer of `cronitor-browser/nextjs`, as in instrumentation-client.ts.
import * as Cronitor from 'cronitor-browser/nextjs';
import type { CronitorBrowserOptions } from 'cronitor-browser/nextjs';

const options: CronitorBrowserOptions = { ingestKey: '0'.repeat(32), environment: 'test' };
Cronitor.init(options);

export const onRouterTransitionStart: (href: string, navigationType?: string) => void =
  Cronitor.onRouterTransitionStart;
export const boundary: typeof Cronitor.ErrorBoundary = Cronitor.ErrorBoundary;
export const eventId: string | null = Cronitor.captureException(new Error('typed'));

// @ts-expect-error the href is a string
Cronitor.onRouterTransitionStart(42);
