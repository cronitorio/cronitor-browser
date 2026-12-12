'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import * as Monitorio from '@monitorio/browser/nextjs';
import { caseId } from './case-id';

export function ThrowInHandler() {
  return (
    <button
      id="trigger"
      onClick={() => {
        throw new Error(`handler boom ${caseId()}`);
      }}
    >
      throw in event handler
    </button>
  );
}

function Bomb(): never {
  throw new Error(`render boom ${caseId()}`);
}

function ArmedBomb() {
  const [armed, setArmed] = useState(false);
  return (
    <>
      {armed ? <Bomb /> : null}
      <button id="trigger" onClick={() => setArmed(true)}>
        throw during render
      </button>
    </>
  );
}

// Render error inside the SDK's React error boundary.
export function ThrowInRenderWithBoundary() {
  return (
    <Monitorio.ErrorBoundary
      fallback={({ eventId }) => (
        <p id="boundary-fallback" data-event-id={eventId ?? ''}>
          boundary fallback
        </p>
      )}
    >
      <ArmedBomb />
    </Monitorio.ErrorBoundary>
  );
}

// Render error with no boundary of its own: Next.js shows `app/error.tsx`.
export function ThrowInRender() {
  return <ArmedBomb />;
}

export function RejectPromise() {
  return (
    <button
      id="trigger"
      onClick={() => {
        void Promise.reject(new Error(`rejection boom ${caseId()}`));
      }}
    >
      reject a promise
    </button>
  );
}

export function CaptureMessage() {
  return (
    <button
      id="trigger"
      onClick={() => {
        Monitorio.captureMessage(`client message ${caseId()}`, {
          level: 'warning',
          tags: { feature: 'cart' },
        });
      }}
    >
      capture a message
    </button>
  );
}

export function NavigateLink() {
  const [href, setHref] = useState<string | null>(null);
  useEffect(() => {
    setHref(`/client/nav/target${window.location.search}`);
  }, []);
  return href ? (
    <Link id="nav-link" href={href} prefetch={false}>
      go to target
    </Link>
  ) : null;
}

export function NavigationTarget() {
  return (
    <>
      <h1 id="nav-target">navigation target</h1>
      <CaptureMessage />
    </>
  );
}
