import { withCronitorConfig } from 'cronitor-browser/nextjs/config';

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
};

export default withCronitorConfig(nextConfig, {
  appKey: 'app_0123456789abcdef',
  apiKey: '0'.repeat(32),
  apiUrl: process.env.CRONITOR_INGEST_URL,
  release: process.env.NEXT_PUBLIC_RELEASE,
  failOnError: true,
});
