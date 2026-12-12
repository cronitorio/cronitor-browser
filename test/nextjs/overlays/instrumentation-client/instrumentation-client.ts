// Browser init, as the README describes it. The only addition is `ingestUrl`,
// which points the SDK at the local sink of the test runner.
import * as Cronitor from '@monitorio/browser/nextjs';

Cronitor.init({
  ingestKey: process.env.NEXT_PUBLIC_CRONITOR_INGEST_KEY,
  ingestUrl: process.env.NEXT_PUBLIC_CRONITOR_INGEST_URL,
  release: process.env.NEXT_PUBLIC_RELEASE,
  environment: process.env.NODE_ENV,
});

export const onRouterTransitionStart = Cronitor.onRouterTransitionStart;
