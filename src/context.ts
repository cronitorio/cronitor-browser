import type { RequestInfo } from './types.js';

interface NavigatorUAData {
  brands?: Array<{ brand: string; version: string }>;
  mobile?: boolean;
  platform?: string;
}

// The names the Next.js server entry filters in the query string of a request.
const SENSITIVE_NAME_RE =
  /(?:auth|token|secret|password|passwd|pwd|csrf|xsrf|session|cookie|key|jwt|bearer|sso|saml|credentials|sid|identity)/i;

/** Replaces the value of each sensitive query parameter of a URL by `[Filtered]`. */
export function filterUrlQuery(rawUrl: string): string {
  const start = rawUrl.indexOf('?') + 1;
  if (!start) return rawUrl;
  const hash = rawUrl.indexOf('#', start);
  const end = hash < 0 ? rawUrl.length : hash;
  const query = rawUrl
    .slice(start, end)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      const name = pair.slice(0, eq);
      let decoded = name;
      try {
        decoded = decodeURIComponent(name.replace(/\+/g, ' '));
      } catch {
        // keep the name as written
      }
      return SENSITIVE_NAME_RE.test(name) || SENSITIVE_NAME_RE.test(decoded) ? `${name}=[Filtered]` : pair;
    })
    .join('&');
  return rawUrl.slice(0, start) + query + rawUrl.slice(end);
}

export function collectRequestInfo(): RequestInfo | undefined {
  const req: RequestInfo = {};
  if (typeof location !== 'undefined' && typeof location.href === 'string') {
    req.url = location.href;
  }
  const headers: Record<string, string> = {};
  if (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' && navigator.userAgent) {
    headers['User-Agent'] = navigator.userAgent;
  }
  if (typeof document !== 'undefined' && typeof document.referrer === 'string' && document.referrer) {
    // The page before this one can carry a reset token or a session in its query string.
    headers['Referer'] = filterUrlQuery(document.referrer);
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
