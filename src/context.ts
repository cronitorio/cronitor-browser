import type { RequestInfo } from './types.js';

interface NavigatorUAData {
  brands?: Array<{ brand: string; version: string }>;
  mobile?: boolean;
  platform?: string;
}

// The names whose query values are filtered also with `sendDefaultPii: true`.
const SENSITIVE_NAME_RE =
  /(?:auth|token|secret|password|passwd|pwd|csrf|xsrf|session|cookie|key|jwt|bearer|sso|saml|credentials|sid|identity)/i;

/** What a query value that is not sent becomes. */
export const FILTERED = '[Filtered]';

function isSensitiveName(name: string): boolean {
  if (SENSITIVE_NAME_RE.test(name)) return true;
  try {
    return SENSITIVE_NAME_RE.test(decodeURIComponent(name.replace(/\+/g, ' ')));
  } catch {
    // A malformed escape: the name as written was tested.
    return false;
  }
}

/**
 * Filters a query string (the part after `?`, without the fragment). Each
 * `name=value` pair keeps its name. Without `sendDefaultPii` every value
 * becomes `[Filtered]`; with it, only the values of sensitive names do. A
 * parameter without `=` and an empty pair stay as they are. Only `&`
 * separates pairs: a `;` is part of the value.
 */
export function filterQueryString(query: string, sendDefaultPii = false): string {
  if (!query) return query;
  return query
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      const name = pair.slice(0, eq);
      return !sendDefaultPii || isSensitiveName(name) ? `${name}=${FILTERED}` : pair;
    })
    .join('&');
}

/**
 * Filters the fragment of a URL (the part after `#`). A fragment can hold a
 * query (hash routing: `#/orders?page=2`) or name=value pairs (the answer of
 * an OAuth sign-in: `#access_token=...`). Both go through filterQueryString.
 * A fragment without `?` and `=` (an anchor, a hash route) stays as it is.
 */
function filterFragment(fragment: string, sendDefaultPii: boolean): string {
  const q = fragment.indexOf('?');
  if (q >= 0) return fragment.slice(0, q + 1) + filterQueryString(fragment.slice(q + 1), sendDefaultPii);
  return fragment.indexOf('=') >= 0 ? filterQueryString(fragment, sendDefaultPii) : fragment;
}

/**
 * Filters the query and the fragment of a URL (absolute or relative) with
 * filterQueryString. The path stays as it is. Every place that sends a URL of
 * the page or of a request uses this function.
 */
export function filterUrlQuery(rawUrl: string, sendDefaultPii = false): string {
  if (!rawUrl) return rawUrl;
  const hash = rawUrl.indexOf('#');
  const beforeHash = hash < 0 ? rawUrl : rawUrl.slice(0, hash);
  const q = beforeHash.indexOf('?');
  const head = q < 0 ? beforeHash : beforeHash.slice(0, q + 1) + filterQueryString(beforeHash.slice(q + 1), sendDefaultPii);
  return hash < 0 ? head : `${head}#${filterFragment(rawUrl.slice(hash + 1), sendDefaultPii)}`;
}

/** The request of a browser event: the page URL and the headers the page can tell. */
export function collectRequestInfo(sendDefaultPii = false): RequestInfo | undefined {
  const req: RequestInfo = {};
  if (typeof location !== 'undefined' && typeof location.href === 'string') {
    req.url = filterUrlQuery(location.href, sendDefaultPii);
  }
  const headers: Record<string, string> = {};
  if (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' && navigator.userAgent) {
    headers['User-Agent'] = navigator.userAgent;
  }
  if (typeof document !== 'undefined' && typeof document.referrer === 'string' && document.referrer) {
    // The page before this one can carry a reset token or a session in its query string.
    headers['Referer'] = filterUrlQuery(document.referrer, sendDefaultPii);
  }
  if (Object.keys(headers).length > 0) {
    req.headers = headers;
  }
  return req.url || req.headers ? req : undefined;
}

export function parseUserAgent(ua: string): {
  browser?: { name: string; version?: string };
  os?: { name: string; version?: string };
  device?: { family: string };
} {
  const result: {
    browser?: { name: string; version?: string };
    os?: { name: string; version?: string };
    device?: { family: string };
  } = {};

  if (!ua) return result;

  // Browser detection (order matters: Edge/Opera/Chrome/Firefox/Safari)
  const browserMatch =
    /(Edg|EdgA|EdgiOS)\/([\d.]+)/.exec(ua) ||
    /(OPR|Opera)\/([\d.]+)/.exec(ua) ||
    /(HeadlessChrome|Chrome|CriOS)\/([\d.]+)/.exec(ua) ||
    /(Firefox|FxiOS)\/([\d.]+)/.exec(ua) ||
    /Version\/([\d.]+).*?(Safari)/.exec(ua);

  if (browserMatch) {
    if (browserMatch[2] === 'Safari') {
      result.browser = { name: 'Safari', version: browserMatch[1] };
    } else {
      const rawName = browserMatch[1];
      const name =
        rawName === 'Edg' || rawName === 'EdgA' || rawName === 'EdgiOS'
          ? 'Edge'
          : rawName === 'OPR'
            ? 'Opera'
            : rawName === 'CriOS'
              ? 'Chrome'
              : rawName === 'FxiOS'
                ? 'Firefox'
                : rawName;
      result.browser = { name, version: browserMatch[2] };
    }
  }

  // OS detection
  let osMatch: RegExpExecArray | null;
  if ((osMatch = /(?:iPhone|iPad|iPod).*?OS\s([\d_]+)/.exec(ua))) {
    result.os = { name: 'iOS', version: osMatch[1].replace(/_/g, '.') };
    result.device = { family: /iPad/.test(ua) ? 'iPad' : 'iPhone' };
  } else if ((osMatch = /Android\s([\d.]+)/.exec(ua))) {
    result.os = { name: 'Android', version: osMatch[1] };
    result.device = { family: 'Android' };
  } else if ((osMatch = /Mac OS X\s([\d_]+)/.exec(ua))) {
    result.os = { name: 'macOS', version: osMatch[1].replace(/_/g, '.') };
  } else if ((osMatch = /Windows NT\s([\d.]+)/.exec(ua))) {
    result.os = { name: 'Windows', version: osMatch[1] };
  } else if (/CrOS/.test(ua)) {
    result.os = { name: 'Chrome OS' };
  } else if (/Linux/.test(ua)) {
    result.os = { name: 'Linux' };
  }

  return result;
}

export function collectBrowserContexts(): Record<string, Record<string, unknown>> {
  const contexts: Record<string, Record<string, unknown>> = {};

  const ua = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  const uaData =
    typeof navigator !== 'undefined'
      ? ((navigator as unknown as { userAgentData?: NavigatorUAData }).userAgentData ?? undefined)
      : undefined;

  const parsed = parseUserAgent(ua);

  // Prefer navigator.userAgentData when it provides meaningful brand/platform info,
  // falling back to UA string parsing.
  let browser = parsed.browser;
  if (uaData && Array.isArray(uaData.brands) && uaData.brands.length > 0) {
    const meaningful = uaData.brands.find(
      (b) => b.brand && !/not.?a.?brand/i.test(b.brand) && b.brand !== 'Chromium',
    ) || uaData.brands.find((b) => b.brand && !/not.?a.?brand/i.test(b.brand));
    if (meaningful) {
      browser = {
        name: meaningful.brand,
        version: parsed.browser?.version || meaningful.version,
      };
    }
  }
  if (browser) contexts.browser = browser;

  let os = parsed.os;
  if (uaData && uaData.platform) {
    os = {
      name: uaData.platform,
      ...(parsed.os?.version ? { version: parsed.os.version } : {}),
    };
  }
  if (os) contexts.os = os;

  if (parsed.device) {
    contexts.device = parsed.device;
  } else if (uaData && uaData.mobile) {
    contexts.device = { family: 'Mobile' };
  }

  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
      const opts = Intl.DateTimeFormat().resolvedOptions();
      const culture: Record<string, unknown> = {};
      if (opts.calendar) culture.calendar = opts.calendar;
      if (opts.locale) culture.locale = opts.locale;
      if (opts.timeZone) culture.timezone = opts.timeZone;
      if (Object.keys(culture).length > 0) {
        contexts.culture = culture;
      }
    }
  } catch {
    // ignore environments with broken Intl
  }

  return contexts;
}
