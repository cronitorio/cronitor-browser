import type { CronitorEvent, SeverityLevel } from './types.js';

export const MAX_EVENT_BYTES = 200 * 1024;
const TRIMMED_BREADCRUMBS = 20;
const KEEP_CONTEXTS = new Set(['browser', 'os', 'runtime', 'react', 'nextjs']);
const FRAME_STRIP_FIELDS = ['vars', 'pre_context', 'post_context', 'context_line'] as const;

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

export function serializeEvent(event: CronitorEvent): { json: string; bytes: number } {
  let json = JSON.stringify(jsonSafe(event, 8, 200));
  let bytes = utf8ByteLength(json);
  if (bytes <= MAX_EVENT_BYTES) {
    return { json, bytes };
  }

  const copy: CronitorEvent = JSON.parse(json);

  const recheck = (): boolean => {
    copy.extra = { ...(copy.extra || {}), _trimmed: true };
    json = JSON.stringify(copy);
    bytes = utf8ByteLength(json);
    return bytes <= MAX_EVENT_BYTES;
  };

  if (Array.isArray(copy.breadcrumbs) && copy.breadcrumbs.length > 0) {
    if (copy.breadcrumbs.length > TRIMMED_BREADCRUMBS) {
      copy.breadcrumbs = copy.breadcrumbs.slice(-TRIMMED_BREADCRUMBS);
      if (recheck()) return { json, bytes };
    }
    if (copy.breadcrumbs.length > 0) {
      delete copy.breadcrumbs;
      if (recheck()) return { json, bytes };
    }
  }

  if (copy.extra && typeof copy.extra === 'object') {
    const entries: Array<[string, number]> = [];
    for (const key of Object.keys(copy.extra)) {
      if (key === '_trimmed') continue;
      const valSize = utf8ByteLength(JSON.stringify(copy.extra[key]));
      if (valSize > 11) {
        entries.push([key, valSize]);
      }
    }
    entries.sort((a, b) => b[1] - a[1]);
    let estBytes = bytes;
    let trimmedExtra = false;
    for (const [key, valSize] of entries) {
      copy.extra[key] = '[Trimmed]';
      trimmedExtra = true;
      estBytes -= valSize - 11;
      if (estBytes <= MAX_EVENT_BYTES) {
        if (recheck()) return { json, bytes };
        estBytes = bytes;
      }
    }
    if (trimmedExtra && recheck()) return { json, bytes };
  }

  if (copy.contexts && typeof copy.contexts === 'object') {
    let removedContext = false;
    for (const key of Object.keys(copy.contexts)) {
      if (!KEEP_CONTEXTS.has(key)) {
        delete copy.contexts[key];
        removedContext = true;
      }
    }
    if (removedContext) {
      if (Object.keys(copy.contexts).length === 0) delete copy.contexts;
      if (recheck()) return { json, bytes };
    }
  }

  if (copy.exception && Array.isArray(copy.exception.values)) {
    let strippedFrame = false;
    for (const val of copy.exception.values) {
      const frames = val.stacktrace?.frames;
      if (!Array.isArray(frames)) continue;
      for (const frame of frames) {
        const rec = frame as unknown as Record<string, unknown>;
        for (const field of FRAME_STRIP_FIELDS) {
          if (field in rec) {
            delete rec[field];
            strippedFrame = true;
          }
        }
      }
    }
    if (strippedFrame) {
      recheck();
    }
  }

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
