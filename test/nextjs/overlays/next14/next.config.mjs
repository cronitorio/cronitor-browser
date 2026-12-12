import { withMonitorioConfig } from '@monitorio/browser/nextjs/config';

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  experimental: {
    // Next.js 14 loads `instrumentation.ts` only behind this flag. It became
    // the default (and the flag went away) in Next.js 15.
    instrumentationHook: true,
  },
};

export default withMonitorioConfig(nextConfig, {
  appKey: 'app_0123456789abcdef',
  apiKey: '0'.repeat(32),
  apiUrl: process.env.MONITORIO_INGEST_URL,
  release: process.env.NEXT_PUBLIC_RELEASE,
  failOnError: true,
});
