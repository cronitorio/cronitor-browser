/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  experimental: {
    // Next.js 14 loads `instrumentation.ts` only behind this flag. It became
    // the default (and the flag went away) in Next.js 15.
    instrumentationHook: true,
  },
};

export default nextConfig;
