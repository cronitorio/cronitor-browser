import type { MonitorioBrowserOptions, MonitorioEvent, ExceptionValue, StackFrame } from './types.js';

export const DEFAULT_IGNORE_ERRORS: ReadonlyArray<RegExp> = [
  /^Script error\.?$/,
  /^Javascript error: Script error\.? on line 0$/,
  /^ResizeObserver loop completed with undelivered notifications\.$/,
  /^ResizeObserver loop limit exceeded$/,
  /^Can't find variable: gmo$/,
  /^undefined is not an object \(evaluating 'a\.[A-Z]'\)$/,
];

function matchesAny(value: string, patterns: Array<string | RegExp>): boolean {
  for (let i = 0; i < patterns.length; i++) {
    const p = patterns[i];
    if (typeof p === 'string') {
      if (value.includes(p)) return true;
    } else if (p instanceof RegExp) {
      if (p.test(value)) return true;
    }
  }
  return false;
}

function getPossibleMessages(event: MonitorioEvent): string[] {
  const out: string[] = [];
  if (event.message) out.push(event.message);
  const exc = primaryException(event);
  if (exc) {
    if (exc.value) out.push(exc.value);
    if (exc.type && exc.value) out.push(`${exc.type}: ${exc.value}`);
    else if (exc.type) out.push(exc.type);
  }
  return out;
}

function getEventUrl(event: MonitorioEvent): string | null {
  const exc = primaryException(event);
  const frames = exc?.stacktrace?.frames;
  if (!frames || frames.length === 0) return null;
  for (let i = frames.length - 1; i >= 0; i--) {
    const fn = frames[i].filename;
    if (fn && fn !== '<anonymous>' && fn !== '[native code]') {
      return fn;
    }
  }
  return null;
}

export function primaryException(event: MonitorioEvent): ExceptionValue | undefined {
  const values = event.exception?.values;
  if (!values || values.length === 0) return undefined;
  return values[values.length - 1];
}

export function shouldFilterEvent(
  event: MonitorioEvent,
  options: Pick<MonitorioBrowserOptions, 'ignoreErrors' | 'ignoreErrorsDefaults' | 'denyUrls' | 'allowUrls'>,
): boolean {
  const ignorePatterns: Array<string | RegExp> = [];
  if (options.ignoreErrorsDefaults !== false) {
    for (let i = 0; i < DEFAULT_IGNORE_ERRORS.length; i++) {
      ignorePatterns.push(DEFAULT_IGNORE_ERRORS[i]);
    }
  }
  if (options.ignoreErrors && options.ignoreErrors.length > 0) {
    for (let i = 0; i < options.ignoreErrors.length; i++) {
      ignorePatterns.push(options.ignoreErrors[i]);
    }
  }
  if (ignorePatterns.length > 0) {
    const messages = getPossibleMessages(event);
    for (const msg of messages) {
      if (matchesAny(msg, ignorePatterns)) return true;
    }
  }

  const url = getEventUrl(event);
  if (url) {
    if (options.denyUrls && options.denyUrls.length > 0 && matchesAny(url, options.denyUrls)) {
      return true;
    }
    if (options.allowUrls && options.allowUrls.length > 0 && !matchesAny(url, options.allowUrls)) {
      return true;
    }
  }

  return false;
}

function sameFrames(a?: StackFrame[], b?: StackFrame[]): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const fa = a[i];
    const fb = b[i];
    if (
      fa.filename !== fb.filename ||
      fa.function !== fb.function ||
      fa.lineno !== fb.lineno ||
      fa.colno !== fb.colno
    ) {
      return false;
    }
  }
  return true;
}

export function isDuplicateEvent(current: MonitorioEvent, previous: MonitorioEvent | null): boolean {
  if (!previous) return false;

  const curExc = primaryException(current);
  const prevExc = primaryException(previous);

  if (curExc && prevExc) {
    return (
      curExc.type === prevExc.type &&
      curExc.value === prevExc.value &&
      sameFrames(curExc.stacktrace?.frames, prevExc.stacktrace?.frames)
    );
  }

  if (!curExc && !prevExc && current.message && previous.message) {
    return current.message === previous.message && current.level === previous.level;
  }

  return false;
}
