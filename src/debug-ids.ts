import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface InjectDebugIdsOptions {
  /** Directory to recursively scan for JS files with sibling .map files. */
  dir?: string;
  /** Explicit list of JS file paths to process. */
  files?: string[];
  /** Optional per-JS-file source map path overrides (keyed by JS file path). */
  mapFiles?: ReadonlyMap<string, string> | Record<string, string>;
  /** Optional root directory that JS and source map files must stay within (rejecting symlinks). */
  rootDir?: string;
}

export interface InjectResult {
  file: string;
  mapFile: string;
  debugId: string;
  injected: boolean;
}

const JS_EXT_RE = /\.(?:[cm]?js)$/;
// On a line of its own, as the injection writes it. The same text inside a string does not count.
const EXISTING_DEBUG_ID_RE = /(?:^|\n)\/\/#[ \t]*debugId=([0-9a-fA-F-]{36})[ \t]*(?:\r?\n|$)/;
const TRAILING_SOURCE_MAP_URL_RE = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=([^\s`]+)[ \t]*$/;
const NON_ASI_CONTINUATION_RE = /^[.+\-*/%=!&|^?:,(\[`<>]/;

/**
 * Generates a deterministic UUID v4-formatted debug ID from file bytes.
 */
export function generateDebugId(content: string | Buffer): string {
  const hash = crypto.createHash('sha256').update(content).digest();
  // Set RFC 4122 version 4 and variant bits.
  hash[6] = (hash[6] & 0x0f) | 0x40;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function buildSnippet(debugId: string): string {
  return (
    '!function(){try{' +
    'var g="undefined"!=typeof globalThis?globalThis:"undefined"!=typeof window?window:"undefined"!=typeof self?self:{};' +
    'var s=(new g.Error).stack;' +
    `s&&(g._monitorioDebugIds=g._monitorioDebugIds||{},g._monitorioDebugIds[s]=${JSON.stringify(debugId)})` +
    '}catch(e){}}();'
  );
}

function isLineTerminator(ch: string): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function isWhitespace(ch: string): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\f' ||
    ch === '\v' ||
    ch === '\uFEFF' ||
    ch === '\u00A0' ||
    isLineTerminator(ch)
  );
}

function hasStrictDirectivePrologue(code: string): boolean {
  let i = 0;
  const len = code.length;

  while (i < len) {
    // Skip whitespace and comments before the next statement.
    while (i < len) {
      const ch = code[i];
      if (isWhitespace(ch)) {
        i++;
      } else if (ch === '/' && code[i + 1] === '/') {
        i += 2;
        while (i < len && !isLineTerminator(code[i])) i++;
      } else if (ch === '/' && code[i + 1] === '*') {
        const end = code.indexOf('*/', i + 2);
        if (end < 0) return false;
        i = end + 2;
      } else {
        break;
      }
    }

    if (i >= len) return false;
    const quote = code[i];
    if (quote !== '"' && quote !== "'") return false;

    let j = i + 1;
    let hasEscape = false;
    while (j < len) {
      const ch = code[j];
      if (ch === '\\') {
        hasEscape = true;
        if (code[j + 1] === '\r' && code[j + 2] === '\n') {
          j += 3;
        } else {
          j += 2;
        }
        continue;
      }
      if (isLineTerminator(ch)) return false;
      if (ch === quote) break;
      j++;
    }
    if (j >= len || code[j] !== quote) return false;

    const rawLiteral = code.slice(i + 1, j);
    j++;

    let sawLineTerminator = false;
    while (j < len) {
      const ch = code[j];
      if (isLineTerminator(ch)) {
        sawLineTerminator = true;
        j++;
      } else if (isWhitespace(ch)) {
        j++;
      } else if (ch === '/' && code[j + 1] === '/') {
        sawLineTerminator = true;
        j += 2;
        while (j < len && !isLineTerminator(code[j])) j++;
      } else if (ch === '/' && code[j + 1] === '*') {
        const end = code.indexOf('*/', j + 2);
        if (end < 0) return false;
        for (let k = j + 2; k < end; k++) {
          if (isLineTerminator(code[k])) {
            sawLineTerminator = true;
            break;
          }
        }
        j = end + 2;
      } else {
        break;
      }
    }

    let validDirective = false;
    if (j >= len) {
      validDirective = true;
    } else if (code[j] === ';') {
      validDirective = true;
      j++;
    } else if (sawLineTerminator && !NON_ASI_CONTINUATION_RE.test(code[j])) {
      validDirective = true;
    }

    if (!validDirective) return false;
    if (!hasEscape && rawLiteral === 'use strict') return true;
    i = j;
  }

  return false;
}

function shiftMappings(mappings: string, insertLineIndex: number): string {
  if (!mappings) return mappings;
  if (insertLineIndex <= 0) return ';' + mappings;
  let seen = 0;
  for (let i = 0; i < mappings.length; i++) {
    if (mappings.charCodeAt(i) === 59) {
      seen++;
      if (seen === insertLineIndex) {
        return mappings.slice(0, i + 1) + ';' + mappings.slice(i + 1);
      }
    }
  }
  return mappings;
}

function shiftSourceMap(mapObj: Record<string, unknown>, insertLineIndex: number): void {
  if (typeof mapObj.mappings === 'string') {
    mapObj.mappings = shiftMappings(mapObj.mappings, insertLineIndex);
  }
  if (Array.isArray(mapObj.sections)) {
    for (const sec of mapObj.sections) {
      if (!sec || typeof sec !== 'object') continue;
      const section = sec as {
        offset?: { line?: number; column?: number };
        map?: Record<string, unknown>;
      };
      const offsetLine =
        section.offset && typeof section.offset.line === 'number' ? section.offset.line : 0;
      if (offsetLine >= insertLineIndex) {
        if (section.offset) {
          section.offset.line = offsetLine + 1;
        }
      } else if (section.map && typeof section.map === 'object') {
        shiftSourceMap(section.map, insertLineIndex - offsetLine);
      }
    }
  }
}

function isInsideDir(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function pathExistsLstat(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function safeRealpath(filePath: string, realRoot: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null;
  try {
    const real = fs.realpathSync(filePath);
    return isInsideDir(real, realRoot) ? real : null;
  } catch {
    return null;
  }
}

function extractTrailingSourceMappingUrl(jsContent: string): string | null {
  const lines = jsContent.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const match = TRAILING_SOURCE_MAP_URL_RE.exec(lines[i]);
    if (match) return match[1];
    if (trimmed.startsWith('//')) continue;
    break;
  }
  return null;
}

function walkJsFiles(dir: string, out: string[], realRoot: string | null): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (realRoot && entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (realRoot) {
      let real: string;
      try {
        real = fs.realpathSync(full);
      } catch {
        continue;
      }
      if (!isInsideDir(real, realRoot)) continue;
    }
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      walkJsFiles(full, out, realRoot);
    } else if (entry.isFile() && JS_EXT_RE.test(entry.name)) {
      out.push(full);
    }
  }
}

function resolveMapPath(filePath: string, jsContent: string, realRoot: string | null): string | null {
  const rawTarget = extractTrailingSourceMappingUrl(jsContent);
  if (rawTarget) {
    if (!rawTarget.startsWith('data:') && !/^https?:\/\//i.test(rawTarget)) {
      let decoded = rawTarget;
      try {
        decoded = decodeURIComponent(rawTarget);
      } catch {
        // use raw target if malformed URI encoding
      }
      const fromComment = path.resolve(path.dirname(filePath), decoded);
      if (realRoot) {
        if (safeRealpath(fromComment, realRoot)) return fromComment;
        if (pathExistsLstat(fromComment)) return null;
      } else if (fs.existsSync(fromComment)) {
        return fromComment;
      }
    }
  }
  const sibling = `${filePath}.map`;
  if (realRoot) {
    return safeRealpath(sibling, realRoot) ? sibling : null;
  }
  return fs.existsSync(sibling) ? sibling : null;
}

/** Injects one file. `skip` is told why when the file gets no debug ID. */
function injectOneFile(
  filePath: string,
  prevalidatedMapPath: string | undefined,
  realRoot: string | null,
  skip: (reason: string) => null,
): InjectResult | null {
  if (!pathExistsLstat(filePath)) {
    return skip('the file does not exist');
  }
  if (realRoot && !safeRealpath(filePath, realRoot)) {
    return skip('the file is outside the allowed directory');
  }

  const jsContent = fs.readFileSync(filePath, 'utf8');
  let mapPath: string | null;
  if (prevalidatedMapPath !== undefined) {
    if (realRoot) {
      if (!safeRealpath(prevalidatedMapPath, realRoot)) {
        return skip('its source map is outside the allowed directory');
      }
      mapPath = prevalidatedMapPath;
    } else {
      mapPath = fs.existsSync(prevalidatedMapPath) ? prevalidatedMapPath : null;
    }
  } else {
    mapPath = resolveMapPath(filePath, jsContent, realRoot);
  }
  if (!mapPath) {
    return skip('no source map file next to it');
  }

  const mapRaw = fs.readFileSync(mapPath, 'utf8');
  let mapObj: Record<string, unknown>;
  try {
    mapObj = JSON.parse(mapRaw) as Record<string, unknown>;
  } catch {
    return skip('its source map is not valid JSON');
  }

  // Idempotence: check the TC39 debugId comment (not bare _monitorioDebugIds, which appears inside the SDK runtime itself).
  const existingComment = EXISTING_DEBUG_ID_RE.exec(jsContent);
  if (existingComment) {
    const existingId = existingComment[1];
    if (existingId && (mapObj.debugId !== existingId || mapObj.debug_id !== existingId)) {
      mapObj.debugId = existingId;
      mapObj.debug_id = existingId;
      fs.writeFileSync(mapPath, JSON.stringify(mapObj));
    }
    return {
      file: filePath,
      mapFile: mapPath,
      debugId: existingId,
      injected: false,
    };
  }

  const debugId = generateDebugId(jsContent);
  const snippet = buildSnippet(debugId);
  const debugComment = `//# debugId=${debugId}`;

  let hashbang = '';
  let body = jsContent;
  let insertLineIndex = 0;
  if (jsContent.startsWith('#!')) {
    const nlIdx = jsContent.indexOf('\n');
    if (nlIdx >= 0) {
      hashbang = jsContent.slice(0, nlIdx + 1);
      body = jsContent.slice(nlIdx + 1);
    } else {
      hashbang = `${jsContent}\n`;
      body = '';
    }
    insertLineIndex = 1;
  }

  const strictPrefix = hasStrictDirectivePrologue(body) ? '"use strict";' : '';
  const injectedLine = `${strictPrefix}${snippet}\n`;
  const withSnippet = `${hashbang}${injectedLine}${body}`;
  const trailingNl = withSnippet.length === 0 || withSnippet.endsWith('\n') ? '' : '\n';
  const nextJs = `${withSnippet}${trailingNl}${debugComment}\n`;

  shiftSourceMap(mapObj, insertLineIndex);
  mapObj.debugId = debugId;
  mapObj.debug_id = debugId;

  fs.writeFileSync(filePath, nextJs, 'utf8');
  fs.writeFileSync(mapPath, JSON.stringify(mapObj), 'utf8');

  return {
    file: filePath,
    mapFile: mapPath,
    debugId,
    injected: true,
  };
}

/**
 * Injects deterministic TC39 debug IDs into emitted JS bundles and their sibling .map files.
 * Idempotent: re-running on already-injected files is a no-op.
 */
export function injectDebugIds(options: InjectDebugIdsOptions): InjectResult[] {
  const candidates: string[] = [];
  const warn = (text: string) => console.warn(`[monitorio-browser] injectDebugIds: ${text}`);

  let realRoot: string | null = null;
  if (options.rootDir) {
    const resolvedRoot = path.resolve(options.rootDir);
    try {
      realRoot = fs.realpathSync(resolvedRoot);
    } catch {
      warn(`the root directory ${resolvedRoot} does not exist.`);
      return [];
    }
  }

  const mapOverrides = new Map<string, string>();
  if (options.mapFiles) {
    const entries =
      options.mapFiles instanceof Map
        ? options.mapFiles.entries()
        : Object.entries(options.mapFiles);
    for (const [jsPath, mapPath] of entries) {
      mapOverrides.set(path.resolve(jsPath), path.resolve(mapPath));
    }
  }

  if (options.dir) {
    const dir = path.resolve(options.dir);
    if (!fs.existsSync(dir)) warn(`the directory ${dir} does not exist.`);
    walkJsFiles(dir, candidates, realRoot);
  }
  if (options.files) {
    for (const f of options.files) {
      candidates.push(path.resolve(f));
    }
  }

  const seen = new Set<string>();
  const results: InjectResult[] = [];
  // A file without a debug ID gives frames that cannot be mapped to the source. That is
  // worth one line for each reason, with the first file and the number of the others.
  const skipped = new Map<string, string[]>();
  for (const file of candidates) {
    if (seen.has(file)) continue;
    seen.add(file);
    const res = injectOneFile(file, mapOverrides.get(file), realRoot, (reason) => {
      skipped.set(reason, [...(skipped.get(reason) || []), file]);
      return null;
    });
    if (res) results.push(res);
  }
  for (const [reason, files] of skipped) {
    const more = files.length > 1 ? ` and ${files.length - 1} more` : '';
    warn(`${files.length} file${files.length > 1 ? 's' : ''} got no debug ID (${reason}): ${files[0]}${more}`);
  }
  return results;
}

export interface EsbuildLikePlugin {
  name: string;
  setup: (build: {
    initialOptions: { outfile?: string; outdir?: string };
    onEnd: (callback: (result: { errors: unknown[] }) => void | Promise<void>) => void;
  }) => void;
}

/**
 * esbuild plugin that injects debug IDs into emitted JS files and source maps on build completion.
 */
export function monitorioDebugIds(): EsbuildLikePlugin {
  return {
    name: 'monitorio-debug-ids',
    setup(build) {
      build.onEnd((result) => {
        if (result.errors && result.errors.length > 0) return;
        const { outfile, outdir } = build.initialOptions;
        if (outfile) {
          injectDebugIds({ files: [outfile] });
        } else if (outdir) {
          injectDebugIds({ dir: outdir });
        }
      });
    },
  };
}

/**
 * Post-build helper for Next.js / webpack builds (pass `.next` or webpack output directory).
 */
export function injectNextDebugIds(distDir = '.next'): InjectResult[] {
  return injectDebugIds({ dir: distDir });
}
