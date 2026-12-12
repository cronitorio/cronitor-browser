import type { NextConfig } from 'next';
import { withMonitorioConfig } from '@monitorio/browser/nextjs/config';

const nextConfig: NextConfig = {
  poweredByHeader: false,
};

const config: NextConfig = withMonitorioConfig(nextConfig, {
  appKey: 'app_0123456789abcdef',
  apiKey: '0'.repeat(32),
  apiUrl: process.env.MONITORIO_INGEST_URL,
  release: process.env.NEXT_PUBLIC_RELEASE,
  failOnError: true,
});

export default config;
