<p>
  <a href="https://monitor.io">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://cdn.cronitor.io/static/img/monitorio-logo-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="https://cdn.cronitor.io/static/img/monitorio-logo-light.svg">
      <img alt="Monitor.io" src="https://cdn.cronitor.io/static/img/monitorio-logo-light.svg" width="222" height="28">
    </picture>
  </a>
</p>

# @monitorio/browser

> Moved from `cronitorio/cronitor-browser` ([`cronitor-browser`](https://www.npmjs.com/package/cronitor-browser) on npm).

[Monitor.io](https://monitor.io/) is production monitoring for developers and their agents — error tracking, cron and background job monitoring, uptime checks, heartbeats, web analytics, and status pages in one tool. Use the browser SDK for frontend error tracking and real user monitoring (RUM): zero runtime dependencies, ESM and CJS builds, and optional subpaths for RUM, React, Next.js (client, server, and edge runtimes), and build-time debug IDs. See the [Monitor.io docs](https://monitor.io/docs) for full reference guides.

| You want | Import | Key |
|---|---|---|
| Error tracking | `@monitorio/browser` (or `/react`, `/nextjs`) | Error App ingest key |
| Pageviews, Web Vitals, custom events | `@monitorio/browser/rum`, or the script tag | Site client key |

The two parts are separate bundles. A site that only uses RUM does not download the error code.

## Install

```bash
npm install @monitorio/browser
```

## Quick start

### Plain browser

```js
import * as Monitorio from '@monitorio/browser';

Monitorio.init({
  ingestKey: '0123456789abcdef0123456789abcdef', // 32-char hex Error App ingest key
  release: 'web@1.0.0',
  environment: 'production',
});

// Optional scope and manual capture
Monitorio.setUser({ id: 'u_123', email: 'ana@example.com' });
Monitorio.setTag('plan', 'business');
Monitorio.setContext('order', { id: 42, total: 9.99 });

try {
  submitOrder();
} catch (err) {
  Monitorio.captureException(err);
}

Monitorio.captureMessage('Checkout slow for order 42', 'warning');
```

You can also pass a DSN instead of `ingestKey`/`ingestUrl`:

```js
Monitorio.init({
  dsn: 'https://0123456789abcdef0123456789abcdef@ingest.monitor.io/1',
  release: 'web@1.0.0',
});
```

### React

```jsx
import { createRoot } from 'react-dom/client';
import * as Monitorio from '@monitorio/browser/react';

Monitorio.init({
  ingestKey: '0123456789abcdef0123456789abcdef',
  release: 'web@1.0.0',
});

// React 19 root error handlers
createRoot(document.getElementById('root'), {
  onUncaughtError: Monitorio.reactErrorHandler(),
  onCaughtError: Monitorio.reactErrorHandler(),
}).render(
  <Monitorio.ErrorBoundary fallback={({ resetError }) => <button onClick={resetError}>Retry</button>}>
    <App />
  </Monitorio.ErrorBoundary>,
);
```

`withErrorBoundary(Component, boundaryProps)` is also exported.

`handled` parity with `@sentry/react`:
- `ErrorBoundary` reports `handled = props.handled ?? Boolean(props.fallback)`. When an error was already captured by `reactErrorHandler`, the boundary skips re-capturing and still passes the captured `eventId` to `onError` and `fallback`.
- `reactErrorHandler(callback?)` reports `handled = Boolean(callback)`. For an error that an `ErrorBoundary` of this package caught, the boundary decides as well: the event is handled when the boundary has a `fallback`, and its `handled` prop wins over both.

### Next.js (App Router)

The setup below is for Next.js 15.3 and later. What differs on older versions is in [Supported Next.js versions](#supported-nextjs-versions).

`instrumentation-client.js`:

```js
import * as Monitorio from '@monitorio/browser/nextjs';

Monitorio.init({
  ingestKey: process.env.NEXT_PUBLIC_MONITORIO_INGEST_KEY,
  release: process.env.NEXT_PUBLIC_RELEASE,
  environment: process.env.NODE_ENV,
});

export const onRouterTransitionStart = Monitorio.onRouterTransitionStart;
```

`instrumentation.js` (for both the `nodejs` and the `edge` runtime: `@monitorio/browser/nextjs/server` sends with `fetch` and imports no Node.js module):

```js
import * as Monitorio from '@monitorio/browser/nextjs/server';

export function register() {
  Monitorio.init({
    ingestKey: process.env.MONITORIO_INGEST_KEY,
    release: process.env.NEXT_PUBLIC_RELEASE,
    environment: process.env.NODE_ENV,
  });
}

export const onRequestError = Monitorio.onRequestError;
```

In TypeScript the hook has the type Next.js documents: `export const onRequestError: Instrumentation.onRequestError = Monitorio.onRequestError;`. It reports errors thrown by App Router route handlers, Server Components, Server Actions, Pages Router API routes, `getServerSideProps` and `middleware.js`, as unhandled events with the request (method, URL, filtered headers) and the route. `notFound()` and `redirect()` are not errors and are not reported.

`app/error.js` and `app/global-error.js`:

```jsx
'use client';
import { useEffect } from 'react';
import { captureException } from '@monitorio/browser/nextjs';

export default function Error({ error }) {
  useEffect(() => {
    captureException(error);
  }, [error]);
  return <p>Something went wrong.</p>;
}
```

When a Server Component or a Server Action throws, the server reports the error through `onRequestError`, and Next.js hands the browser a copy of it: an error with a `digest` and, in a production build, a placeholder message and no stack. `@monitorio/browser/nextjs` does not send that copy, whether it comes from `app/error.js`, from an `ErrorBoundary` or from an unhandled rejection, so one error is one event. On Next.js 14, which has no `onRequestError`, the copy is the only report of the error and is sent.

#### Supported Next.js versions

Tested with real applications (`next build` and `next start`) on Next.js 14.2, 15.5 and 16.5, on the Node.js and the Edge runtime (`scripts/test-nextjs.mjs`).

| | Next.js 14 | Next.js 15 | Next.js 16 |
|---|---|---|---|
| `instrumentation.js` is loaded | only with `experimental.instrumentationHook: true` in `next.config.js` | yes | yes |
| `onRequestError` (automatic server errors) | no: Next.js 14 has no such hook | yes | yes |
| `instrumentation-client.js` (browser init, `onRouterTransitionStart`) | no | from 15.3 | yes |
| A scope per request on the Edge runtime without `withScope` | no | yes | yes |
| Navigation breadcrumbs | from the browser history | with the navigation type from 15.3 | with the navigation type |

**Next.js 14** works with these limits:

- The server reports only what you capture yourself (`captureException`, `captureMessage`) and, on the Node.js runtime, uncaught exceptions. An error thrown by a route handler, a Server Component or a Server Action is not reported by the server: catch it and call `captureException` where you can. For a Server Component or Server Action error the browser reports the copy that Next.js gives it (see above).
- `instrumentation.js` needs `experimental: { instrumentationHook: true }` and exports `register()` only.
- There is no `instrumentation-client.js` (also not on 15.0 to 15.2). Initialise the browser SDK in a client component that the root layout renders:

  ```jsx
  'use client';
  import * as Monitorio from '@monitorio/browser/nextjs';

  if (typeof window !== 'undefined') {
    Monitorio.init({ ingestKey: process.env.NEXT_PUBLIC_MONITORIO_INGEST_KEY });
  }

  export function MonitorioInit() {
    return null;
  }
  ```

**All versions:**

- An event from your own `captureException` or `captureMessage` call on the server has no request data (no URL, headers or route): the SDK does not know the request there. `onRequestError` events have it.
- Under `next start`, an error thrown by a route handler or API route on the Edge runtime is reported by the Node.js copy of `onRequestError`. The event says `runtime: nodejs`, Next.js names the build entry as the route (`/api/edge/throw/route`), and the router as `Pages Router`. Server Components, Server Actions, `getServerSideProps` and `middleware.js` on the Edge runtime are reported from the Edge runtime.
- Next.js 16 replaces `middleware.js` with `proxy.js` on the Node.js runtime. Next.js 16.5 does not call `onRequestError` when `proxy.js` throws, so that error is not reported; catch it in the file and call `captureException`. A `middleware.js` on the Edge runtime is reported on 15 and 16.

#### Which entry to import

- `@monitorio/browser/nextjs` reports from the browser: client components, `app/error.js`, `instrumentation-client.js`.
- `@monitorio/browser/nextjs/server` reports from the server: route handlers, Server Components, Server Actions, middleware, `instrumentation.js`.
- `@monitorio/browser/nextjs/config` wraps `next.config.mjs` / `next.config.ts` (Node.js only) to inject debug IDs and upload client source maps during `next build`.

In server code, `captureException` and `captureMessage` from `@monitorio/browser/nextjs` send nothing and return `null`. The SDK logs one warning that names the right import. With the webpack build of Next.js 14 and 15, an Edge route handler that imports `@monitorio/browser/nextjs` does not build at all (`'Component' is not exported from 'react'`). `ErrorBoundary` is a client component: use it from files that start with `'use client'`.

#### User, tags and breadcrumbs on the server

`setUser`, `setTag`, `setTags`, `setContext`, `setExtra`, `setExtras` and `addBreadcrumb` from `@monitorio/browser/nextjs/server` apply to the request that calls them. The data is on the events of that request (your own `captureException` and `captureMessage` calls, and the `onRequestError` event) and on no other request's events:

```js
import * as Monitorio from '@monitorio/browser/nextjs/server';

export async function GET() {
  const session = await getSession();
  Monitorio.setUser({ id: session.userId }); // this request only
  // ...
}
```

- **Process-wide data.** A setter called right after `init()`, in the same synchronous code (for example in `register()`), sets data for every event. The data of a request is layered over it.
- **`withScope(callback)`** runs the callback with a copy of the current scope. What the callback sets (through its `scope` argument or the setters above) is on the events captured inside it, also after an `await`, and nowhere else. It is not on the `onRequestError` event: Next.js calls that hook outside your callback.
- **How the SDK tells requests apart.** On the Node.js runtime it gives every incoming HTTP request its own scope (through Node's `http.server.request.start` diagnostics channel and `AsyncLocalStorage`; needs Node.js 20.16+ or 22.3+). On the Edge runtime, and on Vercel, it goes by the request context that Next.js 15+ or the platform publishes.
- **Where it cannot tell** (the Edge runtime on Next.js 14, an older Node.js, a server that is not built on `node:http`, a timer or other code outside a request), a setter called outside `withScope` is ignored and the SDK logs one warning. It never falls back to process-wide data, so one user's data cannot reach another user's event. There, wrap the handler in `withScope`, or pass the data with the capture call:

  ```js
  export const GET = (request) => Monitorio.withScope(() => handler(request));
  // or
  Monitorio.captureException(error, { captureContext: { user: { id }, tags: { plan } } });
  ```

  On a runtime that has no `AsyncLocalStorage` at all, `withScope` covers the synchronous part of its callback only; pass the data with the capture call there.

- **Repeated errors.** On the server every failing request produces its own event, also when the error is the same as the one before. One error object is reported once: if a handler passes an error to `captureException` and throws it again, `onRequestError` does not send it a second time. `dedupe: false` turns this off.
- Under `next start`, an error thrown by an Edge route handler is reported by the Node.js copy of the SDK (see [Supported Next.js versions](#supported-nextjs-versions)). That copy does not see what the handler set in the Edge runtime: the event carries the process-wide data only.

#### Delivery and response time on the server

`onRequestError` does not hold a failing response back while the event is delivered:

- Under `next start` on the Node.js runtime the server process stays alive, and the event is delivered in the background.
- Where the platform has a `waitUntil` for the request (the Edge runtime of Next.js 15+, Vercel), the SDK hands every delivery to it, from the hook and from your own `captureException` and `captureMessage` calls. The platform keeps the function alive until the event is delivered.
- On the Edge runtime without `waitUntil` the hook waits for its own delivery, 2 seconds at most.
- A serverless Node.js platform without `waitUntil` can freeze the process as soon as the response is sent. There, wait in your own hook:

  ```js
  export async function onRequestError(...args) {
    await Monitorio.onRequestError(...args);
    await Monitorio.flush(2000);
  }
  ```

#### Errors outside a request

Next.js passes `onRequestError` what a request handler or a render throws. On the Node.js runtime the SDK also reports an exception that nothing caught, for example one thrown in a timer or in an event listener. It only observes (`uncaughtExceptionMonitor`): Next.js still logs the error, and the process goes on or exits exactly as it would without the SDK. `captureUncaughtExceptions: false` in `init()` turns this off.

Unhandled promise rejections are not reported. Next.js logs them and goes on (many come from data that was requested early and then not needed), and Node.js has no way to observe them without taking part in whether the process exits. Report the ones that matter yourself: `promise.catch((error) => Monitorio.captureException(error))`. On the Edge runtime nothing outside `onRequestError` and your own capture calls is reported.

### Source maps in Next.js (`withMonitorioConfig`)

`withMonitorioConfig(nextConfig, options)` wraps your Next.js configuration so that `next build` injects TC39 debug IDs into client bundles under `<distDir>/static` and uploads the source maps to Monitor.io. During `next dev` it does nothing beyond returning your configuration.

`next.config.mjs`:

```js
import { withMonitorioConfig } from '@monitorio/browser/nextjs/config';

/** @type {import('next').NextConfig} */
const nextConfig = {
  // your Next.js options
};

export default withMonitorioConfig(nextConfig, {
  appKey: 'app_0123456789abcdef', // Error App key (app_...)
  // apiKey defaults to process.env.MONITORIO_API_KEY (falls back to CRONITOR_API_KEY; needs errors:write scope)
  release: process.env.NEXT_PUBLIC_RELEASE,
});
```

`next.config.ts`:

```ts
import type { NextConfig } from 'next';
import { withMonitorioConfig } from '@monitorio/browser/nextjs/config';

const nextConfig: NextConfig = {
  // your Next.js options
};

export default withMonitorioConfig(nextConfig, {
  appKey: 'app_0123456789abcdef',
  release: process.env.NEXT_PUBLIC_RELEASE,
});
```

`nextConfig` may be a plain object, a function `(phase, { defaultConfig }) => config`, or an async function; `withMonitorioConfig` preserves the same contract and never mutates your config object.

#### `withMonitorioConfig` options

| Option | Type | Default | Description |
|---|---|---|---|
| `appKey` | `string` | — | Monitor.io Error App key (`app_<16 hex chars>`). Required to upload source maps; has no environment variable default. |
| `apiKey` | `string` | `process.env.MONITORIO_API_KEY` (fallback `CRONITOR_API_KEY`) | Monitor.io API key with the `errors:write` scope, sent as HTTP Basic auth. Never printed in logs or errors. |
| `apiUrl` | `string` | `'https://monitor.io'` | Monitor.io API base URL (uploads post to `${apiUrl}/api/error-apps/${appKey}/sourcemaps`). |
| `release` | `string` | — | Release identifier attached to uploaded source maps (at most 255 characters). Match the `release` passed to `Monitorio.init()`. |
| `urlPrefix` | `string` | `'~/_next/static'` (or `'~/<basePath>/_next/static'`) | Prefix prepended to paths relative to `<distDir>/static` in uploaded artifact names. `~` matches any host (including CDNs / `assetPrefix`). |
| `uploadSourceMaps` | `boolean` | `true` | Upload source maps after injecting debug IDs. Set `false` to only inject debug IDs. |
| `deleteSourceMapsAfterUpload` | `boolean` | `true` when `withMonitorioConfig` enabled `productionBrowserSourceMaps`, else `false` | Delete `.map` files from `<distDir>/static` and strip `//# sourceMappingURL=` comments from client JS files (keeping `//# debugId=`) so source maps are not served publicly. |
| `dryRun` | `boolean` | `false` | Inject debug IDs and log what would be uploaded without making network requests. |
| `silent` | `boolean` | `false` | Suppress informational logs (warnings are still printed, except the missing-key warning). |
| `failOnError` | `boolean` | `false` | Throw on upload or configuration errors so `next build` fails. When `false`, upload failures log a warning and the build continues. |
| `disable` | `boolean` | `false` | Return `nextConfig` untouched. |
| `timeoutMs` | `number` | `30000` | Per-request upload timeout in milliseconds. |

**How it integrates with Next.js versions and bundlers:**

- **Next.js 15.4+ and Next.js 16 (Turbopack and webpack):** hooks into `compiler.runAfterProductionCompile`, awaiting any existing `runAfterProductionCompile` callback first. Works with both Turbopack (Next.js 16 default) and webpack without touching `webpack` config. Indexed source maps (`sections`) emitted by Turbopack are flattened into regular Source Map v3 in memory before upload.
- **Next.js 14 and Next.js 15.0–15.3 (webpack):** wraps `webpack(config, ctx)` (calling your `webpack` function first) and appends a plugin on the production client compilation (`!ctx.dev && !ctx.isServer`) tapping `afterEmit`.
- **Source map generation and deletion:** if you have not set `productionBrowserSourceMaps`, `withMonitorioConfig` sets `productionBrowserSourceMaps: true` for the build and deletes the generated `.map` files (and strips `//# sourceMappingURL=`) from `<distDir>/static` afterwards — even when upload is skipped, disabled, or fails — unless you pass `deleteSourceMapsAfterUpload: false`. If you explicitly set `productionBrowserSourceMaps: true`, `.map` files are kept unless you pass `deleteSourceMapsAfterUpload: true`. If you explicitly set `productionBrowserSourceMaps: false`, `withMonitorioConfig` logs one warning and skips upload.
- **Missing credentials:** if `apiKey` or `appKey` is missing, debug IDs are still injected, one warning is logged (unless `silent: true`), and the build succeeds (unless `failOnError: true`).

## Options

| Option | Type | Default | Description |
|---|---|---|---|
| `ingestKey` | `string` | — | 32-character hexadecimal Error App ingest key (`/^[0-9a-f]{32}$/i`, required unless `dsn` is set). If missing or invalid, `init()` logs one warning and becomes a no-op. |
| `ingestUrl` | `string` | `'https://ingest.monitor.io'` | Ingest base URL (may include a path prefix; events post to `${ingestUrl}/e`). |
| `dsn` | `string` | — | Alternative to `ingestKey`/`ingestUrl`, e.g. `https://<32-hex-key>@ingest.monitor.io/1`. |
| `release` | `string` | — | Release identifier attached to every event. |
| `environment` | `string` | `'production'` | Deployment environment. |
| `sampleRate` | `number` | `1` | Fraction of events to send (`0` to `1`). A string that holds such a number counts. Any other value is ignored with one warning, and every event is sent. |
| `beforeSend` | `(event, hint) => event \| null \| Promise<...>` | — | Inspect, modify, or drop (`null`) events before sending. What the hook does while it runs (console calls, `fetch`/XHR requests, `addBreadcrumb`) is not recorded. |
| `beforeBreadcrumb` | `(crumb, hint?) => crumb \| null` | — | Inspect, modify, or drop breadcrumbs before recording. What the hook does while it runs (console calls, `fetch`/XHR requests, `addBreadcrumb`) is not recorded and does not call the hook again. |
| `ignoreErrors` | `Array<string \| RegExp>` | `[]` | Drop events whose message or `"Type: value"` matches any pattern. |
| `ignoreErrorsDefaults` | `boolean` | `true` | Apply built-in browser noise filters (e.g. `Script error.`, `ResizeObserver loop ...`). Set `false` to disable. |
| `denyUrls` | `Array<string \| RegExp>` | `[]` | Drop events whose top stack frame URL matches any pattern. |
| `allowUrls` | `Array<string \| RegExp>` | `[]` | When non-empty, only send events whose top stack frame URL matches. |
| `maxBreadcrumbs` | `number` | `100` | Maximum breadcrumbs kept in the ring buffer (capped at `100`). |
| `dedupe` | `boolean` | `true` | Drop consecutive duplicate events with the same type, value, and stack frames. In `@monitorio/browser/nextjs/server` only an error object that was already reported is a duplicate (see the Next.js section). |
| `enabled` | `boolean` | `true` | Disable the SDK completely when `false`. |
| `debug` | `boolean` | `false` | Log internal SDK diagnostics to the console. |
| `captureConsoleErrors` | `boolean` | `false` | Also capture `console.error(...)` calls as events (breadcrumbs are always recorded). |
| `httpClientErrors` | `boolean` | `false` | Capture 5xx `fetch`/`XMLHttpRequest` responses as events. |
| `sendDefaultPii` | `boolean` | `false` | Send query-string values in URLs (see [Privacy](#privacy)). In this version it controls query values only. Only `true` turns it on. Browser entries and `@monitorio/browser/nextjs/server`. |
| `transport` | `(req) => Response \| Promise<...>` | — | Custom transport function for tests or custom runtimes. |
| `captureUncaughtExceptions` | `boolean` | `true` | `@monitorio/browser/nextjs/server` on the Node.js runtime only: report exceptions that nothing caught (see the Next.js section). |

### Privacy

Without `sendDefaultPii`, no query-string value leaves the page or the server. In every URL the SDK sends, each query parameter keeps its name and its value becomes `[Filtered]`; a parameter without a value stays as it is:

```text
https://shop.example/search?email=ada%40example.com&page=2&flag#results
https://shop.example/search?email=[Filtered]&page=[Filtered]&flag#results
```

This applies to the page URL (`request.url`) and the `Referer` header of browser events, navigation breadcrumbs (also the one from `onRouterTransitionStart`), `fetch` and XHR breadcrumbs, the request URL of `httpClientErrors` events, and in `@monitorio/browser/nextjs/server` to the request URL, `query_string`, `contexts.nextjs.request_path`, the `Referer` and other URL-valued request headers. The `next-router-state-tree` header, which holds the search params of the page, is sent as `[Filtered]`. The same rule applies to a query or `name=value` pairs inside the `#fragment` (hash routing, the answer of an OAuth sign-in such as `#access_token=...`); a fragment without them and the path are sent as they are. URLs in stack frames (script files) are not changed, and neither is what you pass yourself (`addBreadcrumb`, the `request` of a capture hint, tags, extra).

`sendDefaultPii: true` sends the query values, except those of parameters whose name looks sensitive (`token`, `password`, `secret`, `session`, `auth`, `key`, `sid`, `csrf` and similar), which stay `[Filtered]`. In this version the option changes nothing else.

The SDK does not collect cookies, input values or storage in the browser. On the server it does not send the client IP or forwarding headers, and it filters headers with sensitive names such as `Authorization` and `Cookie`.

### Flushing and closing

- `flush()` / `flush(0)` / `flush(undefined)` waits for all pending deliveries with no flush-level timeout and resolves `true` once drained (`true` immediately when idle). Each transport `fetch` request enforces a 30-second abort deadline (counted as a failed delivery on timeout), so `flush()` and `close()` always settle in bounded time even if the ingest endpoint hangs. An async `beforeSend` has the same 30 seconds: when its promise has not settled by then, its event is dropped (with a warning under `debug: true`) and `flush()` goes on.
- `flush(timeoutMs)` with `timeoutMs > 0` resolves `true` if drained in time, or `false` if the timeout elapses first.
- `close(timeoutMs?)` synchronously tears down global hooks and flushes pending deliveries with the same timeout semantics.

### Size limits

An event is at most 200,000 bytes of JSON. The SDK keeps it under that limit in three steps:

- Always: strings are cut to 4,096 characters, objects to 200 keys and arrays to 200 items. Tags are cut to 50, with 64 characters of each key and 400 of each value. The user is cut to 50 fields with 1,024 characters of each value. The fingerprint is cut to 32 parts of 1,024 characters.
- When the event is still too large, the largest part is cut first, until the event fits: the breadcrumbs before the newest 20, the newest 20 breadcrumbs, each `extra` value (replaced by `"[Trimmed]"`), each context. Stack traces are cut only when that is not enough: the frames before the newest 20 of each exception, and the debug IDs. The event then carries `extra._trimmed: true`.
- An event that is still over the limit is not sent, because the server would discard it. With `debug: true` the SDK logs `Event dropped: <n> bytes after trimming, the limit is 200000.`

### When the page goes away

Events are sent with `fetch` and `keepalive: true`, because the browser cancels any other request when the page unloads. A browser allows a page about 64 KiB of keepalive request bodies in flight at a time (`navigator.sendBeacon` counts against the same budget in Chromium). The SDK uses up to 60 KB of it. An event that does not fit goes in a normal request.

From `pagehide` on:

- an event that does not fit what is left of the 60 KB is cut to fit, in the order described under "Size limits";
- an event that is still in flight in a normal request is sent again, cut in the same way. The server counts an event ID once.

What is not delivered:

- an event that still does not fit after it was cut, for example when many events are captured while the page unloads: they share the 60 KB. With `debug: true` the SDK logs `Event dropped: <n> bytes cannot be sent while the page unloads.`
- an event that waits for an async `beforeSend` when the page goes away;
- an event whose request fails or is answered with an error. There is no retry and no offline queue;
- anything, when the browser ends the page without a `pagehide` event (a crash, or a mobile browser that discards a background tab).

This is tested in Chromium only.

## Debug IDs

`@monitorio/browser/debug-ids` injects deterministic TC39 debug IDs into built `.js` bundles and their sibling `.map` files so Monitor.io can match stack frames to uploaded source maps. The registration snippet is inserted before the file's code (after any hashbang, preserving `"use strict"` directive prologues), with `//# debugId=` appended at the end and source map line numbers (including sectioned/index maps) shifted by one line at the insertion point.

With esbuild:

```js
import * as esbuild from 'esbuild';
import { monitorioDebugIds } from '@monitorio/browser/debug-ids';

await esbuild.build({
  entryPoints: ['src/index.js'],
  bundle: true,
  minify: true,
  sourcemap: 'linked',
  outfile: 'dist/app.js',
  plugins: [monitorioDebugIds()],
});
```

Or post-build on any output directory (including `.next`):

```js
import { injectDebugIds } from '@monitorio/browser/debug-ids';

injectDebugIds({ dir: 'dist' });
```

For Next.js applications, [`withMonitorioConfig`](#source-maps-in-nextjs-withmonitorioconfig) (`@monitorio/browser/nextjs/config`) runs this step automatically during `next build` and uploads the source maps to Monitor.io.

A file gets a debug ID only when a source map file is next to it. `injectDebugIds` prints a warning for the files it had to leave out (no source map file, an inline source map, a source map that is not JSON, a missing file or directory), with the first file and the number of the others. Frames of such a file cannot be matched to a source map.

At runtime, the SDK reads `globalThis._monitorioDebugIds`, `globalThis._cronitorDebugIds`, and `globalThis._sentryDebugIds` and attaches `debug_meta.images` for frames appearing in an event.

## Real user monitoring

`@monitorio/browser/rum` sends pageviews, Core Web Vitals (LCP and CLS) and custom events for a Monitor.io Site. It is about 3 KB minified and gzipped.

```js
import * as Monitorio from '@monitorio/browser/rum';

Monitorio.load('your-site-client-key', { trackMode: 'history' });
Monitorio.track('Signup', { event_group: 'funnel', value: 1 });
```

Or with the script tag, which needs no build step:

```html
<script async src="https://rum.cronitor.io/script.js"></script>
<script>
  window.monitorio = window.monitorio || function() { (window.monitorio.q = window.monitorio.q || []).push(arguments); };
  monitorio('config', { clientKey: 'your-site-client-key' });
</script>
```

```js
monitorio('track', 'Signup');
```

`npm run build` writes the script-tag bundle to `dist/script.js`. On a page, `window.monitorio.version` (and legacy `window.cronitor.version`) is the SDK version of the script that the page got. Existing `window.cronitor` snippets continue to work without changes.

### RUM in Next.js

Call `useMonitorio` in a client component that every page renders, for example in the root layout. It sends a Pageview for the page load and for each client navigation, in the App Router and in the Pages Router.

```tsx
'use client';
import { useMonitorio } from '@monitorio/browser/nextjs/rum';

export function Analytics() {
  useMonitorio('your-site-client-key');
  return null;
}
```

The hook follows the History API (`pushState` and back/forward). It needs no `Suspense` boundary. A URL change made with `replaceState` only, for example a query-only update, sends no Pageview; call `track('Pageview')` for that.

### RUM options

| Option | Default | Effect |
|---|---|---|
| `trackMode` | `'off'` for `load()`, `'history'` for the script tag and `useMonitorio` | `'pageload'`: one Pageview for the page load. `'history'`: also one for each `pushState` and `popstate`. `'off'`: call `track('Pageview')` yourself. |
| `environment` | account default | The environment of the events. |
| `enabled` | `true` | When `false`, nothing is sent. |
| `autoTrackCoreWebVitals` | `true` | Sends LCP and CLS as `WebVital` events. |
| `includeURLQueryParams` | `[]` | The query parameters to send with the URL. |
| `includeURLFragment` | `false` | Sends the part of the URL after `#`. |
| `honorDNT` | `false` | Sends nothing when the browser says Do Not Track. |
| `filterLocalhost` | `false` | Sends nothing from localhost. |
| `beforeSend` | none | Changes an event, or drops it when the function returns nothing. |
| `debug` | `false` | Logs to the console, and collects from automated browsers. To see the log on a live site without a code change, add `?monitorio_rum_debug` (or `?cronitor_rum_debug`) to the URL. |
| `ingestionHost` | `https://rum.cronitor.io` | The host of the ingest API. |

### RUM privacy

- The URL is sent without its query and fragment unless you name parameters in `includeURLQueryParams` or set `includeURLFragment`. UTM parameters (`utm_*`, `ref`, `source`) are sent.
- The referrer is sent without its query, and only when it is on another host.
- No cookies are set. A visitor can turn RUM off on a device with `?monitorio_rum_disable` (or `?cronitor_rum_disable`) on any page of the site, and on again with `?monitorio_rum_enable` (or `?cronitor_rum_enable`); this choice is kept in `localStorage`.
- Nothing is sent from automated browsers (`navigator.webdriver`) or `file:` pages. A page that the browser prerenders (Speculation Rules) sends its events only when the visitor opens it.
- RUM writes nothing to the console of a visitor unless `debug` is on or the URL has `?monitorio_rum_debug` (or `?cronitor_rum_debug`).

### RUM and errors

RUM does not report errors. Use `init()` of `@monitorio/browser` for that; it sends the stack trace, breadcrumbs and scope to error tracking. Thus one error is never reported twice, also when a page has both the script tag and the error SDK.

## Migrating from `@cronitorio/cronitor-rum`

Change the import. The functions and the options keep their names.

```diff
- import * as Cronitor from '@cronitorio/cronitor-rum';
+ import * as Monitorio from '@monitorio/browser/rum';
```

Differences:

- `Error` events are not sent. `captureError()` and the `autoTrackErrors` option remain so that your code compiles, but they do nothing. Add `@monitorio/browser` error tracking in their place.
- Web Vitals are LCP and CLS. FID is not sent; browsers have retired it.
- `load()` does not set `window.monitorio` or `window.cronitor`. Call `track()` from the import.
- The script-tag snippet needs no change.

## Migrating from `@cronitorio/cronitor-rum-nextjs`

```diff
- import { useCronitor } from '@cronitorio/cronitor-rum-nextjs';
+ import { useMonitorio } from '@monitorio/browser/nextjs/rum';
```

`useMonitorio(clientKey, config)` keeps the same signature (`useCronitor` is also exported as an alias for migration). You can remove the `Suspense` boundary that the old hook needed. The differences of the section above also apply.

## Migrating from `@sentry/browser`

Most core API calls map directly:

- Replace `import * as Sentry from '@sentry/browser'` with `import * as Monitorio from '@monitorio/browser'` (or `@monitorio/browser/react` / `@monitorio/browser/nextjs`).
- Keep your existing Monitor.io `dsn` or switch to `ingestKey` (+ optional `ingestUrl`).
- `captureException`, `captureMessage`, `setUser`, `setTag`, `setTags`, `setContext`, `setExtra`, `setExtras`, `addBreadcrumb`, `withScope`, `flush`, `close`, and `lastEventId` follow the same signatures.
- Replace `captureConsoleIntegration({ levels: ['error'] })` with `captureConsoleErrors: true`, and `httpClientIntegration()` with `httpClientErrors: true`.
- If your build already injects `_sentryDebugIds` via a Sentry bundler plugin, `@monitorio/browser` picks them up automatically.
