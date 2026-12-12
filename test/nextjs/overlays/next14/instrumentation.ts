// Server and Edge init on Next.js 14. Next.js 14 calls `register()` only: it
// has no `onRequestError` hook (and no `Instrumentation` type), so there is
// nothing else to export here.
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
