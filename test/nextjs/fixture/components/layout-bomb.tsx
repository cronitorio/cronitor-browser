'use client';

import { useState } from 'react';
import { caseId } from './case-id';

// Rendered by the root layout, outside of every `error.tsx` boundary. An error
// thrown here can only be handled by `app/global-error.tsx`.
export function LayoutBomb() {
  const [armed, setArmed] = useState(false);
  if (armed) {
    throw new Error(`layout render boom ${caseId()}`);
  }
  return (
    <button id="layout-bomb" onClick={() => setArmed(true)}>
      throw in root layout
    </button>
  );
}
