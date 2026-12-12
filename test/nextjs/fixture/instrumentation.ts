// Server and Edge init, as the README describes it, in TypeScript. The only
// addition is `ingestUrl`, which points the SDK at the local sink of the test
// runner.
import type { Instrumentation } from 'next';
import * as Monitorio from '@monitorio/browser/nextjs/server';

export function register() {
  Monitorio.init({
    ingestKey: process.env.MONITORIO_INGEST_KEY,
    ingestUrl: process.env.MONITORIO_INGEST_URL,
    release: process.env.NEXT_PUBLIC_RELEASE,
    environment: process.env.NODE_ENV,
  });
  // Process-wide data: set right after init(), it belongs on every event.
  Monitorio.setTag('deployment', 'fixture');
}

// Typed the way the Next.js documentation types this hook. `next build` type
// checks it, so the SDK's hook has to be assignable to the Next.js type.
export const onRequestError: Instrumentation.onRequestError = Monitorio.onRequestError;
