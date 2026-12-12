import type { MonitorioEvent, SeverityLevel } from './types.js';

/** The largest event JSON that is sent, in bytes. A larger event is trimmed, or dropped. */
export const MAX_EVENT_BYTES = 200_000;
const TRIMMED_BREADCRUMBS = 20;
const TRIMMED_FRAMES = 20;
const TRIMMED = '[Trimmed]';
const FRAME_STRIP_FIELDS = ['vars', 'pre_context', 'post_context', 'context_line'] as const;

// Caps for the fields that trimming does not cut. The server keeps no more of a tag.
const MAX_TAGS = 50;
const MAX_KEY_LENGTH = 64;
const MAX_TAG_VALUE_LENGTH = 400;
const MAX_FINGERPRINT_PARTS = 32;
const MAX_USER_FIELDS = 50;
const MAX_VALUE_LENGTH = 1024;

const LEVEL_MAP: Record<string, SeverityLevel> = {
  fatal: 'fatal',
  critical: 'fatal',
  error: 'error',
  err: 'error',
  warning: 'warning',
  warn: 'warning',
  info: 'info',
  log: 'info',
  debug: 'debug',
  trace: 'debug',
};

export function normalizeLevel(level: unknown, fallback: SeverityLevel): SeverityLevel {
  if (typeof level !== 'string') return fallback;
  return LEVEL_MAP[level.toLowerCase()] || fallback;
}

export function safeString(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return String(value);
  } catch {
    return '<unrepresentable>';
  }
}

export function truncate(str: string, max: number): string {
  return str.length <= max ? str : str.slice(0, max);
}

export function isErrorLike(value: unknown): value is Error {
  if (value instanceof Error) return true;
  if (!value || typeof value !== 'object') return false;
  const tag = Object.prototype.toString.call(value);
  if (tag === '[object Error]' || tag === '[object DOMException]' || tag === '[object Exception]') {
    return true;
  }
  const obj = value as Record<string, unknown>;
  return typeof obj.message === 'string' && typeof obj.stack === 'string';
}

export function jsonSafe(value: unknown, maxDepth = 6, maxKeys = 50): unknown {
  return _jsonSafe(value, 0, maxDepth, maxKeys, new WeakSet());
}

function _jsonSafe(
  value: unknown,
  depth: number,
  maxDepth: number,
  maxKeys: number,
  seen: WeakSet<object>,
  key?: string,
): unknown {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string') return truncate(value as string, 4096);
  if (type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value as number) ? value : String(value);
  if (type === 'bigint' || type === 'symbol') return safeString(value);
  if (type === 'function') return `[Function: ${(value as { name?: string }).name || 'anonymous'}]`;
  if (type !== 'object') return safeString(value);

  const obj = value as object;
  if (obj instanceof Date) {
    return Number.isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString();
  }
  if (obj instanceof RegExp) {
    return obj.toString();
  }
  if (seen.has(obj)) {
    return '[Circular]';
  }
  if (depth >= maxDepth) {
    return Object.prototype.toString.call(obj);
  }

  // Summarize DOM Event / Element objects cleanly without traversing the whole DOM.
  if (typeof Event !== 'undefined' && obj instanceof Event) {
    const out: Record<string, unknown> = {
      type: obj.type,
      isTrusted: obj.isTrusted,
    };
    if (obj.target) out.target = Object.prototype.toString.call(obj.target);
    if (obj.currentTarget) out.currentTarget = Object.prototype.toString.call(obj.currentTarget);
    return out;
  }
  if (typeof Element !== 'undefined' && obj instanceof Element) {
    return `[${obj.tagName.toLowerCase()}${obj.id ? '#' + obj.id : ''}]`;
  }

  if (isErrorLike(obj)) {
    const errObj = obj as Error & Record<string, unknown>;
    const out: Record<string, unknown> = {
      name: errObj.name || 'Error',
      message: errObj.message || '',
    };
    if (typeof errObj.stack === 'string') out.stack = truncate(errObj.stack, 4096);
    if (errObj.cause !== undefined) out.cause = '[Error]';
    if ('digest' in errObj && typeof errObj.digest === 'string') out.digest = errObj.digest;
    return out;
  }

  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      let slice = obj;
      if (obj.length > maxKeys) {
        if (key === 'breadcrumbs') {
          slice = obj.slice(-maxKeys);
        } else if (key === 'frames') {
          const half = Math.floor(maxKeys / 2);
          slice = obj.slice(0, half).concat(obj.slice(-(maxKeys - half)));
        } else {
          slice = obj.slice(0, maxKeys);
        }
      }
      return slice.map((item) => _jsonSafe(item, depth + 1, maxDepth, maxKeys, seen));
    }
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const propKey of Object.keys(obj)) {
      if (count >= maxKeys) break;
      let prop: unknown;
      try {
        prop = (obj as Record<string, unknown>)[propKey];
      } catch {
        prop = '[Unreadable]';
      }
      if (prop !== undefined && typeof prop !== 'function' && typeof prop !== 'symbol') {
        out[propKey] = _jsonSafe(prop, depth + 1, maxDepth, maxKeys, seen, propKey);
        count += 1;
      }
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function utf8ByteLength(str: string): number {
  if (textEncoder) {
    return textEncoder.encode(str).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

type Json = Record<string, any>;

function isRecord(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sizeOf(value: unknown): number {
  return value === undefined ? 0 : utf8ByteLength(JSON.stringify(value));
}

function capValue(value: unknown, max: number): unknown {
  if (typeof value === 'string') return truncate(value, max);
  return sizeOf(value) > max ? TRIMMED : value;
}

function capRecord(record: unknown, maxKeys: number, maxValueLength: number): unknown {
  if (!isRecord(record)) return record;
  const out: Json = {};
  for (const key of Object.keys(record).slice(0, maxKeys)) {
    out[truncate(key, MAX_KEY_LENGTH)] = capValue(record[key], maxValueLength);
  }
  return out;
}

/** A way to make the event smaller: its size in bytes, and a function that does it and returns the bytes saved. */
type Cut = [size: number, apply: () => number];

function cutKey(cuts: Cut[], record: Json, key: string, replacement?: string): void {
  const size = sizeOf(record[key]) - (replacement ? sizeOf(replacement) : 0);
  if (size <= 0) return;
  cuts.push([
    size,
    () => {
      if (replacement) record[key] = replacement;
      else delete record[key];
      return size;
    },
  ]);
}

/**
 * The event as JSON. Tags, the user and the fingerprint are capped. An event that is still
 * over `MAX_EVENT_BYTES` is cut, the largest part first, until it fits. The parts are: the
 * breadcrumbs before the newest 20, the newest 20 breadcrumbs, each extra value, and each
 * context. The stack traces are cut only when that is not enough: the frames before the
 * newest 20, the source lines of frames, the debug IDs. `extra._trimmed` says that something
 * was cut. The result can still be over the limit: the transport drops it then.
 * `maxBytes` is lower for an event that has to fit a keepalive request.
 */
export function serializeEvent(event: MonitorioEvent, maxBytes = MAX_EVENT_BYTES): { json: string; bytes: number } {
  const copy = jsonSafe(event, 8, 200) as Json;
  if (copy.tags) copy.tags = capRecord(copy.tags, MAX_TAGS, MAX_TAG_VALUE_LENGTH);
  if (copy.user) copy.user = capRecord(copy.user, MAX_USER_FIELDS, MAX_VALUE_LENGTH);
  if (Array.isArray(copy.fingerprint)) {
    copy.fingerprint = copy.fingerprint.slice(0, MAX_FINGERPRINT_PARTS).map((part) => capValue(part, MAX_VALUE_LENGTH));
  }

  let json = JSON.stringify(copy);
  let bytes = utf8ByteLength(json);
  if (bytes <= maxBytes) return { json, bytes };

  // Applies the cuts, the largest first, until the event fits. The size is estimated after
  // each cut, and the event is serialized again only when the estimate fits.
  const trim = (cuts: Cut[]): void => {
    cuts.sort((a, b) => b[0] - a[0]);
    let estimate = bytes;
    cuts.forEach((cut, index) => {
      if (bytes <= maxBytes) return;
      estimate -= cut[1]();
      if (estimate <= maxBytes || index === cuts.length - 1) {
        copy.extra = { ...(isRecord(copy.extra) ? copy.extra : {}), _trimmed: true };
        json = JSON.stringify(copy);
        estimate = bytes = utf8ByteLength(json);
      }
    });
  };

  const data: Cut[] = [];
  const crumbs = copy.breadcrumbs;
  if (Array.isArray(crumbs) && crumbs.length > 0) {
    const newest = crumbs.slice(-TRIMMED_BREADCRUMBS);
    const olderSize = sizeOf(crumbs) - sizeOf(newest);
    if (olderSize > 0) {
      data.push([
        olderSize,
        () => {
          if (!copy.breadcrumbs) return 0;
          copy.breadcrumbs = newest;
          return olderSize;
        },
      ]);
    }
    data.push([
      sizeOf(newest),
      () => {
        const size = sizeOf(copy.breadcrumbs);
        delete copy.breadcrumbs;
        return size;
      },
    ]);
  }
  for (const [record, replacement] of [[copy.extra, TRIMMED], [copy.contexts]]) {
    if (isRecord(record)) {
      for (const key of Object.keys(record)) cutKey(data, record, key, replacement);
    }
  }

  const stack: Cut[] = [];
  cutKey(stack, copy, 'debug_meta');
  const traces: Json[] = [];
  let olderFrames = 0;
  let sourceLines = 0;
  for (const value of (isRecord(copy.exception) && Array.isArray(copy.exception.values) && copy.exception.values) || []) {
    const trace = isRecord(value) && value.stacktrace;
    if (!isRecord(trace) || !Array.isArray(trace.frames)) continue;
    traces.push(trace);
    olderFrames += sizeOf(trace.frames) - sizeOf(trace.frames.slice(-TRIMMED_FRAMES));
    for (const frame of trace.frames) {
      for (const field of FRAME_STRIP_FIELDS) sourceLines += isRecord(frame) ? sizeOf(frame[field]) : 0;
    }
  }
  if (olderFrames > 0) {
    stack.push([
      olderFrames,
      () => {
        for (const trace of traces) trace.frames = trace.frames.slice(-TRIMMED_FRAMES);
        return olderFrames;
      },
    ]);
  }
  if (sourceLines > 0) {
    stack.push([
      sourceLines,
      () => {
        for (const trace of traces) {
          for (const frame of trace.frames) {
            for (const field of FRAME_STRIP_FIELDS) if (isRecord(frame)) delete frame[field];
          }
        }
        return sourceLines;
      },
    ]);
  }

  // When all of the data is not enough, the stack traces are what is large: they go first,
  // and the data is cut only as far as is still needed.
  const dataIsEnough = bytes - data.reduce((sum, cut) => sum + cut[0], 0) <= maxBytes;
  trim(dataIsEnough ? data : stack);
  trim(dataIsEnough ? stack : data);

  return { json, bytes };
}

export function generateEventId(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function nowSeconds(): number {
  return Date.now() / 1000;
}
