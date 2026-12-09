import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface InjectDebugIdsOptions {
  /** Directory to recursively scan for JS files with sibling .map files. */
  dir?: string;
  /** Explicit list of JS file paths to process. */
  files?: string[];
}

export interface InjectResult {
  file: string;
  mapFile: string;
  debugId: string;
  injected: boolean;
}

const JS_EXT_RE = /\.(?:[cm]?js)$/;
const EXISTING_DEBUG_ID_RE = /\/\/#\s*debugId=([0-9a-fA-F-]{36})/;
const SOURCE_MAP_URL_RE = /\/\/#\s*sourceMappingURL=([^\r\n]+)/;
const SOURCE_MAP_COMMENT_RE = /(\r?\n\/\/#\s*sourceMappingURL=[^\r\n]*\s*)$/;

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
    ';!function(){try{' +
    'var g="undefined"!=typeof globalThis?globalThis:"undefined"!=typeof window?window:"undefined"!=typeof self?self:{};' +
    'var s=(new g.Error).stack;' +
    `s&&(g._cronitorDebugIds=g._cronitorDebugIds||{},g._cronitorDebugIds[s]=${JSON.stringify(debugId)})` +
    '}catch(e){}}();'
  );
}

function walkJsFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      walkJsFiles(full, out);
    } else if (entry.isFile() && JS_EXT_RE.test(entry.name)) {
      out.push(full);
    }
  }
}

function shiftSourceMapLine(mapObj: Record<string, unknown>): void {
  // Prepending one line to the generated JS file shifts every generated line by +1.
  // In VLQ source maps, a leading ";" represents an empty generated line 1.
  if (typeof mapObj.mappings === 'string') {
    mapObj.mappings = ';' + mapObj.mappings;
  } else if (Array.isArray(mapObj.sections)) {
    for (const sec of mapObj.sections as Array<{ offset?: { line?: number } }>) {
      if (sec && sec.offset && typeof sec.offset.line === 'number') {
        sec.offset.line += 1;
      }
    }
  }
}

function resolveMapPath(filePath: string, jsContent: string): string | null {
  const smMatch = SOURCE_MAP_URL_RE.exec(jsContent);
  if (smMatch) {
    const rawTarget = smMatch[1].trim();
    if (rawTarget && !rawTarget.startsWith('data:') && !/^https?:\/\//.test(rawTarget)) {
      let decoded = rawTarget;
      try {
        decoded = decodeURIComponent(rawTarget);
      } catch {
        // use raw target if malformed URI encoding
      }
      const fromComment = path.resolve(path.dirname(filePath), decoded);
      if (fs.existsSync(fromComment)) return fromComment;
    }
  }
  const sibling = `${filePath}.map`;
  return fs.existsSync(sibling) ? sibling : null;
}

function injectOneFile(filePath: string): InjectResult | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }

  const jsContent = fs.readFileSync(filePath, 'utf8');
  const mapPath = resolveMapPath(filePath, jsContent);
  if (!mapPath) {
    return null;
  }

  const mapRaw = fs.readFileSync(mapPath, 'utf8');
  let mapObj: Record<string, unknown>;
  try {
    mapObj = JSON.parse(mapRaw) as Record<string, unknown>;
  } catch {
    return null;
  }

  // Idempotence: check the TC39 debugId comment (not bare _cronitorDebugIds, which appears inside the SDK runtime itself).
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

  // Place //# debugId right before //# sourceMappingURL if present, else append at end.
  let nextJs: string;
  const smMatch = SOURCE_MAP_COMMENT_RE.exec(jsContent);
  if (smMatch) {
    const body = jsContent.slice(0, smMatch.index);
    nextJs = `${snippet}\n${body}\n${debugComment}${smMatch[1]}`;
  } else {
    const suffix = jsContent.endsWith('\n') ? '' : '\n';
    nextJs = `${snippet}\n${jsContent}${suffix}${debugComment}\n`;
  }

  shiftSourceMapLine(mapObj);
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
  if (options.dir) {
    walkJsFiles(path.resolve(options.dir), candidates);
  }
  if (options.files) {
    for (const f of options.files) {
      candidates.push(path.resolve(f));
    }
  }

  const seen = new Set<string>();
  const results: InjectResult[] = [];
  for (const file of candidates) {
    if (seen.has(file)) continue;
    seen.add(file);
    const res = injectOneFile(file);
    if (res) results.push(res);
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
export function cronitorDebugIds(): EsbuildLikePlugin {
  return {
    name: 'cronitor-debug-ids',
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
