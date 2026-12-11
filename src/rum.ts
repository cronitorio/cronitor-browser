// Real user monitoring: pageviews (and, in later steps, Web Vitals and custom events) for a
// Cronitor Site. This entry point is separate from the error SDK and must not import it:
// a site that only wants analytics does not download the error code.
//
// The API and the event payload follow `@cronitorio/cronitor-rum`, so a migration is a
// change of the import.

/** One event as the RUM ingest API (`POST {ingestionHost}/api/rum/events`) reads it. */
export interface CronitorRUMEvent {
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
}

export interface CronitorRUMConfig {
  /** The client key of the Site. */
  clientKey?: string;
  /** The environment of the events. Default: the default environment of the account. */
  environment?: string;
  /** Logs to the console, and collects from automated browsers. Default: false. */
  debug?: boolean;
  /** When false, no event is sent. Default: true. */
  enabled?: boolean;
  /** The host of the ingest API. Default: `https://rum.cronitor.io`. */
  ingestionHost?: string;
  /**
   * `pageload`: one Pageview for the page load. `history`: also one for each History API
   * navigation. `off`: no automatic Pageview; call `track('Pageview')`.
   * Default: `off` for `load()`.
   */
  trackMode?: 'pageload' | 'history' | 'off';
}

const EVENT_NAME = /^[a-zA-Z][a-zA-Z0-9_\-.]{0,63}$/;

let current: CronitorRUMConfig = defaults();
let initialPageLoadSent = false;
let previousPageviewUrl: string | undefined;
let historyPatched = false;

function defaults(): CronitorRUMConfig {
  return { ingestionHost: 'https://rum.cronitor.io', debug: false, enabled: true, trackMode: 'off' };
}

function log(message: string, extra?: unknown, critical?: boolean): void {
  if (!critical && !current.debug) return;
  if (extra !== undefined) console.log(`[Cronitor RUM] ${message}`, extra);
  else console.log(`[Cronitor RUM] ${message}`);
}

/**
 * Starts RUM for a Site. No Pageview is sent unless `trackMode` is `pageload` or `history`.
 * Does nothing outside a browser.
 */
export function load(clientKey: string, conf: CronitorRUMConfig = {}): void {
  if (typeof window === 'undefined') return;
  config({ clientKey, ...conf });
}

/** Changes the configuration. The first call that sets `clientKey` sends the first Pageview. */
export function config(params: CronitorRUMConfig): void {
  if (typeof window === 'undefined') return;
  const hadKey = Boolean(current.clientKey);
  current = { ...current, ...params };
  const mode = current.trackMode;
  if (mode === 'history') patchHistory();
  if ((mode === 'pageload' || mode === 'history') && !hadKey && current.clientKey) {
    track('Pageview');
  }
}

/** Sends one event after the document has loaded. */
export function track(eventName: string, dimensions: Partial<CronitorRUMEvent> = {}): void {
  if (typeof window === 'undefined') return;
  const run = () => setTimeout(() => collect(eventName, dimensions), 0);
  if (document.readyState === 'complete') run();
  else window.addEventListener('load', run, { once: true });
}

function collect(eventName: string, dimensions: Partial<CronitorRUMEvent>): void {
  const event: CronitorRUMEvent = {
    client_key: current.clientKey as string,
    environment: current.environment,
    event_name: eventName,
    user_agent: navigator.userAgent,
    url: pageUrl(),
    language: navigator.language,
    screen_width: window.innerWidth,
    timezone: timezone(),
    ...pageLoadTimings(eventName),
    ...dimensions,
  };
  if (shouldCollect(event)) send(event);
}

function shouldCollect(event: CronitorRUMEvent): boolean {
  if (!current.clientKey) {
    log('Bad configuration: missing clientKey', undefined, true);
    return false;
  }
  if (!EVENT_NAME.test(event.event_name || '')) {
    log('Invalid event name.', undefined, true);
    return false;
  }
  if (!current.enabled) return false;
  if (!current.debug && navigator.webdriver) {
    log('Skipping event collection, navigation is automated', undefined, true);
    return false;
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

/** One Pageview for each `pushState` and `popstate`. The function it replaces is called first. */
function patchHistory(): void {
  if (historyPatched || !window.history.pushState) return;
  historyPatched = true;
  const original = window.history.pushState;
  window.history.pushState = function (this: History, ...args: Parameters<History['pushState']>) {
    original.apply(this, args);
    track('Pageview');
  };
  window.addEventListener('popstate', () => track('Pageview'));
}

function send(event: CronitorRUMEvent): void {
  const url = `${current.ingestionHost}/api/rum/events`;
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

/** The page without its port, query and fragment. */
function pageUrl(): string {
  const { protocol, hostname, pathname } = window.location;
  return `${protocol}//${hostname}${pathname}`;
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
function pageLoadTimings(eventName: string): Partial<CronitorRUMEvent> {
  if (eventName !== 'Pageview' || initialPageLoadSent) return {};
  initialPageLoadSent = true;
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
