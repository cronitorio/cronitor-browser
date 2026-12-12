// Server and Edge init, as the README describes it, in TypeScript. The only
// addition is `ingestUrl`, which points the SDK at the local sink of the test
// runner.
import type { Instrumentation } from 'next';
import * as Cronitor from '@monitorio/browser/nextjs/server';

export function register() {
  Cronitor.init({
    ingestKey: process.env.CRONITOR_INGEST_KEY,
    ingestUrl: process.env.CRONITOR_INGEST_URL,
    release: process.env.NEXT_PUBLIC_RELEASE,
    environment: process.env.NODE_ENV,
  });
  // Process-wide data: set right after init(), it belongs on every event.
  Cronitor.setTag('deployment', 'fixture');
}

// Typed the way the Next.js documentation types this hook. `next build` type
// checks it, so the SDK's hook has to be assignable to the Next.js type.
export const onRequestError: Instrumentation.onRequestError = Cronitor.onRequestError;
