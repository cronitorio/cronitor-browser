import type { StackFrame } from './types.js';

const MAX_FRAMES = 50;

const SDK_MARKER = '__cronitor_';
const NON_APP_RE =
  /(?:^|[\\/])node_modules(?:[\\/]|$)|^(?:chrome-extension|moz-extension|safari-extension|safari-web-extension):\/\/|^(?:node:|internal\/)|^\[native code\]$/;

// V8: "    at [async] fn (location)" or "    at [async] location"
const V8_WITH_PARENS_RE = /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+)\)\s*$/;
const V8_BARE_RE = /^\s*at\s+(?:async\s+)?(.+?)\s*$/;
// V8 nested eval: "eval at fn (url:line:col), <anonymous>:1:1"
const V8_EVAL_RE = /^eval at\s+.+?\s+\((.+)\)(?:,\s*<anonymous>:\d+:\d+)?$/;
// Trailing :line:col or :line
const LOC_LINE_COL_RE = /^(.*?):(\d+)(?::(\d+))?$/;

// Firefox/Safari: "fn@location" (location may be empty or contain spaces for "line N > eval")
const GECKO_JSC_RE = /^\s*(?:async\*)?([^@]*)@(.*)$/;
// Firefox eval: "https://example.com/a.js line 10 > eval:1:2"
const GECKO_EVAL_RE = /^(.+?)\s+line\s+(\d+)\s+>\s+(?:eval|Function)(?::\d+:\d+)?$/;
// Safari bare URL line without "@": "https://example.com/a.js:10:5"
const BARE_URL_RE = /^\s*((?:https?|file|blob|webpack(?:-[\w-]+)?|app):\/\/.+?):(\d+)(?::(\d+))?\s*$/;

// React 16 component stack: "in Cart", "in Cart (created by App)", "in Cart (at App.js:12)"
const REACT16_COMPONENT_RE = /^\s*in\s+(\S+)(?:\s+\((?:created by\s+[^)]*|at\s+([^)]+))\))?\s*$/;

export interface ParseStackOptions {
  /** Parse React componentStack lines (e.g. "at div" with no URL). */
  componentStack?: boolean;
  /** Keep SDK frames (marked in_app: false) instead of stripping them. */
  keepSdkFrames?: boolean;
}

export function isInAppFilename(filename: string, hasLine: boolean, isComponentStack = false): boolean {
  if (!filename) return false;
  if (NON_APP_RE.test(filename)) return false;
  if (filename === '<anonymous>' && !hasLine && !isComponentStack) return false;
  return true;
}

function splitLocation(raw: string): { filename: string; lineno?: number; colno?: number } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '<anonymous>' || trimmed === 'native' || trimmed === '[native code]') {
    return { filename: trimmed || '<anonymous>' };
  }

  const evalMatch = V8_EVAL_RE.exec(trimmed);
  if (evalMatch) {
    return splitLocation(evalMatch[1]);
  }

  const geckoEval = GECKO_EVAL_RE.exec(trimmed);
  if (geckoEval) {
    return {
      filename: geckoEval[1],
      lineno: parseInt(geckoEval[2], 10),
    };
  }

  const loc = LOC_LINE_COL_RE.exec(trimmed);
  if (loc && loc[1]) {
    const lineno = parseInt(loc[2], 10);
    const colno = loc[3] ? parseInt(loc[3], 10) : undefined;
    return {
      filename: loc[1],
      lineno: Number.isFinite(lineno) ? lineno : undefined,
      colno: colno !== undefined && Number.isFinite(colno) ? colno : undefined,
    };
  }

  return { filename: trimmed };
}

function cleanFnName(fn: string | undefined): string {
  if (!fn) return '?';
  const trimmed = fn.trim();
  if (!trimmed || trimmed === '<anonymous>' || trimmed === 'global code' || trimmed === 'eval code') {
    return '?';
  }
  return trimmed;
}

function parseLine(line: string, isComponentStack: boolean): StackFrame | null {
  if (!line || !line.trim()) return null;

  // 0. React 16 component stack line. React 17 and later use the engine's own frame format.
  if (isComponentStack) {
    const legacy = REACT16_COMPONENT_RE.exec(line);
    if (legacy) {
      const loc: { filename: string; lineno?: number; colno?: number } = legacy[2]
        ? splitLocation(legacy[2])
        : { filename: '<anonymous>' };
      return buildFrame(loc.filename, cleanFnName(legacy[1]), loc.lineno, loc.colno, true);
    }
  }

  // 1. V8 format: starts with optional spaces + "at "
  if (/^\s*at\s+/.test(line)) {
    const parenMatch = V8_WITH_PARENS_RE.exec(line);
    if (parenMatch) {
      const fn = cleanFnName(parenMatch[1]);
      const loc = splitLocation(parenMatch[2]);
      return buildFrame(loc.filename, fn, loc.lineno, loc.colno, isComponentStack);
    }

    const bareMatch = V8_BARE_RE.exec(line);
    if (bareMatch) {
      const target = bareMatch[1].trim();
      // Check if it looks like a file:line[:col] or URL or <anonymous>
      const locMatch = LOC_LINE_COL_RE.exec(target);
      if (locMatch && locMatch[1]) {
        const lineno = parseInt(locMatch[2], 10);
        const colno = locMatch[3] ? parseInt(locMatch[3], 10) : undefined;
        return buildFrame(locMatch[1], '?', lineno, colno, isComponentStack);
      }
      if (isComponentStack && !target.includes('://') && !target.includes(' ')) {
        // React component stack line like "    at div" or "    at Cart"
        return buildFrame('<anonymous>', cleanFnName(target), undefined, undefined, true);
      }
    }
    return null;
  }

  // 2. Firefox / Safari format: "fn@location"
  if (line.includes('@')) {
    const m = GECKO_JSC_RE.exec(line);
    if (m) {
      const rawFn = m[1].trim();
      const rawLoc = m[2].trim();
      if (!rawLoc && !rawFn) return null;
      if (!rawLoc) {
        return buildFrame('<anonymous>', cleanFnName(rawFn), undefined, undefined, isComponentStack);
      }
      const loc = splitLocation(rawLoc);
      // Avoid mis-parsing error message lines that happen to contain "@" (e.g. emails)
      const looksLikeFrame =
        loc.lineno !== undefined ||
        loc.filename === '[native code]' ||
        loc.filename === '<anonymous>' ||
        /^(?:https?|file|blob|webpack|app|chrome-extension|moz-extension|safari-extension):/.test(loc.filename) ||
        loc.filename.endsWith('.js') ||
        loc.filename.endsWith('.mjs') ||
        loc.filename.endsWith('.cjs') ||
        loc.filename.endsWith('.ts') ||
        loc.filename.endsWith('.tsx') ||
        loc.filename.includes('eval code');
      if (!looksLikeFrame) return null;
      return buildFrame(loc.filename, cleanFnName(rawFn), loc.lineno, loc.colno, isComponentStack);
    }
  }

  // 3. Safari bare URL line: "https://example.com/app.js:10:5"
  const bareUrl = BARE_URL_RE.exec(line);
  if (bareUrl) {
    const lineno = parseInt(bareUrl[2], 10);
    const colno = bareUrl[3] ? parseInt(bareUrl[3], 10) : undefined;
    return buildFrame(bareUrl[1], '?', lineno, colno, isComponentStack);
  }

  return null;
}

function buildFrame(
  filename: string,
  fn: string,
  lineno: number | undefined,
  colno: number | undefined,
  isComponentStack: boolean,
): StackFrame {
  const isSdk = fn.includes(SDK_MARKER);
  const frame: StackFrame = {
    filename,
    function: fn,
    in_app: isSdk ? false : isInAppFilename(filename, lineno !== undefined, isComponentStack),
  };
  if (lineno !== undefined && Number.isFinite(lineno)) frame.lineno = lineno;
  if (colno !== undefined && Number.isFinite(colno)) frame.colno = colno;
  return frame;
}

/**
 * Parses Chromium/V8, Firefox/SpiderMonkey, and Safari/JSC stack strings into
 * oldest-first Sentry StackFrames.
 */
export function parseStack(stack: string | undefined, options: ParseStackOptions = {}): StackFrame[] {
  if (!stack || typeof stack !== 'string') return [];
  const isComponentStack = Boolean(options.componentStack);
  const keepSdkFrames = Boolean(options.keepSdkFrames);

  const rawFrames: StackFrame[] = [];
  const lines = stack.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const frame = parseLine(lines[i], isComponentStack);
    if (frame) {
      rawFrames.push(frame);
    }
  }

  if (rawFrames.length === 0) return [];

  // Strip SDK wrapper frames unless stripping would leave nothing.
  let frames = keepSdkFrames
    ? rawFrames
    : rawFrames.filter((f) => !f.function.includes(SDK_MARKER));
  if (frames.length === 0) {
    frames = rawFrames;
  }

  // Reverse to oldest-call-first per Sentry protocol.
  frames.reverse();

  if (frames.length > MAX_FRAMES) {
    const half = Math.floor(MAX_FRAMES / 2);
    return frames.slice(0, half).concat(frames.slice(-half));
  }
  return frames;
}

export function extractTopFilenameFromStack(stack: string): string | null {
  const frames = parseStack(stack, { keepSdkFrames: true });
  // parseStack returns oldest-first, so the top/most-recent frame is the last element.
  for (let i = frames.length - 1; i >= 0; i--) {
    const f = frames[i].filename;
    if (f && f !== '<anonymous>' && f !== '[native code]') {
      return f;
    }
  }
  return null;
}
