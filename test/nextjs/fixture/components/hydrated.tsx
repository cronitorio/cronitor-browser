'use client';

import { useEffect } from 'react';

// Marks the document once React has hydrated, so the test runner does not
// click a button before its handler exists.
export function Hydrated() {
  useEffect(() => {
    document.documentElement.dataset.hydrated = 'true';
  }, []);
  return null;
}
