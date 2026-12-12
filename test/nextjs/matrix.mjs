// Which Next.js majors are tested, with which React, and what each of them can
// do. A scenario names the features it needs; when a major lacks one, the
// scenario is left out of that major's list and the runner prints the reason.
//
// The package's peer range is `next >=14`. Majors 14, 15 and 16 are all the
// majors in that range that exist on the registry (checked 2026-12).
//
// Not covered on any major, because Next.js gives the SDK nothing to capture:
// - `proxy.ts` (Next.js 16, Node.js runtime) that throws. Next.js reports a
//   middleware error to `onRequestError` only from inside the Edge sandbox;
//   16.5.1 answers 500 for a throwing `proxy.ts` and never calls the hook.
//   The fixture therefore keeps `middleware.ts` (Edge) on every major.

// Feature -> why a scenario that needs it cannot run where it is missing.
export const FEATURES = {
  onRequestError:
    'no `onRequestError` instrumentation hook before Next.js 15.0. Next.js calls it for an unhandled ' +
    'server error, and it is the only automatic server capture the SDK has',
  instrumentationClient:
    'no `instrumentation-client.ts` before Next.js 15.3. It is the file the README uses for the ' +
    'browser init and for `onRouterTransitionStart`',
  edgeRequestContext:
    'the Edge sandbox of Next.js 14 does not publish the context of the current request ' +
    '(`@next/request-context`, Next.js 15.0 and later), so on the Edge runtime the SDK cannot tell requests ' +
    'apart on its own there',
  clientEntryOnEdge:
    'the webpack build of Next.js 14 and 15 refuses an Edge route handler that imports the client entry ' +
    "(`@monitorio/browser/nextjs`): \"'Component' is not exported from 'react'\", because the entry includes " +
    'the React error boundary and server code gets the React build without `Component`. The mistake cannot ' +
    'reach a running server there',
};

export const MATRIX = {
  14: {
    next: '14',
    react: '18',
    typesReact: '18',
    // overlays/next14: `experimental.instrumentationHook` in next.config.mjs
    // (Next.js 14 does not load instrumentation.ts without it) and a client
    // component that initialises the browser SDK.
    overlays: ['next14'],
    features: {
      // Next.js 14 calls `register()` only. The SDK captures nothing on its
      // own on the server there: only explicit captureException and
      // captureMessage calls produce events.
      onRequestError: false,
      instrumentationClient: false,
      edgeRequestContext: false,
      clientEntryOnEdge: false,
    },
  },
  15: {
    next: '15',
    react: '19',
    typesReact: '19',
    overlays: ['instrumentation-client'],
    features: {
      onRequestError: true,
      instrumentationClient: true,
      edgeRequestContext: true,
      clientEntryOnEdge: false,
    },
  },
  16: {
    next: '16',
    react: '19',
    typesReact: '19',
    // overlays/client-entry-on-edge: an Edge route handler that imports the
    // client entry. Turbopack builds it; the webpack build of 14 and 15 fails.
    overlays: ['instrumentation-client', 'client-entry-on-edge'],
    features: {
      onRequestError: true,
      instrumentationClient: true,
      edgeRequestContext: true,
      clientEntryOnEdge: true,
    },
  },
};
