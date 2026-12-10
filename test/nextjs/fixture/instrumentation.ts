// Server and Edge init, as the README describes it. The only addition is
// `ingestUrl`, which points the SDK at the local sink of the test runner.
import * as Cronitor from 'cronitor-browser/nextjs/server';

export function register() {
  Cronitor.init({
    ingestKey: process.env.CRONITOR_INGEST_KEY,
    ingestUrl: process.env.CRONITOR_INGEST_URL,
    release: process.env.NEXT_PUBLIC_RELEASE,
    environment: process.env.NODE_ENV,
  });
}

export const onRequestError = Cronitor.onRequestError;
