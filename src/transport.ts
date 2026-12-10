import type { CronitorEvent, TransportFn, TransportResponse } from './types.js';
import { parseRateLimitMs, serializeEnvelope } from './protocol.js';
import { MAX_EVENT_BYTES } from './serialize.js';

const MAX_IN_FLIGHT = 30;
const MAX_KEEPALIVE_BYTES = 60 * 1024;
const FETCH_TIMEOUT_MS = 30_000;
const CONTENT_TYPE = 'text/plain;charset=UTF-8';

export interface TransportOptions {
  envelopeUrl: string;
  sdkName: string;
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
  handedToFetch: boolean;
  beaconSent: boolean;
}

export class BrowserTransport {
  private readonly envelopeUrl: string;
  private readonly sdkName: string;
  private readonly debug: boolean;
  private readonly customTransport?: TransportFn;
  private readonly nativeFetch: typeof fetch | null;
  private readonly warn: (...args: unknown[]) => void;
  private readonly nativeSetTimeout: typeof setTimeout;
  private readonly fetchTimeoutMs: number;

  private readonly inFlight = new Set<Promise<void>>();
  private readonly activeItems = new Set<PendingItem>();
  private inFlightKeepaliveBytes = 0;
  private rateLimitedUntil = 0;
  private reportedRateLimit = false;
  public dropped = 0;

  constructor(options: TransportOptions) {
    this.envelopeUrl = options.envelopeUrl;
    this.sdkName = options.sdkName;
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

  public send(event: CronitorEvent): Promise<void> | null {
    const now = Date.now();
    if (this.rateLimitedUntil > now) {
      this.dropped += 1;
      if (this.debug && !this.reportedRateLimit) {
        this.reportedRateLimit = true;
        this.warn(
          `[cronitor-browser] Rate limited for ${Math.ceil((this.rateLimitedUntil - now) / 1000)}s; dropping event.`,
        );
      }
      return null;
    }

    if (this.inFlight.size >= MAX_IN_FLIGHT) {
      this.dropped += 1;
      if (this.debug) {
        this.warn(`[cronitor-browser] Transport queue full (${MAX_IN_FLIGHT}); dropping event.`);
      }
      return null;
    }

    let serialized: { body: string; bytes: number; eventBytes: number };
    try {
      serialized = serializeEnvelope(event, new Date(), this.sdkName);
    } catch (err) {
      if (this.debug) this.warn('[cronitor-browser] Failed to serialize envelope:', err);
      return null;
    }

    // The server discards an event that is too large. Sending it would only use the network.
    if (serialized.eventBytes > MAX_EVENT_BYTES) {
      this.dropped += 1;
      if (this.debug) {
        this.warn(
          `[cronitor-browser] Event dropped: ${serialized.eventBytes} bytes after trimming, the limit is ${MAX_EVENT_BYTES}.`,
        );
      }
      return null;
    }

    const item: PendingItem = {
      url: this.envelopeUrl,
      body: serialized.body,
      bytes: serialized.bytes,
      handedToFetch: false,
      beaconSent: false,
    };
    this.activeItems.add(item);

    const task = this._deliver(item, event)
      .catch((err) => {
        if (this.debug) this.warn('[cronitor-browser] Transport error:', err);
      })
      .finally(() => {
        this.inFlight.delete(task);
        this.activeItems.delete(item);
      });

    this.inFlight.add(task);
    return task;
  }

  private async _deliver(item: PendingItem, event: CronitorEvent): Promise<void> {
    const headers = { 'Content-Type': CONTENT_TYPE };

    if (this.customTransport) {
      const res = await this.customTransport({
        url: item.url,
        body: item.body,
        headers,
        event,
      });
      this._handleResponse(res);
      return;
    }

    if (this.nativeFetch) {
      const useKeepalive = this.inFlightKeepaliveBytes + item.bytes <= MAX_KEEPALIVE_BYTES;
      if (useKeepalive) {
        this.inFlightKeepaliveBytes += item.bytes;
      }
      item.handedToFetch = true;
      let controller: AbortController | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        const init: RequestInit = {
          method: 'POST',
          body: item.body,
          headers,
          mode: 'cors',
          credentials: 'omit',
          keepalive: useKeepalive,
        };
        if (typeof AbortController === 'function') {
          controller = new AbortController();
          init.signal = controller.signal;
        }
        let fetchPromise: Promise<Response>;
        try {
          fetchPromise = this.nativeFetch(item.url, init);
        } catch (syncErr) {
          if (useKeepalive && init.signal) {
            delete init.signal;
            controller = undefined;
            fetchPromise = this.nativeFetch(item.url, init);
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
        const response = await Promise.race([fetchPromise, timeoutPromise]);
        this._handleResponse(response);
      } catch (err) {
        if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
          this.dropped += 1;
        }
        throw err;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (useKeepalive) {
          this.inFlightKeepaliveBytes = Math.max(0, this.inFlightKeepaliveBytes - item.bytes);
        }
      }
      return;
    }

    item.beaconSent = true;
    this._sendViaBeacon(item);
  }

  private _handleResponse(res: TransportResponse | Response | void): void {
    if (!res || typeof res.status !== 'number') return;
    if (res.status === 429) {
      const delayMs = parseRateLimitMs(res.headers);
      this.rateLimitedUntil = Date.now() + delayMs;
      this.reportedRateLimit = false;
      if (this.debug) {
        this.warn(`[cronitor-browser] Received HTTP 429; pausing for ${Math.ceil(delayMs / 1000)}s.`);
      }
    } else if (res.status >= 400 && this.debug) {
      this.warn(`[cronitor-browser] Ingest returned HTTP ${res.status}.`);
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

  public flushBeacon(): void {
    if (this.customTransport) return;
    for (const item of this.activeItems) {
      if (!item.handedToFetch && !item.beaconSent) {
        item.beaconSent = true;
        this._sendViaBeacon(item);
      }
    }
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
