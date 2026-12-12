import type { MonitorioBrowserOptions, MonitorioEvent } from './types.js';
import { SDK_NAME, SDK_VERSION } from './version.js';
import { serializeEvent, utf8ByteLength } from './serialize.js';

export const DEFAULT_INGEST_URL = 'https://ingest.monitor.io';
export const MAX_RETRY_AFTER_MS = 60_000;
const VALID_KEY_RE = /^[0-9a-f]{32}$/i;

export interface ResolvedCredentials {
  ingestKey: string;
  baseUrl: string;
  endpointUrl: string;
  envelopeUrl: string;
  publicDsn: string;
}

interface ParsedUrl {
  scheme: string;
  netloc: string;
  prefix: string;
}

export function parseIngestUrl(ingestUrl?: string): ParsedUrl | null {
  if (ingestUrl !== undefined && typeof ingestUrl !== 'string') {
    return null;
  }
  let raw = (ingestUrl || DEFAULT_INGEST_URL).trim();
  if (!raw) raw = DEFAULT_INGEST_URL;
  if (!raw.includes('://')) {
    raw = `https://${raw}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return null;
  }
  const scheme = parsed.protocol.slice(0, -1);
  const netloc = parsed.host;
  const trimmedPath = parsed.pathname.replace(/^\/+$/, '').replace(/^\/+|\/+$/g, '');
  const prefix = trimmedPath ? `/${trimmedPath}` : '';
  return { scheme, netloc, prefix };
}

function isValidKeyShape(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  return VALID_KEY_RE.test(key.trim());
}

export function parseDsn(dsn: string): { ingestKey: string; ingestUrl: string } | null {
  if (typeof dsn !== 'string' || !dsn.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(dsn.trim());
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || !parsed.username) {
    return null;
  }
  const key = decodeURIComponent(parsed.username).trim();
  if (!isValidKeyShape(key)) return null;

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const lastSlash = cleanPath.lastIndexOf('/');
  const projectId = lastSlash >= 0 ? cleanPath.slice(lastSlash + 1) : '';
  if (!/^\d{1,18}$/.test(projectId)) return null;
  const prefix = lastSlash > 0 ? cleanPath.slice(0, lastSlash) : '';
  const ingestUrl = `${parsed.protocol}//${parsed.host}${prefix}`;
  return { ingestKey: key, ingestUrl };
}

export function resolveCredentials(
  options: Pick<MonitorioBrowserOptions, 'ingestKey' | 'ingestUrl' | 'dsn'>,
  sdkName = SDK_NAME,
): ResolvedCredentials | null {
  let key: string | undefined = options.ingestKey;
  let rawUrl: string | undefined = options.ingestUrl;

  if (!key && options.dsn) {
    const parsedDsn = parseDsn(options.dsn);
    if (!parsedDsn) return null;
    key = parsedDsn.ingestKey;
    if (!rawUrl) rawUrl = parsedDsn.ingestUrl;
  }

  if (!isValidKeyShape(key)) return null;
  const ingestKey = key.trim();

  const parts = parseIngestUrl(rawUrl);
  if (!parts) return null;

  const baseUrl = `${parts.scheme}://${parts.netloc}${parts.prefix}`;
  const endpointUrl = `${baseUrl}/e`;
  const client = `${sdkName}/${SDK_VERSION}`;
  const envelopeUrl =
    `${endpointUrl}?sentry_key=${encodeURIComponent(ingestKey)}` +
    `&sentry_version=7&sentry_client=${encodeURIComponent(client)}`;
  const publicDsn = `${parts.scheme}://${ingestKey}@${parts.netloc}${parts.prefix}/1`;

  return { ingestKey, baseUrl, endpointUrl, envelopeUrl, publicDsn };
}

export function serializeEnvelope(
  event: MonitorioEvent,
  sentAt = new Date(),
  sdkName = SDK_NAME,
  maxEventBytes?: number,
): { body: string; bytes: number; eventBytes: number } {
  const { json: eventJson, bytes: eventBytes } = serializeEvent(event, maxEventBytes);
  const header = JSON.stringify({
    event_id: event.event_id,
    sent_at: sentAt.toISOString(),
    sdk: { name: sdkName, version: SDK_VERSION },
  });
  const itemHeader = JSON.stringify({
    type: 'event',
    length: eventBytes,
  });
  const body = `${header}\n${itemHeader}\n${eventJson}\n`;
  return { body, bytes: utf8ByteLength(body), eventBytes };
}

function getHeader(
  headers: Record<string, string> | { get(name: string): string | null } | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get(n: string): string | null }).get(name);
  }
  const rec = headers as Record<string, string>;
  const lower = name.toLowerCase();
  for (const key of Object.keys(rec)) {
    if (key.toLowerCase() === lower) return rec[key];
  }
  return null;
}

export function parseRateLimitMs(
  headers: Record<string, string> | { get(name: string): string | null } | undefined,
  now = Date.now(),
): number {
  const limits = getHeader(headers, 'x-sentry-rate-limits');
  if (limits) {
    let maxDelay = -1;
    for (const entry of limits.split(',')) {
      const parts = entry.trim().split(':');
      const sec = Number(parts[0]);
      if (!Number.isFinite(sec) || sec < 0) continue;
      const categories = (parts[1] || '').trim();
      // Empty categories applies to all categories; otherwise check for error/default.
      if (!categories || categories.split(';').some((c) => c.trim() === 'error' || c.trim() === 'default')) {
        if (sec > maxDelay) maxDelay = sec;
      }
    }
    if (maxDelay >= 0) {
      return Math.min(maxDelay * 1000, MAX_RETRY_AFTER_MS);
    }
  }

  const retryAfter = getHeader(headers, 'retry-after');
  if (retryAfter) {
    const trimmed = retryAfter.trim();
    const sec = Number(trimmed);
    if (Number.isFinite(sec) && sec >= 0) {
      return Math.min(sec * 1000, MAX_RETRY_AFTER_MS);
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      return Math.max(0, Math.min(parsedDate - now, MAX_RETRY_AFTER_MS));
    }
  }

  return MAX_RETRY_AFTER_MS;
}
