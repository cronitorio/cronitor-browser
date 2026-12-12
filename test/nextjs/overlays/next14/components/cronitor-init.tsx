'use client';

// Next.js 14 has no `instrumentation-client.ts` (it arrived in 15.3), and the
// README shows no other place for the browser init. A client component that is
// rendered by the root layout and initialises the SDK when its module loads in
// the browser is the usual pattern there.
import * as Cronitor from '@monitorio/browser/nextjs';

if (typeof window !== 'undefined') {
  Cronitor.init({
    ingestKey: process.env.NEXT_PUBLIC_CRONITOR_INGEST_KEY,
    ingestUrl: process.env.NEXT_PUBLIC_CRONITOR_INGEST_URL,
    release: process.env.NEXT_PUBLIC_RELEASE,
    environment: process.env.NODE_ENV,
  });
}

export function CronitorInit() {
  return null;
}
