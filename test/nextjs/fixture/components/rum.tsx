'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useMonitorio } from '@monitorio/browser/nextjs/rum';

// RUM for the pages under /rum (App Router) and /rum-pages (Pages Router). The events go to
// the local sink. The scenario id stays in the URL of each event, so the runner finds them.
export function Rum() {
  useMonitorio('c'.repeat(32), {
    ingestionHost: process.env.NEXT_PUBLIC_MONITORIO_INGEST_URL,
    includeURLQueryParams: ['case'],
    autoTrackCoreWebVitals: false,
    // As from an optional prop or variable: the hook keeps its default, 'history'.
    trackMode: undefined,
    // The runner drives an automated browser, which RUM skips unless debug is on.
    debug: true,
  });
  return null;
}

export function RumLink({ to, id }: { to: string; id: string }) {
  const [href, setHref] = useState<string | null>(null);
  useEffect(() => {
    setHref(`${to}${window.location.search}`);
  }, [to]);
  return href ? (
    <Link id={id} href={href} prefetch={false}>
      go to {to}
    </Link>
  ) : null;
}
