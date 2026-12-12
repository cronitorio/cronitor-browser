import type { StackFrame } from './types.js';

const MAX_FRAMES = 50;
// A real frame line is short. A longer line (a data: URL, or text that is not a frame) is skipped.
const MAX_LINE_LENGTH = 2048;
// How many lines are read from the top and from the bottom of a stack to find the frames.
const MAX_LINES_PER_END = 1000;
// A V8 stack starts with "Name: message". The name part is short.
const MAX_HEADER_NAME_LENGTH = 256;

const SDK_MARKER = '__monitorio_';
const NON_APP_RE =
  /(?:^|[\\/])node_modules(?:[\\/]|$)|^(?:chrome-extension|moz-extension|safari-extension|safari-web-extension):\/\/|^(?:node:|internal\/)|^\[native code\]$/;

// The stack string of an error holds text that the application, and so sometimes a visitor,
// chooses: in V8 it starts with the message. Parsing must take linear time for any input.
// No pattern below has two neighbouring quantifiers that can match the same characters, and
// the parts where that is hard to avoid ("name (location)", nested eval origins, the lines
// of the stack) are read with one pass over the characters. Lines are trimmed before matching.

const SPACE_RE = /\s/;
// The first V8 frame line of a stack: "    at ...".
const V8_FRAME_LINE_RE = /(?:^|\n)[^\S\n]*at[^\S\n]/;
// Trailing :line:col or :line. The file part is the shortest one possible: "a:1:2" is a, 1, 2.
const LOC_LINE_COL_RE = /^(.*?):(\d+)(?::(\d+))?$/;
// Firefox eval: "https://example.com/a.js line 10 > eval:1:2". The match starts at the
// whitespace before "line"; the file is what stands before it.
const GECKO_EVAL_RE = /\sline\s+(\d+)\s+>\s+(?:eval|Function)(?::\d+:\d+)?$/;
// Safari bare URL line without "@": "https://example.com/a.js:10:5"
const BARE_URL_RE = /^((?:https?|file|blob|webpack(?:-[\w-]+)?|app):\/\/.+?):(\d+)(?::(\d+))?$/;
const FRAME_SCHEME_RE = /^(?:https?|file|blob|webpack|app|chrome-extension|moz-extension|safari-extension):/;
// React 16 component stack: "in Cart", "in Cart (created by App)", "in Cart (at App.js:12)"
const REACT16_COMPONENT_RE = /^in\s+(\S+)(?:\s+\((?:created by\s[^)]*|at\s+([^)\s][^)]*))\))?$/;

export interface ParseStackOptions {
  /** Parse React componentStack lines (e.g. "at div" with no URL). */
  componentStack?: boolean;
  /** Keep SDK frames (marked in_app: false) instead of stripping them. */
  keepSdkFrames?: boolean;
  /**
   * `name` and `message` of the error the stack belongs to. A V8 stack starts with
   * "name: message", and a message can hold lines that look like frames. With these two the
   * parser removes exactly that header. Without them it drops the lines before the first
   * "at ..." line.
   */
  name?: unknown;
  message?: unknown;
}

interface Location {
  filename: string;
  lineno?: number;
  colno?: number;
}

export function isInAppFilename(filename: string, hasLine: boolean, isComponentStack = false): boolean {
  if (!filename) return false;
  if (NON_APP_RE.test(filename)) return false;
  if (filename === '<anonymous>' && !hasLine && !isComponentStack) return false;
  return true;
}

// True for the characters that `\s` and String.prototype.trim() treat as whitespace.
function isSpace(code: number): boolean {
  if (code < 0x80) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  return SPACE_RE.test(String.fromCharCode(code));
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/** Index of the first of the digits that end at `end`, or `end` when there is none. */
function digitsBefore(s: string, end: number, min = 0): number {
  let i = end;
  while (i > min && isDigit(s.charCodeAt(i - 1))) i--;
  return i;
}

/** Index of the first of the whitespace characters that end at `end`, or `end`. */
function spacesBefore(s: string, end: number, min = 0): number {
  let i = end;
  while (i > min && isSpace(s.charCodeAt(i - 1))) i--;
  return i;
}

/**
 * Index of the "(" that opens the location in "name (location": the first "(" that follows
 * whitespace, with at least one character of name after `from` and one of location before `end`.
 */
function findLocationParen(s: string, from: number, end: number): number {
  let open = s.indexOf('(', from + 2);
  while (open >= 0 && open + 1 < end) {
    if (isSpace(s.charCodeAt(open - 1))) return open;
    open = s.indexOf('(', open + 1);
  }
  return -1;
}

/**
 * V8 nested eval, "eval at fn (url:line:col), <anonymous>:1:1", in `s` between `from` and `to`:
 * returns where "url:line:col" starts and ends, or null.
 */
function v8EvalOrigin(s: string, from: number, to: number): { from: number; to: number } | null {
  if (to - from < 9 || !s.startsWith('eval at', from) || !isSpace(s.charCodeAt(from + 7))) return null;
  let name = from + 8;
  while (name < to && isSpace(s.charCodeAt(name))) name++;

  let close = to - 1;
  if (s.charCodeAt(close) !== 0x29) {
    // ", <anonymous>:line:col" follows the closing parenthesis.
    const col = digitsBefore(s, to, name);
    if (col === to || s.charCodeAt(col - 1) !== 0x3a) return null;
    const line = digitsBefore(s, col - 1, name);
    if (line === col - 1 || s.charCodeAt(line - 1) !== 0x3a) return null;
    const anonymous = line - 1 - '<anonymous>'.length;
    if (anonymous <= name || !s.startsWith('<anonymous>', anonymous)) return null;
    const comma = spacesBefore(s, anonymous, name) - 1;
    if (comma <= name || s.charCodeAt(comma) !== 0x2c || s.charCodeAt(comma - 1) !== 0x29) return null;
    close = comma - 1;
  }

  const open = findLocationParen(s, name, close);
  return open < 0 ? null : { from: open + 1, to: close };
}

function splitLocation(raw: string): Location {
  // Unwrap "eval at ..." down to the file. Every level reads only its own part of the string.
  let from = 0;
  let to = raw.length;
  for (;;) {
    while (from < to && isSpace(raw.charCodeAt(from))) from++;
    to = spacesBefore(raw, to, from);
    const origin = v8EvalOrigin(raw, from, to);
    if (!origin) break;
    from = origin.from;
    to = origin.to;
  }
  const trimmed = raw.slice(from, to);
  if (!trimmed || trimmed === '<anonymous>' || trimmed === 'native' || trimmed === '[native code]') {
    return { filename: trimmed || '<anonymous>' };
  }

  const geckoEval = GECKO_EVAL_RE.exec(trimmed);
  if (geckoEval) {
    const file = trimmed.slice(0, geckoEval.index).trimEnd();
    if (file) return { filename: file, lineno: parseInt(geckoEval[1], 10) };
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

/** "name (location)": the name and the location, or null. `s` is trimmed. */
function splitCall(s: string): { fn: string; loc: string } | null {
  const close = s.length - 1;
  if (s.charCodeAt(close) !== 0x29) return null;
  const open = findLocationParen(s, 0, close);
  return open < 0 ? null : { fn: s.slice(0, open), loc: s.slice(open + 1, close) };
}

// V8: "at [async] fn (location)" or "at [async] location". `line` is trimmed and starts with "at ".
function parseV8Line(line: string, isComponentStack: boolean): StackFrame | null {
  const rest = line.slice(2).trimStart();
  let target = rest;
  let call: { fn: string; loc: string } | null = null;
  if (rest.startsWith('async') && isSpace(rest.charCodeAt(5))) {
    target = rest.slice(5).trimStart();
    call = splitCall(target);
  }
  // Also reached for a function that is itself named "async": "at async (location)".
  if (!call) call = splitCall(rest);
  if (call) {
    const loc = splitLocation(call.loc);
    return buildFrame(loc.filename, cleanFnName(call.fn), loc.lineno, loc.colno, isComponentStack);
  }

  // A file:line[:col] or URL with no function name.
  const loc = LOC_LINE_COL_RE.exec(target);
  if (loc && loc[1]) {
    return buildFrame(loc[1], '?', parseInt(loc[2], 10), loc[3] ? parseInt(loc[3], 10) : undefined, isComponentStack);
  }
  if (isComponentStack && !target.includes('://') && !target.includes(' ')) {
    // React component stack line like "    at div" or "    at Cart"
    return buildFrame('<anonymous>', cleanFnName(target), undefined, undefined, true);
  }
  return null;
}

/** Parses one line. `line` is trimmed and not empty. */
function parseLine(line: string, isComponentStack: boolean): StackFrame | null {
  const first = line.charCodeAt(0);

  // 0. React 16 component stack line. React 17 and later use the engine's own frame format.
  if (isComponentStack && first === 0x69) {
    const legacy = REACT16_COMPONENT_RE.exec(line);
    if (legacy) {
      const loc: Location = legacy[2] ? splitLocation(legacy[2]) : { filename: '<anonymous>' };
      return buildFrame(loc.filename, cleanFnName(legacy[1]), loc.lineno, loc.colno, true);
    }
  }

  // 1. V8 format: "at ..."
  if (first === 0x61 && line.charCodeAt(1) === 0x74 && isSpace(line.charCodeAt(2))) {
    return parseV8Line(line, isComponentStack);
  }

  // 2. Firefox / Safari format: "fn@location". The location may be empty, or hold spaces
  //    ("line N > eval"). The first "@" ends the function name.
  const at = line.indexOf('@');
  if (at >= 0) {
    let rawFn = line.slice(0, at);
    if (rawFn.startsWith('async*')) rawFn = rawFn.slice(6);
    rawFn = rawFn.trim();
    const rawLoc = line.slice(at + 1).trim();
    if (!rawLoc && !rawFn) return null;
    if (!rawLoc) {
      return buildFrame('<anonymous>', cleanFnName(rawFn), undefined, undefined, isComponentStack);
    }
    const loc = splitLocation(rawLoc);
    // A line that is not a frame can contain "@" too (an e-mail address, for example).
    const looksLikeFrame =
      loc.lineno !== undefined ||
      loc.filename === '[native code]' ||
      loc.filename === '<anonymous>' ||
      FRAME_SCHEME_RE.test(loc.filename) ||
      loc.filename.endsWith('.js') ||
      loc.filename.endsWith('.mjs') ||
      loc.filename.endsWith('.cjs') ||
      loc.filename.endsWith('.ts') ||
      loc.filename.endsWith('.tsx') ||
      loc.filename.includes('eval code');
    if (!looksLikeFrame) return null;
    return buildFrame(loc.filename, cleanFnName(rawFn), loc.lineno, loc.colno, isComponentStack);
  }

  // 3. Safari bare URL line: "https://example.com/app.js:10:5"
  const bareUrl = BARE_URL_RE.exec(line);
  if (bareUrl) {
    const colno = bareUrl[3] ? parseInt(bareUrl[3], 10) : undefined;
    return buildFrame(bareUrl[1], '?', parseInt(bareUrl[2], 10), colno, isComponentStack);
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
 * Where the frames start: the index after the "name: message" header of a V8 stack. Firefox
 * and Safari stacks have no header, so for them this is 0. The message is removed as a whole,
 * whatever its lines look like.
 */
function findFramesStart(stack: string, name: unknown, message: unknown): number {
  const endsLine = (index: number): boolean => index === stack.length || stack.charCodeAt(index) === 0x0a;

  if (typeof message === 'string' && message) {
    // The header as V8 writes it.
    const header = typeof name === 'string' && name ? `${name}: ${message}` : message;
    if (stack.startsWith(header) && endsLine(header.length)) return header.length;
    // The name was changed after the stack was written: "<another name>: message".
    const at = stack.indexOf(': ') + 2;
    if (
      at >= 2 &&
      at <= MAX_HEADER_NAME_LENGTH &&
      stack.startsWith(message, at) &&
      endsLine(at + message.length) &&
      !/[\n@]/.test(stack.slice(0, at))
    ) {
      return at + message.length;
    }
    if (stack.startsWith(message) && endsLine(message.length)) return message.length;
  }

  // The header is not known: it ends where the first "at ..." line starts.
  const firstFrame = V8_FRAME_LINE_RE.exec(stack);
  return firstFrame ? firstFrame.index : 0;
}

/**
 * Reads the frames of `stack` from `start` on. Returns them oldest call first: all of them up
 * to MAX_FRAMES, else the oldest half and the newest half of MAX_FRAMES. Lines between the two
 * halves are not parsed, and at most MAX_LINES_PER_END lines are read from each end, so a very
 * long stack costs no more than a short one.
 */
function collectFrames(
  stack: string,
  start: number,
  isComponentStack: boolean,
  keepSdkFrames: boolean,
): { frames: StackFrame[]; skippedSdkFrames: boolean } {
  let skippedSdkFrames = false;
  const read = (lineStart: number, lineEnd: number): StackFrame | null => {
    let from = lineStart;
    let to = lineEnd;
    while (from < to && isSpace(stack.charCodeAt(from))) from++;
    while (to > from && isSpace(stack.charCodeAt(to - 1))) to--;
    // The shortest frame line is two characters long ("f@").
    if (to - from < 2 || to - from > MAX_LINE_LENGTH) return null;
    const frame = parseLine(stack.slice(from, to), isComponentStack);
    if (frame && !keepSdkFrames && frame.function.includes(SDK_MARKER)) {
      skippedSdkFrames = true;
      return null;
    }
    return frame;
  };

  // From the top of the stack: the newest frames.
  const newest: StackFrame[] = [];
  let lo = start;
  let hi = stack.length;
  for (let lines = 0; lo < hi && newest.length < MAX_FRAMES && lines < MAX_LINES_PER_END; lines++) {
    let lineEnd = stack.indexOf('\n', lo);
    if (lineEnd < 0) lineEnd = hi;
    const frame = read(lo, lineEnd);
    if (frame) newest.push(frame);
    lo = lineEnd + 1;
  }

  // From the bottom, among the lines not read yet: the oldest frames.
  const half = Math.floor(MAX_FRAMES / 2);
  let frames: StackFrame[] = [];
  for (let lines = 0; hi > lo && frames.length < half && lines < MAX_LINES_PER_END; lines++) {
    const lineStart = Math.max(stack.lastIndexOf('\n', hi - 1) + 1, lo);
    const frame = read(lineStart, hi);
    if (frame) frames.push(frame);
    hi = lineStart - 1;
  }

  for (let i = newest.length - 1; i >= 0; i--) frames.push(newest[i]);
  if (frames.length > MAX_FRAMES) {
    frames = frames.slice(0, half).concat(frames.slice(-half));
  }
  return { frames, skippedSdkFrames };
}

/**
 * Parses Chromium/V8, Firefox/SpiderMonkey, and Safari/JSC stack strings into
 * oldest-first Sentry StackFrames.
 */
export function parseStack(stack: string | undefined, options: ParseStackOptions = {}): StackFrame[] {
  if (!stack || typeof stack !== 'string') return [];
  const isComponentStack = Boolean(options.componentStack);
  const start = findFramesStart(stack, options.name, options.message);

  const result = collectFrames(stack, start, isComponentStack, Boolean(options.keepSdkFrames));
  if (result.frames.length === 0 && result.skippedSdkFrames) {
    // Strip SDK wrapper frames unless stripping would leave nothing.
    return collectFrames(stack, start, isComponentStack, true).frames;
  }
  return result.frames;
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
