# Changelog

## 1.0.0

### Changed

- Rebranded npm package from `cronitor-browser` to `@monitorio/browser` with `publishConfig.access = "public"`.
- Updated `SDK_NAME` to `'monitorio-browser'` and SDK package metadata to `'npm:@monitorio/browser'`.
- Added `withMonitorioConfig` (keeping `withCronitorConfig` as an exported alias) in `@monitorio/browser/nextjs/config`.
- Added `useMonitorio` (keeping `useCronitor` as an exported alias) in `@monitorio/browser/nextjs/rum`.
- Added `MONITORIO_API_KEY` environment variable support in `withMonitorioConfig`, falling back to `CRONITOR_API_KEY` when unset.
- Kept `https://rum.cronitor.io` as the default RUM `ingestionHost` while using `https://ingest.monitor.io` for error ingest and `https://monitor.io` for source map uploads.

## 0.3.0

### Added

- `withCronitorConfig`: build-time debug ID injection and source map upload for Next.js.

### Changed

- Default error ingest URL (`DEFAULT_INGEST_URL`) is now `https://ingest.monitor.io` (previously `https://cronitor.link`).
- Default source map upload API URL (`apiUrl`) is now `https://monitor.io` (previously `https://cronitor.io`).

## 0.2.0

### Added

- `cronitor-browser/rum`: real user monitoring for a Cronitor Site. `load()`, `config()` and `track()` send pageviews (page load and History API navigation), Core Web Vitals (LCP and CLS) and custom events. The API and the event payload follow `@cronitorio/cronitor-rum`.
- `dist/script.js`: the script-tag build with the `window.cronitor('config' | 'track')` queue, for `https://rum.cronitor.io/script.js`. The snippet on existing sites needs no change. `window.cronitor.version` is the SDK version of the script.
- `cronitor-browser/nextjs/rum`: `useCronitor(clientKey, config)` for Next.js, in place of `@cronitorio/cronitor-rum-nextjs`. It follows the History API, needs no `Suspense` boundary, and works in the App Router and the Pages Router.
- The RUM bundle does not include the error SDK. A test holds it to 5 KB minified and gzipped.

### Changed

- RUM does not report errors. `captureError()`, `cronitor('captureError')` and `autoTrackErrors` do nothing. Error tracking is the task of `init()` in `cronitor-browser`, so one error is never reported twice.
- Web Vitals come from `PerformanceObserver` with no dependency. FID is not sent.
- Events are sent in the task that reports them, so a `WebVital` at `pagehide` is not lost and keeps the URL of its page. Only a Pageview before `load` waits for the navigation timings.
- A prerendered page (Speculation Rules) sends its events when the visitor opens it.
- An option that is `undefined` keeps its default.
- A second `script.js` tag on a page does nothing.

## 0.1.0

- Browser, React and Next.js error capture, and build-time debug IDs.
