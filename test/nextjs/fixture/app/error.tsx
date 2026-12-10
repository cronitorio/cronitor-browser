'use client';

// `app/error.js` as the README describes it.
import { useEffect } from 'react';
import { captureException } from 'cronitor-browser/nextjs';

export default function Error({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    captureException(error);
  }, [error]);
  return <p id="app-error">Something went wrong.</p>;
}
