'use client';

// `app/global-error.js` as the README describes it. A global error page
// replaces the root layout, so it brings its own <html> and <body>.
import { useEffect } from 'react';
import { captureException } from 'cronitor-browser/nextjs';

export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    captureException(error);
  }, [error]);
  return (
    <html lang="en">
      <body>
        <p id="global-error">Something went wrong.</p>
      </body>
    </html>
  );
}
