// The code behind `@monitorio/browser/rum` and the script-tag build (`rum-script.ts`).
//
// Real user monitoring: pageviews, Web Vitals and custom events for a Monitor.io Site. This
// code is separate from the error SDK and must not import it: a site that only wants
// analytics does not download the error code.
//
// The API and the event payload follow `@cronitorio/cronitor-rum`, so a migration is a
// change of the import. One difference: RUM does not report errors. Use the error SDK
// (`@monitorio/browser`) for that.

import { watchWebVitals } from './rum-vitals.js';
import { SDK_NAME, SDK_VERSION } from './version.js';

/** One event as the RUM ingest API (`POST {ingestionHost}/api/rum/events`) reads it. */
export interface MonitorioRUMEvent {
  client_key: string;
  event_name: string;
  environment?: string;
  url?: string;
  user_agent?: string;
  referrer?: string;
  utm_source?: string;
  utm_campaign?: string;
  utm_medium?: string;
  utm_content?: string;
  utm_term?: string;
  language?: string;
  timezone?: string;
  screen_width?: number;
  page_load_dns?: number;
  page_load_connect?: number;
  page_load_ssl?: number;
  page_load_ttfb?: number;
  page_load_download?: number;
  page_load_dom_content_loaded?: number;
  page_load_render?: number;
  page_load_total?: number;
  page_load_transfer_size?: number;
  connection_type?: string;
  web_vital_cls?: number;
  web_vital_lcp?: number;
  /** A group for custom events. */
  event_group?: string;
  /** A number for custom events. */
  value?: number;
}

export interface MonitorioRUMConfig {
  /** The client key of the Site. */
  clientKey?: string;
  /** The environment of the events. Default: the default environment of the account. */
  environment?: string;
  /** Logs to the console, and collects from automated browsers. Default: false. */
  debug?: boolean;
  /** When false, no event is sent. Default: true. */
  enabled?: boolean;
  /** Sends LCP and CLS as `WebVital` events. Default: true. */
  autoTrackCoreWebVitals?: boolean;
  /**
   * @deprecated RUM does not report errors. This option does nothing; use `init()` of
   * `@monitorio/browser` for error tracking.
   */
  autoTrackErrors?: boolean;
  /**
   * Changes an event before it is sent, or drops it when the function returns nothing.
   * Only the fields that the event already has are read from the result, and `client_key`
   * cannot be changed.
   */
  beforeSend?: (event: MonitorioRUMEvent) => MonitorioRUMEvent | null | undefined;
  /** Sends nothing from localhost and loopback addresses. Default: false. */
  filterLocalhost?: boolean;
  /** Sends nothing when the browser says Do Not Track. Default: false. */
  honorDNT?: boolean;
  /** The host of the ingest API. Default: `https://rum.cronitor.io`. */
  ingestionHost?: string;
  /**
   * `pageload`: one Pageview for the page load. `history`: also one for each History API
   * navigation. `off`: no automatic Pageview; call `track('Pageview')`.
   * Default: `history`, but `load()` sets `off` unless it is given a mode.
   */
  trackMode?: 'pageload' | 'history' | 'off';
  /** Sends the URL fragment (the part after `#`). Default: false. */
  includeURLFragment?: boolean;
  /**
   * The query parameters to send with the URL, for example `['tab', 'page']`.
   * Default: none; the URL is sent without its query.
   */
  includeURLQueryParams?: string[];
}

const DEBUG_FLAG = 'monitorio_rum_debug';
const LEGACY_DEBUG_FLAG = 'cronitor_rum_debug';
const DISABLE_FLAG = 'monitorio_rum_disable';
const LEGACY_DISABLE_FLAG = 'cronitor_rum_disable';
const ENABLE_FLAG = 'monitorio_rum_enable';
const LEGACY_ENABLE_FLAG = 'cronitor_rum_enable';
const LOCALHOST = /^localhost$|^127(?:\.[0-9]+){0,2}\.[0-9]+$|^(?:0*:)*?:?0*1$/;
const EVENT_NAME = /^[a-zA-Z][a-zA-Z0-9_\-.]{0,63}$/;

let current: MonitorioRUMConfig = defaults();
let initialPageLoadSent = false;
let previousPageviewUrl: string | undefined;
let historyPatched = false;
let watchingVitals = false;

function defaults(): MonitorioRUMConfig {
  return { ingestionHost: 'https://rum.cronitor.io', debug: false, enabled: true, trackMode: 'history' };
}

export function log(message: string, extra?: unknown, critical?: boolean): void {
  // `critical` is for a mistake of the developer. All other lines need debug mode or
  // `?monitorio_rum_debug` (or legacy `?cronitor_rum_debug`) in the URL, so that a customer site has a clean console.
  if (!critical && !current.debug && !hasDebugFlag()) return;
  if (extra !== undefined) console.log(`[Monitor.io RUM] ${message}`, extra);
  else console.log(`[Monitor.io RUM] ${message}`);
}

function prerendering(): boolean {
  return (document as Document & { prerendering?: boolean }).prerendering === true;
}

function hasDebugFlag(): boolean {
  if (typeof window === 'undefined') return false;
  const search = window.location.search;
  return search.indexOf(DEBUG_FLAG) > -1 || search.indexOf(LEGACY_DEBUG_FLAG) > -1;
}

/**
 * Starts RUM for a Site. No Pageview is sent unless `trackMode` is `pageload` or `history`.
 * Does nothing outside a browser.
 */
export function load(clientKey: string, conf: MonitorioRUMConfig = {}): void {
  if (typeof window === 'undefined') return;
  applyDeviceToggle();
  // A project that imports the SDK usually sends its own Pageviews (see the Next.js hook).
  config({ clientKey, ...conf, trackMode: conf.trackMode ?? 'off' });
}

/**
 * A visitor turns RUM off on a device with `?monitorio_rum_disable` (or legacy `?cronitor_rum_disable`)
 * on any page of the site, and on again with `?monitorio_rum_enable` (or `?cronitor_rum_enable`).
 * The choice is kept in localStorage.
 */
export function applyDeviceToggle(): void {
  const search = window.location.search;
  try {
    if (search.indexOf(ENABLE_FLAG) > -1 || search.indexOf(LEGACY_ENABLE_FLAG) > -1) {
      window.localStorage.removeItem(DISABLE_FLAG);
      window.localStorage.removeItem(LEGACY_DISABLE_FLAG);
      log('Monitor.io RUM has been enabled on this device.', undefined, true);
    }
    if (search.indexOf(DISABLE_FLAG) > -1 || search.indexOf(LEGACY_DISABLE_FLAG) > -1) {
      window.localStorage.setItem(DISABLE_FLAG, 'true');
      log('Monitor.io RUM has been disabled on this device.', undefined, true);
    }
  } catch {
    log("Can't change Monitor.io RUM on this device. Local storage is not available.", undefined, true);
  }
}

function disabledOnDevice(): boolean {
  try {
    return Boolean(window.localStorage.getItem(DISABLE_FLAG) || window.localStorage.getItem(LEGACY_DISABLE_FLAG));
  } catch {
    return false;
  }
}

/** Changes the configuration. The first call that sets `clientKey` sends the first Pageview. */
export function config(params: MonitorioRUMConfig): void {
  if (typeof window === 'undefined') return;
  const hadKey = Boolean(current.clientKey);
  // An option that is undefined keeps its value: callers build options from optional
  // values, for example `{ ingestionHost: process.env.RUM_HOST }`.
  const next = { ...current } as Record<string, unknown>;
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined) next[key] = value;
  }
  current = next as MonitorioRUMConfig;
  const mode = current.trackMode;
  if (mode === 'history') patchHistory();
  if ((mode === 'pageload' || mode === 'history') && !hadKey && current.clientKey) {
    track('Pageview');
  }
  if (current.clientKey && current.autoTrackCoreWebVitals !== false && !watchingVitals) {
    watchingVitals = true;
    const watch = () => watchWebVitals((name, value) => track('WebVital', { [`web_vital_${name}`]: value }));
    if (prerendering()) document.addEventListener('prerenderingchange', watch, { once: true });
    else watch();
  }
}

/**
 * @deprecated RUM does not report errors, and this function does nothing. Use
 * `captureException()` of `@monitorio/browser`.
 */
export function captureError(_event?: unknown, _dimensions?: unknown): void {
  log('captureError() does nothing: RUM does not report errors. Use @monitorio/browser for error tracking.');
}

/**
 * Sends one event now. A page that is going away runs no timer, and a single-page app can
 * change the URL in the same task, so nothing is deferred. The exception is a Pageview before
 * `load`: it waits for the navigation timings, and leaves at `pagehide` if the visitor goes
 * away first.
 */
export function track(eventName: string, dimensions: Partial<MonitorioRUMEvent> = {}): void {
  if (typeof window === 'undefined') return;
  if (eventName === 'Error') {
    log('"Error" events are not sent: RUM does not report errors. Use @monitorio/browser for error tracking.');
    return;
  }
  // A page that Speculation Rules prerender is not a visit until the visitor opens it.
  if (prerendering()) {
    document.addEventListener('prerenderingchange', () => track(eventName, dimensions), { once: true });
    return;
  }
  if (eventName !== 'Pageview' || document.readyState === 'complete') {
    collect(eventName, dimensions);
    return;
  }
  let sent = false;
  const run = () => {
    if (sent) return;
    sent = true;
    collect(eventName, dimensions);
  };
  // After the load event, so that its start time is in the navigation timings.
  window.addEventListener('load', () => setTimeout(run, 0), { once: true });
  window.addEventListener('pagehide', run, { once: true });
}

function collect(eventName: string, dimensions: Partial<MonitorioRUMEvent>): void {
  const event: MonitorioRUMEvent = {
    client_key: current.clientKey as string,
    environment: current.environment,
    event_name: eventName,
    user_agent: navigator.userAgent,
    url: pageUrl(),
    referrer: referrer(),
    language: navigator.language,
    connection_type: connectionType(),
    screen_width: window.innerWidth,
    timezone: timezone(),
    ...utmParams(),
    ...pageLoadTimings(eventName),
    ...dimensions,
  };
  const result = applyBeforeSend(event);
  if (result && shouldCollect(result)) {
    // The navigation timings go with the first Pageview that leaves.
    if (eventName === 'Pageview') initialPageLoadSent = true;
    send(result);
  }
}

function applyBeforeSend(event: MonitorioRUMEvent): MonitorioRUMEvent | undefined {
  if (!current.beforeSend) return event;
  let changed: MonitorioRUMEvent | null | undefined;
  try {
    changed = current.beforeSend({ ...event });
  } catch (err) {
    log('beforeSend hook failed, skipping event collection', err, true);
    return undefined;
  }
  if (!changed) {
    log('beforeSend hook returned no event, skipping event collection');
    return undefined;
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(event)) result[key] = (changed as unknown as Record<string, unknown>)[key];
  result.client_key = event.client_key;
  return result as unknown as MonitorioRUMEvent;
}

function shouldCollect(event: MonitorioRUMEvent): boolean {
  if (!current.clientKey) {
    log('Bad configuration: missing clientKey', undefined, true);
    return false;
  }
  if (!EVENT_NAME.test(event.event_name || '')) {
    log('Invalid event name.', undefined, true);
    return false;
  }
  if (!current.enabled || disabledOnDevice()) {
    log('Skipping event collection, Monitor.io RUM is disabled.');
    return false;
  }
  if (!current.debug) {
    const skip = skipReason();
    if (skip) {
      log(`Skipping event collection, ${skip}`);
      return false;
    }
  }
  // An SSR framework can report the same page twice when it refreshes on the client.
  if (event.event_name === 'Pageview') {
    const previous = previousPageviewUrl;
    previousPageviewUrl = event.url;
    if (previous && previous === event.url) {
      log('Skipping event collection, duplicate pageview detected');
      return false;
    }
  }
  return true;
}

/** Why a visitor's event is not collected. These rules do not apply in debug mode. */
function skipReason(): string | undefined {
  if (current.honorDNT && navigator.doNotTrack === '1') return "honoring 'Do Not Track'";
  if (current.filterLocalhost && LOCALHOST.test(window.location.hostname)) return 'localhost filter enabled';
  if (window.location.protocol === 'file:') return "can't track from file URLs";
  if ((document.visibilityState as string) === 'prerender') return 'document is pre-rendering';
  if (navigator.webdriver) return 'navigation is automated';
  return undefined;
}

/** `config({ trackMode })` after the start can stop and restart these Pageviews. */
function onHistoryChange(): void {
  if (current.trackMode === 'history') track('Pageview');
}

/** One Pageview for each `pushState` and `popstate`. The function it replaces is called first. */
function patchHistory(): void {
  if (historyPatched || !window.history.pushState) return;
  historyPatched = true;
  const original = window.history.pushState;
  window.history.pushState = function (this: History, ...args: Parameters<History['pushState']>) {
    original.apply(this, args);
    onHistoryChange();
  };
  window.addEventListener('popstate', onHistoryChange);
}

function send(event: MonitorioRUMEvent): void {
  const url = `${String(current.ingestionHost).replace(/\/+$/, '')}/api/rum/events?sdk=${SDK_NAME}/${SDK_VERSION}`;
  const body = JSON.stringify(event);
  try {
    if (navigator.sendBeacon) {
      navigator.sendBeacon(url, body);
    } else {
      void fetch(url, { body, method: 'POST', credentials: 'omit', keepalive: true }).catch(() => {});
    }
    log('Sent event', event);
  } catch (err) {
    log('Could not send event', err);
  }
}

/** The page without its port. The query and the fragment are sent only when configured. */
function pageUrl(): string {
  const { protocol, hostname, pathname, search, hash } = window.location;
  const parts: string[] = [];
  const wanted = current.includeURLQueryParams || [];
  if (wanted.length > 0) {
    const params = new URLSearchParams(search);
    for (const name of wanted) {
      if (!params.has(name)) continue;
      const value = params.get(name);
      parts.push(value ? `${name}=${value}` : name);
    }
  }
  const query = parts.length > 0 ? `?${parts.join('&')}` : '';
  return `${protocol}//${hostname}${pathname}${query}${current.includeURLFragment ? hash : ''}`;
}

/** The referring page without its query, when it is on another host. */
function referrer(): string | undefined {
  try {
    if (!document.referrer) return undefined;
    const parsed = new URL(document.referrer);
    if (parsed.hostname.toLowerCase() === window.location.hostname.toLowerCase()) return undefined;
    return `${parsed.protocol}//${parsed.hostname}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function queryValue(pattern: RegExp): string | undefined {
  const match = window.location.search.match(pattern);
  return match ? match[2] : undefined;
}

function utmParams(): Partial<MonitorioRUMEvent> {
  return {
    utm_source: queryValue(/[?&](ref|source|utm_source)=([^?&]+)/),
    utm_campaign: queryValue(/[?&](utm_campaign)=([^?&]+)/),
    utm_medium: queryValue(/[?&](utm_medium)=([^?&]+)/),
    utm_content: queryValue(/[?&](utm_content)=([^?&]+)/),
    utm_term: queryValue(/[?&](utm_term)=([^?&]+)/),
  };
}

/** `4g`, `3g`, ... where the browser has the Network Information API. */
function connectionType(): string | undefined {
  const connection = (navigator as Navigator & { connection?: { effectiveType?: string } }).connection;
  return connection && connection.effectiveType ? connection.effectiveType : undefined;
}

function timezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function wholeNumber(value: number | undefined): number | undefined {
  if (!value) return undefined;
  const rounded = Math.ceil(value);
  return isNaN(rounded) || rounded < 0 ? undefined : rounded;
}

/** Navigation timings, for the first Pageview of the document only. */
function pageLoadTimings(eventName: string): Partial<MonitorioRUMEvent> {
  if (eventName !== 'Pageview' || initialPageLoadSent) return {};
  try {
    const entry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (!entry) return {};
    return {
      page_load_dns: wholeNumber(entry.domainLookupEnd - entry.domainLookupStart),
      page_load_connect: wholeNumber(entry.connectEnd - entry.connectStart),
      page_load_ssl: entry.secureConnectionStart
        ? wholeNumber(entry.requestStart - entry.secureConnectionStart)
        : undefined,
      page_load_ttfb: wholeNumber(entry.responseStart - entry.requestStart),
      page_load_download: wholeNumber(entry.responseEnd - entry.responseStart),
      page_load_dom_content_loaded: wholeNumber(entry.domContentLoadedEventEnd - entry.responseEnd),
      page_load_render: wholeNumber(entry.domComplete - entry.domContentLoadedEventEnd),
      page_load_total: wholeNumber(entry.loadEventStart),
      page_load_transfer_size: wholeNumber(entry.transferSize),
    };
  } catch (err) {
    log('Error while loading performance metrics', err);
    return {};
  }
}
