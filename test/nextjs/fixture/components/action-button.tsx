'use client';

import { useState } from 'react';
import { failingAction } from '../app/actions/actions';
import { caseId } from './case-id';

// Calls a server action that throws. The rejection is handled here, so the
// browser reports nothing: only the server sees an unhandled error.
// The same call without a catch: the rejection is unhandled in the browser.
export function UnhandledActionButton() {
  return (
    <button
      id="trigger"
      onClick={() => {
        void failingAction(caseId());
      }}
    >
      call server action, do not catch
    </button>
  );
}

export function ActionButton() {
  const [result, setResult] = useState('idle');
  return (
    <>
      <button
        id="trigger"
        onClick={async () => {
          try {
            await failingAction(caseId());
            setResult('resolved');
          } catch {
            setResult('rejected');
          }
        }}
      >
        call server action
      </button>
      <p id="action-result">{result}</p>
    </>
  );
}
