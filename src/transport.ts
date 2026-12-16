import type { MonitorioEvent, TransportFn, TransportResponse } from './types.js';
import { parseRateLimitMs, serializeEnvelope } from './protocol.js';
import { MAX_EVENT_BYTES } from './serialize.js';

const MAX_IN_FLIGHT = 30;
// Browsers allow about 64 KiB of keepalive request bodies in flight for a page, counted
// together with sendBeacon. Only a keepalive request survives when the page goes away.
const MAX_KEEPALIVE_BYTES = 60 * 1024;
/** Room for the two header lines of the envelope when an event is cut to fit. */
const ENVELOPE_HEADER_BYTES = 512;
const FETCH_TIMEOUT_MS = 30_000;
const CONTENT_TYPE = 'text/plain;charset=UTF-8';

export interface TransportOptions {
  envelopeUrl: string;
  sdkName: string;
  /** Sent as the User-Agent header. Only for a Node.js runtime: a browser cannot set it without a CORS preflight. */
  userAgent?: string;
  debug?: boolean;
  customTransport?: TransportFn;
  nativeFetch?: typeof fetch | null;
  nativeWarn?: (...args: unknown[]) => void;
  nativeSetTimeout?: typeof setTimeout;
  fetchTimeoutMs?: number;
}

interface PendingItem {
  url: string;
  body: string;
  bytes: number;
  event: MonitorioEvent;
  /** The request is a keepalive request: its bytes are counted, and it survives the page. */
  keepalive: boolean;
  /** The event went out a second time when the page was hidden. */
  resent?: boolean;
}

export class BrowserTransport {
  private readonly envelopeUrl: string;
  private readonly sdkName: string;
  private readonly headers: Record<string, string>;
  private readonly debug: boolean;
  private readonly customTransport?: TransportFn;
  private readonly nativeFetch: typeof fetch | null;
  private readonly warn: (...args: unknown[]) => void;
  private readonly nativeSetTimeout: typeof setTimeout;
  private readonly fetchTimeoutMs: number;

  private readonly inFlight = new Set<Promise<void>>();
  private readonly activeItems = new Set<PendingItem>();
  private inFlightKeepaliveBytes = 0;
  /** Between `pagehide` and `pageshow`: the browser cancels requests without keepalive. */
  private unloading = false;
  private rateLimitedUntil = 0;
  private reportedRateLimit = false;
  public dropped = 0;

  constructor(options: TransportOptions) {
    this.envelopeUrl = options.envelopeUrl;
    this.sdkName = options.sdkName;
    this.headers = options.userAgent
      ? { 'Content-Type': CONTENT_TYPE, 'User-Agent': options.userAgent }
      : { 'Content-Type': CONTENT_TYPE };
    this.debug = Boolean(options.debug);
    this.customTransport = options.customTransport;
    this.nativeFetch =
      options.nativeFetch !== undefined
        ? options.nativeFetch
        : typeof globalThis.fetch === 'function'
          ? globalThis.fetch.bind(globalThis)
          : null;
    this.warn = options.nativeWarn || ((...args: unknown[]) => console.warn(...args));
    this.nativeSetTimeout = options.nativeSetTimeout || globalThis.setTimeout.bind(globalThis);
    this.fetchTimeoutMs =
      typeof options.fetchTimeoutMs === 'number' && options.fetchTimeoutMs > 0
        ? options.fetchTimeoutMs
        : FETCH_TIMEOUT_MS;
  }

  public isRateLimited(now = Date.now()): boolean {
    return this.rateLimitedUntil > now;
  }

  public send(event: MonitorioEvent): Promise<void> | null {
    const now = Date.now();
    if (this.rateLimitedUntil > now) {
      this.dropped += 1;
      if (this.debug && !this.reportedRateLimit) {
        this.reportedRateLimit = true;
        this.warn(
          `[monitorio-browser] Rate limited for ${Math.ceil((this.rateLimitedUntil - now) / 1000)}s; dropping event.`,
        );
      }
      return null;
    }

    if (this.inFlight.size >= MAX_IN_FLIGHT) {
      this.dropped += 1;
      if (this.debug) {
        this.warn(`[monitorio-browser] Transport queue full (${MAX_IN_FLIGHT}); dropping event.`);
      }
      return null;
    }

    let serialized: { body: string; bytes: number; eventBytes: number };
    try {
      serialized = serializeEnvelope(event, new Date(), this.sdkName);
    } catch (err) {
      if (this.debug) this.warn('[monitorio-browser] Failed to serialize envelope:', err);
      return null;
    }

    // The server discards an event that is too large. Sending it would only use the network.
    if (serialized.eventBytes > MAX_EVENT_BYTES) {
      this.dropped += 1;
      if (this.debug) {
        this.warn(
          `[monitorio-browser] Event dropped: ${serialized.eventBytes} bytes after trimming, the limit is ${MAX_EVENT_BYTES}.`,
        );
      }
      return null;
    }

    const item: PendingItem = {
      url: this.envelopeUrl,
      body: serialized.body,
      bytes: serialized.bytes,
      event,
      keepalive: false,
    };
    this.activeItems.add(item);

    const task = this._deliver(item)
      .catch((err) => {
        if (this.debug) this.warn('[monitorio-browser] Transport error:', err);
      })
      .finally(() => {
        this.inFlight.delete(task);
        this.activeItems.delete(item);
      });

    this.inFlight.add(task);
    return task;
  }

  private async _deliver(item: PendingItem): Promise<void> {
    if (this.customTransport) {
      const res = await this.customTransport({
        url: item.url,
        body: item.body,
        headers: { ...this.headers },
        event: item.event,
      });
      this._handleResponse(res);
      return;
    }

    if (this.nativeFetch && (this._reserveKeepalive(item) || !this.unloading)) {
      await this._fetch(item);
      return;
    }

    // There is no fetch, or the page goes away and the event does not fit a keepalive request.
    if (!this._sendViaBeacon(item)) {
      this.dropped += 1;
      if (this.debug) {
        this.warn(
          `[monitorio-browser] Event dropped: ${item.bytes} bytes cannot be sent` +
            (this.unloading ? ' while the page unloads.' : '.'),
        );
      }
    }
  }

  /**
   * Counts the item against the keepalive budget. While the page goes away an item that
   * does not fit is cut to what is left of the budget. False when the item still does not fit.
   */
  private _reserveKeepalive(item: PendingItem): boolean {
    const room = MAX_KEEPALIVE_BYTES - this.inFlightKeepaliveBytes;
    if (item.bytes > room && this.unloading && room > ENVELOPE_HEADER_BYTES) {
      try {
        const cut = serializeEnvelope(item.event, new Date(), this.sdkName, room - ENVELOPE_HEADER_BYTES);
        item.body = cut.body;
        item.bytes = cut.bytes;
      } catch {
        // keep the item as it is
      }
    }
    if (item.bytes > room) return false;
    item.keepalive = true;
    this.inFlightKeepaliveBytes += item.bytes;
    return true;
  }

  private async _fetch(item: PendingItem): Promise<void> {
    const nativeFetch = this.nativeFetch as typeof fetch;
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const init: RequestInit = {
        method: 'POST',
        body: item.body,
        headers: { ...this.headers },
        mode: 'cors',
        credentials: 'omit',
        keepalive: item.keepalive,
      };
      if (typeof AbortController === 'function') {
        controller = new AbortController();
        init.signal = controller.signal;
      }
      let fetchPromise: Promise<Response>;
      try {
        fetchPromise = nativeFetch(item.url, init);
      } catch (syncErr) {
        if (item.keepalive && init.signal) {
          delete init.signal;
          controller = undefined;
          fetchPromise = nativeFetch(item.url, init);
        } else {
          throw syncErr;
        }
      }
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = this.nativeSetTimeout(() => {
          timedOut = true;
          try {
            controller?.abort();
          } catch {
            // ignore
          }
          reject(new Error(`Transport fetch timed out after ${this.fetchTimeoutMs}ms`));
        }, this.fetchTimeoutMs);
      });
      // The browser keeps the bytes of a keepalive request reserved until the answer was read
      // to its end. Without this the next large event is refused although nothing is in flight.
      const answered = fetchPromise.then(async (response) => {
        if (item.keepalive) {
          try {
            await response.text();
          } catch {
            // ignore
          }
        }
        return response;
      });
      this._handleResponse(await Promise.race([answered, timeoutPromise]));
    } catch (err) {
      if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
        this.dropped += 1;
      }
      throw err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (item.keepalive) {
        this.inFlightKeepaliveBytes = Math.max(0, this.inFlightKeepaliveBytes - item.bytes);
      }
    }
  }

  private _handleResponse(res: TransportResponse | Response | void): void {
    if (!res || typeof res.status !== 'number') return;
    if (res.status === 429) {
      const delayMs = parseRateLimitMs(res.headers);
      this.rateLimitedUntil = Date.now() + delayMs;
      this.reportedRateLimit = false;
      if (this.debug) {
        this.warn(`[monitorio-browser] Received HTTP 429; pausing for ${Math.ceil(delayMs / 1000)}s.`);
      }
    } else if (res.status >= 400 && this.debug) {
      this.warn(`[monitorio-browser] Ingest returned HTTP ${res.status}.`);
    }
  }

  private _sendViaBeacon(item: PendingItem): boolean {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      try {
        return navigator.sendBeacon(item.url, item.body);
      } catch {
        return false;
      }
    }
    return false;
  }

  /**
   * The page goes away. A request without keepalive that is still in flight is cancelled by
   * the browser, so its event is sent again, cut to fit a keepalive request. The server
   * counts an event id once.
   */
  public pageHide(): void {
    this.unloading = true;
    if (this.customTransport || !this.nativeFetch) return;
    for (const item of this.activeItems) {
      if (item.keepalive || item.resent) continue;
      item.resent = true;
      const again: PendingItem = { ...item };
      if (this._reserveKeepalive(again)) {
        this._fetch(again).catch(() => {
          // the first request reports its own failure
        });
      } else {
        this._sendViaBeacon(again);
      }
    }
  }

  /** The page is shown again, for example from the back/forward cache. */
  public pageShow(): void {
    this.unloading = false;
  }

  public async flush(timeoutMs?: number): Promise<boolean> {
    if (this.inFlight.size === 0) return true;
    const pending = Promise.all(Array.from(this.inFlight)).then(() => true);
    if (typeof timeoutMs !== 'number' || !(timeoutMs > 0)) {
      return pending;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([pending, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
