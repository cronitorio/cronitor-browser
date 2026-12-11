import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';
import { injectDebugIds } from './debug-ids.js';
import { flattenSourceMap } from './sourcemap-flatten.js';

const LOG_PREFIX = '[cronitor-browser]';
const PHASE_PRODUCTION_BUILD = 'phase-production-build';
const DEFAULT_API_URL = 'https://cronitor.io';
const DEFAULT_TIMEOUT_MS = 30_000;
const APP_KEY_RE = /^app_[0-9a-f]{16}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JS_EXT_RE = /\.(?:[cm]?js)$/;
const SOURCE_MAP_URL_RE = /\/\/[#@][ \t]*sourceMappingURL=([^\r\n]+)/;
const TRAILING_DEBUG_ID_RE = /^[ \t]*\/\/[#@][ \t]*debugId=([^\s]+)[ \t]*$/;
const TRAILING_SOURCE_MAP_URL_RE = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=([^\s]+)[ \t]*$/;
const MAX_RELEASE_LEN = 255;

const MAX_FILES_PER_BATCH = 50;
const MAX_BYTES_PER_BATCH = 8 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_COMPRESSED_BYTES = 10 * 1024 * 1024;
const MAX_MAPPINGS_CHARS = 6_000_000;
const JS_TAIL_BYTES = 4096;
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 200;

export interface CronitorConfigOptions {
  /** Cronitor Error App key (`app_...`). Must be provided to upload source maps. */
  appKey?: string;
  /** Cronitor API key with `errors:write` scope. Defaults to `process.env.CRONITOR_API_KEY`. */
  apiKey?: string;
  /** Cronitor API base URL. Defaults to `'https://cronitor.io'`. */
  apiUrl?: string;
  /** Release identifier attached to uploaded source maps (at most 255 characters). */
  release?: string;
  /** Override for the artifact name prefix (default `'~/_next/static'` or `'~/<basePath>/_next/static'`). */
  urlPrefix?: string;
  /** Upload source maps after injecting debug IDs. Defaults to `true`. */
  uploadSourceMaps?: boolean;
  /**
   * Delete `.map` files from `<distDir>/static` and strip `//# sourceMappingURL=` comments after upload.
   * Defaults to `true` when `withCronitorConfig` enabled `productionBrowserSourceMaps`, otherwise `false`.
   */
  deleteSourceMapsAfterUpload?: boolean;
  /** Inject debug IDs and log what would be uploaded without making network requests. */
  dryRun?: boolean;
  /** Suppress informational logs. Warnings are still emitted (except missing key warning). */
  silent?: boolean;
  /** Throw on upload or configuration errors so `next build` fails. Defaults to `false`. */
  failOnError?: boolean;
  /** Return `nextConfig` untouched without wrapping hooks or changing options. */
  disable?: boolean;
  /** Per-request HTTP timeout in milliseconds. Defaults to `30000`. */
  timeoutMs?: number;
}

export interface NextCompilerConfigLike {
  runAfterProductionCompile?: (metadata: {
    distDir: string;
    projectDir: string;
  }) => void | Promise<void>;
  [key: string]: unknown;
}

export interface WebpackContextLike {
  dev?: boolean;
  isServer?: boolean;
  dir?: string;
  config?: {
    distDir?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface WebpackCompilerLike {
  options?: {
    output?: {
      path?: string;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  hooks: {
    afterEmit: {
      tapPromise: (name: string, fn: (compilation: unknown) => Promise<void>) => void;
    };
  };
}

export interface WebpackConfigLike {
  plugins?: Array<{ apply?: (compiler: WebpackCompilerLike) => void } | unknown>;
  [key: string]: unknown;
}

export interface NextConfigObjectLike {
  distDir?: string;
  basePath?: string;
  productionBrowserSourceMaps?: boolean;
  compiler?: NextCompilerConfigLike;
  webpack?: (config: WebpackConfigLike, context: WebpackContextLike) => WebpackConfigLike;
  [key: string]: unknown;
}

export type NextConfigFunctionLike<T extends NextConfigObjectLike = NextConfigObjectLike> = (
  phase: string,
  context: { defaultConfig: T },
) => T | Promise<T>;

export type NextConfigLike = NextConfigObjectLike | NextConfigFunctionLike<any>;

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

interface UploadPair {
  jsFile: string;
  mapFile: string;
  jsName: string;
  mapName: string;
  normMapName: string;
  debugId: string;
  jsBytes: Buffer | null;
  mapBytes: Buffer;
}

function parseSemver(raw: string): ParsedVersion | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function detectNextVersion(cwd: string): ParsedVersion | null {
  try {
    const req = createRequire(path.join(cwd, 'package.json'));
    const pkgPath = req.resolve('next/package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string') return parseSemver(pkg.version);
  } catch {
    // Fallback walk for Next.js builds where package.json is not resolvable via createRequire.
    let dir = path.resolve(cwd);
    while (true) {
      const candidate = path.join(dir, 'node_modules', 'next', 'package.json');
      if (fs.existsSync(candidate)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { version?: unknown };
          if (typeof pkg.version === 'string') return parseSemver(pkg.version);
        } catch {
          return null;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

function supportsRunAfterProductionCompile(version: ParsedVersion | null): boolean {
  if (!version) return false;
  return version.major > 15 || (version.major === 15 && version.minor >= 4);
}

function isInsideDir(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join('/');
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

function walkStaticFiles(dir: string, realRoot: string, jsFiles: string[], mapFiles: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    let real: string;
    try {
      real = fs.realpathSync(full);
    } catch {
      continue;
    }
    if (!isInsideDir(real, realRoot)) continue;
    if (entry.isDirectory()) {
      walkStaticFiles(full, realRoot, jsFiles, mapFiles);
    } else if (entry.isFile()) {
      if (JS_EXT_RE.test(entry.name)) {
        jsFiles.push(full);
      } else if (entry.name.endsWith('.map')) {
        mapFiles.push(full);
      }
    }
  }
}

function resolveSafeMapPath(jsFile: string, realRoot: string): string | null {
  let jsContent: string;
  try {
    jsContent = fs.readFileSync(jsFile, 'utf8');
  } catch {
    return null;
  }
  const smMatch = SOURCE_MAP_URL_RE.exec(jsContent);
  if (smMatch) {
    const rawTarget = smMatch[1].trim();
    if (rawTarget && !rawTarget.startsWith('data:') && !/^https?:\/\//.test(rawTarget)) {
      let decoded = rawTarget;
      try {
        decoded = decodeURIComponent(rawTarget);
      } catch {
        // Keep raw target if malformed URI encoding.
      }
      const fromComment = path.resolve(path.dirname(jsFile), decoded);
      if (safeRealpath(fromComment, realRoot)) {
        return fromComment;
      }
    }
  }
  const sibling = `${jsFile}.map`;
  return safeRealpath(sibling, realRoot) ? sibling : null;
}

function normalizeAssetPath(url: string): string {
  let cleaned = url.trim().split('?', 1)[0].split('#', 1)[0].replace(/\\/g, '/').trim();
  const scheme = cleaned.indexOf('://');
  if (scheme !== -1) {
    const slash = cleaned.indexOf('/', scheme + 3);
    cleaned = slash === -1 ? '' : cleaned.slice(slash);
  }
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep undecoded path if malformed percent-encoding.
  }
  cleaned = cleaned.replace(/\\/g, '/').trim();
  while (true) {
    const prev = cleaned;
    if (cleaned.startsWith('~')) cleaned = cleaned.slice(1);
    cleaned = cleaned.replace(/^\/+/, '');
    if (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
    if (cleaned === prev) break;
  }
  return cleaned;
}

function stripMapExt(p: string): string {
  return p.toLowerCase().endsWith('.map') ? p.slice(0, -4) : p;
}

function resolveJsSourceMapTarget(sourceMapUrl: string, jsName: string): string {
  const smClean = sourceMapUrl.split('?', 1)[0].split('#', 1)[0].replace(/\\/g, '/').trim();
  const smNoMap = stripMapExt(smClean);
  const jsNorm = normalizeAssetPath(jsName);
  const jsDir = path.posix.dirname(jsNorm);
  if (smClean.includes('://') || smClean.startsWith('/') || smClean.startsWith('~')) {
    return normalizeAssetPath(smNoMap);
  }
  if (jsDir && jsDir !== '.') {
    return normalizeAssetPath(path.posix.normalize(path.posix.join(jsDir, smNoMap)));
  }
  return normalizeAssetPath(smNoMap);
}

/**
 * Checks whether the JS buffer carries trailing `//# debugId=` and `//# sourceMappingURL=`
 * comments matching Cronitor's server-side parser and resolving to `normMapName`.
 */
function jsMatchesUploadContract(jsBytes: Buffer, jsName: string, normMapName: string): boolean {
  const tail = jsBytes.byteLength > JS_TAIL_BYTES ? jsBytes.subarray(jsBytes.byteLength - JS_TAIL_BYTES) : jsBytes;
  const lines = tail.toString('utf8').split(/\r?\n/);
  let debugId: string | null = null;
  let sourceMapUrl: string | null = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const stripped = line.trim();
    if (!stripped) continue;
    if (!stripped.startsWith('//')) break;
    if (debugId === null) {
      const m = TRAILING_DEBUG_ID_RE.exec(line);
      if (m) {
        debugId = m[1];
        continue;
      }
    }
    if (sourceMapUrl === null) {
      const m = TRAILING_SOURCE_MAP_URL_RE.exec(line);
      if (m) {
        sourceMapUrl = m[1];
        continue;
      }
    }
  }

  if (!debugId || !UUID_RE.test(debugId) || !sourceMapUrl) return false;
  const target = resolveJsSourceMapTarget(sourceMapUrl, jsName);
  return target === normMapName;
}

function stripSourceMappingUrl(jsContent: string): string {
  const eol = jsContent.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = jsContent.endsWith('\n');
  const lines = jsContent.split(/\r?\n/);
  let changed = false;

  let i = lines.length - 1;
  while (i >= 0) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i--;
      continue;
    }
    if (TRAILING_SOURCE_MAP_URL_RE.test(lines[i])) {
      lines.splice(i, 1);
      changed = true;
      i--;
      continue;
    }
    if (trimmed.startsWith('//')) {
      i--;
      continue;
    }
    // Handle a trailing sourceMappingURL appended directly after code on the final statement line.
    const inlineReplaced = lines[i].replace(/[ \t]*\/\/[#@][ \t]*sourceMappingURL=[^\s'"]+[ \t]*$/, '');
    if (inlineReplaced !== lines[i]) {
      lines[i] = inlineReplaced;
      changed = true;
    }
    break;
  }

  if (!changed) return jsContent;
  let out = lines.join(eol);
  if (hadTrailingNewline && !out.endsWith('\n')) out += eol;
  return out;
}

function buildNamePrefix(basePath: string | undefined, urlPrefix: string | undefined): string {
  if (urlPrefix !== undefined) {
    return urlPrefix.replace(/\/+$/, '');
  }
  const cleanBase = typeof basePath === 'string' ? basePath.replace(/^\/+|\/+$/g, '') : '';
  return cleanBase ? `~/${cleanBase}/_next/static` : '~/_next/static';
}

function formatArtifactName(prefix: string, relPosix: string): string {
  return prefix ? `${prefix}/${relPosix}` : relPosix;
}

function sanitizeText(text: string, apiKey: string | undefined): string {
  let out = text;
  if (apiKey) {
    out = out.split(apiKey).join('[REDACTED]');
    const encoded = Buffer.from(`${apiKey}:`).toString('base64');
    if (encoded) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  out = out.replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REDACTED]');
  out = out.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1[REDACTED]@');
  return out;
}

function sanitizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return rawUrl.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1').replace(/\/+$/, '');
  }
}

function buildBatches(pairs: UploadPair[]): UploadPair[][] {
  const batches: UploadPair[][] = [];
  let current: UploadPair[] = [];
  let currentFiles = 0;
  let currentBytes = 0;
  let seenDebugIds = new Set<string>();
  let seenNormNames = new Set<string>();

  for (const pair of pairs) {
    const pairFiles = pair.jsBytes ? 2 : 1;
    const pairBytes = pair.mapBytes.byteLength + (pair.jsBytes ? pair.jsBytes.byteLength : 0);
    const conflict =
      seenDebugIds.has(pair.debugId) ||
      (pair.normMapName !== '' && seenNormNames.has(pair.normMapName));

    if (
      current.length > 0 &&
      (currentFiles + pairFiles > MAX_FILES_PER_BATCH ||
        currentBytes + pairBytes > MAX_BYTES_PER_BATCH ||
        conflict)
    ) {
      batches.push(current);
      current = [];
      currentFiles = 0;
      currentBytes = 0;
      seenDebugIds = new Set();
      seenNormNames = new Set();
    }

    current.push(pair);
    currentFiles += pairFiles;
    currentBytes += pairBytes;
    seenDebugIds.add(pair.debugId);
    if (pair.normMapName) seenNormNames.add(pair.normMapName);
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

async function uploadBatch(
  batch: UploadPair[],
  endpoint: string,
  authHeader: string,
  apiKey: string,
  release: string | undefined,
  timeoutMs: number,
): Promise<void> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await sleep(RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1));
    }

    const formData = new FormData();
    if (release) {
      formData.append('release', release);
    }
    for (const pair of batch) {
      const mapBlob = new Blob([new Uint8Array(pair.mapBytes)], { type: 'application/json' });
      formData.append('file', mapBlob, path.basename(pair.mapFile));
      formData.append('name', pair.mapName);

      if (pair.jsBytes) {
        const jsBlob = new Blob([new Uint8Array(pair.jsBytes)], { type: 'application/javascript' });
        formData.append('file', jsBlob, path.basename(pair.jsFile));
        formData.append('name', pair.jsName);
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: authHeader },
        body: formData,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const msg =
        err instanceof Error && err.name === 'AbortError'
          ? `request timed out after ${timeoutMs}ms`
          : sanitizeText(rawMsg, apiKey);
      lastError = new Error(`source map upload failed: ${msg}`);
      continue;
    }
    clearTimeout(timer);

    if (response.ok) {
      return;
    }

    let detail = '';
    try {
      const text = await response.text();
      if (text) detail = `: ${sanitizeText(text.slice(0, 300), apiKey)}`;
    } catch {
      // Ignore response body read error.
    }

    lastError = new Error(`source map upload returned HTTP ${response.status}${detail}`);
    if (!isRetryableStatus(response.status)) {
      throw lastError;
    }
  }

  throw lastError ?? new Error('source map upload failed.');
}

function cleanupSourceMaps(
  realStaticDir: string,
  jsFilesToStrip: Iterable<string>,
  mapFilesToDelete: Iterable<string>,
): void {
  const deletedMaps = new Set<string>();
  for (const mapFile of mapFilesToDelete) {
    if (deletedMaps.has(mapFile)) continue;
    const real = safeRealpath(mapFile, realStaticDir);
    if (!real) continue;
    try {
      fs.unlinkSync(mapFile);
      deletedMaps.add(mapFile);
    } catch {
      // Best-effort cleanup.
    }
  }

  const strippedJs = new Set<string>();
  for (const jsFile of jsFilesToStrip) {
    if (strippedJs.has(jsFile)) continue;
    strippedJs.add(jsFile);
    const real = safeRealpath(jsFile, realStaticDir);
    if (!real) continue;
    try {
      const content = fs.readFileSync(jsFile, 'utf8');
      const next = stripSourceMappingUrl(content);
      if (next !== content) {
        fs.writeFileSync(jsFile, next, 'utf8');
      }
    } catch {
      // Best-effort cleanup.
    }
  }
}

interface PostBuildContext {
  staticDir: string;
  basePath: string | undefined;
  weEnabledSourceMaps: boolean;
  options: CronitorConfigOptions;
  warnMissingKeyOnce: () => void;
}

async function runPostBuild(ctx: PostBuildContext): Promise<void> {
  const { staticDir, basePath, weEnabledSourceMaps, options } = ctx;
  const silent = options.silent === true;
  const failOnError = options.failOnError === true;
  const dryRun = options.dryRun === true;
  const shouldUpload = options.uploadSourceMaps !== false;
  const deleteAfter = options.deleteSourceMapsAfterUpload ?? weEnabledSourceMaps;
  const apiKey = options.apiKey ?? process.env.CRONITOR_API_KEY;

  const info = (msg: string) => {
    if (!silent) console.log(`${LOG_PREFIX} ${sanitizeText(msg, apiKey)}`);
  };
  const warn = (msg: string) => {
    console.warn(`${LOG_PREFIX} ${sanitizeText(msg, apiKey)}`);
  };
  const handleError = (msg: string): void => {
    const safe = sanitizeText(msg, apiKey);
    if (failOnError) {
      throw new Error(`${LOG_PREFIX} ${safe}`);
    }
    console.warn(`${LOG_PREFIX} ${safe}`);
  };

  const resolvedStaticDir = path.resolve(staticDir);
  if (!fs.existsSync(resolvedStaticDir)) return;
  const realStaticDir = fs.realpathSync(resolvedStaticDir);

  const allJsFiles: string[] = [];
  const allMapFiles: string[] = [];
  walkStaticFiles(resolvedStaticDir, realStaticDir, allJsFiles, allMapFiles);

  const safeJsFiles: string[] = [];
  for (const jsFile of allJsFiles) {
    if (resolveSafeMapPath(jsFile, realStaticDir)) {
      safeJsFiles.push(jsFile);
    }
  }

  const injected = safeJsFiles.length > 0 ? injectDebugIds({ files: safeJsFiles }) : [];
  const prefix = buildNamePrefix(basePath, options.urlPrefix);
  const uploadPairs: UploadPair[] = [];

  for (const item of injected) {
    if (!safeRealpath(item.file, realStaticDir) || !safeRealpath(item.mapFile, realStaticDir)) {
      continue;
    }

    let rawMap: Record<string, unknown>;
    try {
      rawMap = JSON.parse(fs.readFileSync(item.mapFile, 'utf8')) as Record<string, unknown>;
    } catch {
      warn(`skipping ${path.basename(item.mapFile)}: source map is not valid JSON.`);
      continue;
    }

    const rawDebugId =
      typeof rawMap.debugId === 'string' && rawMap.debugId
        ? rawMap.debugId
        : typeof rawMap.debug_id === 'string'
          ? rawMap.debug_id
          : '';
    if (!UUID_RE.test(rawDebugId)) {
      continue;
    }
    const debugId = rawDebugId.toLowerCase();

    const flattened = flattenSourceMap(rawMap);
    if (!flattened.ok) {
      warn(`skipping ${path.basename(item.mapFile)}: ${flattened.reason}`);
      continue;
    }

    const flatMap = flattened.map;
    if (flatMap.mappings.length > MAX_MAPPINGS_CHARS) {
      warn(`skipping ${path.basename(item.mapFile)}: mappings exceed ${MAX_MAPPINGS_CHARS} characters.`);
      continue;
    }

    const mapBytes = flattened.flattened
      ? Buffer.from(JSON.stringify(flatMap), 'utf8')
      : fs.readFileSync(item.mapFile);

    if (mapBytes.byteLength > MAX_UNCOMPRESSED_BYTES) {
      warn(`skipping ${path.basename(item.mapFile)}: exceeds ${MAX_UNCOMPRESSED_BYTES} byte uncompressed limit.`);
      continue;
    }
    if (zlib.gzipSync(mapBytes, { level: 6 }).byteLength > MAX_COMPRESSED_BYTES) {
      warn(`skipping ${path.basename(item.mapFile)}: exceeds ${MAX_COMPRESSED_BYTES} byte compressed limit.`);
      continue;
    }

    const relJs = toPosixPath(path.relative(resolvedStaticDir, item.file));
    const relMap = toPosixPath(path.relative(resolvedStaticDir, item.mapFile));
    const jsName = formatArtifactName(prefix, relJs);
    const mapName = formatArtifactName(prefix, relMap);
    const normMapName = stripMapExt(normalizeAssetPath(mapName));

    let jsBytes: Buffer | null = null;
    try {
      const candidateJs = fs.readFileSync(item.file);
      if (candidateJs.byteLength <= MAX_UNCOMPRESSED_BYTES && jsMatchesUploadContract(candidateJs, jsName, normMapName)) {
        jsBytes = candidateJs;
      }
    } catch {
      jsBytes = null;
    }

    uploadPairs.push({
      jsFile: item.file,
      mapFile: item.mapFile,
      jsName,
      mapName,
      normMapName,
      debugId,
      jsBytes,
      mapBytes,
    });
  }

  let uploadSucceeded = false;

  try {
    if (!shouldUpload) {
      return;
    }

    const batches = buildBatches(uploadPairs);

    if (dryRun) {
      info(
        `dry run: would upload ${uploadPairs.length} source map${uploadPairs.length === 1 ? '' : 's'} ` +
          `(${batches.length} request${batches.length === 1 ? '' : 's'})`,
      );
      return;
    }

    const appKey = options.appKey?.trim();
    const trimmedApiKey = apiKey?.trim();
    if (!trimmedApiKey || !appKey) {
      if (failOnError) {
        throw new Error(`${LOG_PREFIX} missing apiKey or appKey for source map upload.`);
      }
      ctx.warnMissingKeyOnce();
      return;
    }

    if (!APP_KEY_RE.test(appKey)) {
      handleError(`invalid appKey '${appKey}'; expected format app_<16 hex chars>. Skipping source map upload.`);
      return;
    }

    let release: string | undefined;
    if (options.release !== undefined && options.release !== '') {
      const trimmedRelease = options.release.trim();
      if (trimmedRelease.length > MAX_RELEASE_LEN) {
        handleError(`release exceeds maximum length of ${MAX_RELEASE_LEN} characters. Skipping source map upload.`);
        return;
      }
      release = trimmedRelease || undefined;
    }

    if (batches.length === 0) {
      info('no source maps found to upload.');
      uploadSucceeded = true;
      return;
    }

    const baseUrl = sanitizeUrl(options.apiUrl || DEFAULT_API_URL);
    const endpoint = `${baseUrl}/api/error-apps/${appKey}/sourcemaps`;
    const authHeader = `Basic ${Buffer.from(`${trimmedApiKey}:`).toString('base64')}`;
    const timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;

    for (const batch of batches) {
      await uploadBatch(batch, endpoint, authHeader, trimmedApiKey, release, timeoutMs);
    }

    uploadSucceeded = true;
    info(
      `uploaded ${uploadPairs.length} source map${uploadPairs.length === 1 ? '' : 's'} ` +
        `(${batches.length} request${batches.length === 1 ? '' : 's'})`,
    );
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const stripped = rawMsg.startsWith(`${LOG_PREFIX} `) ? rawMsg.slice(LOG_PREFIX.length + 1) : rawMsg;
    handleError(stripped);
  } finally {
    if (uploadSucceeded && deleteAfter) {
      if (weEnabledSourceMaps) {
        cleanupSourceMaps(realStaticDir, allJsFiles, allMapFiles);
      } else {
        cleanupSourceMaps(
          realStaticDir,
          uploadPairs.map((p) => p.jsFile),
          uploadPairs.map((p) => p.mapFile),
        );
      }
    } else if (!uploadSucceeded && weEnabledSourceMaps && options.deleteSourceMapsAfterUpload !== false) {
      cleanupSourceMaps(realStaticDir, allJsFiles, allMapFiles);
    }
  }
}

function applyCronitorConfig<T extends NextConfigObjectLike>(
  userConfig: T,
  options: CronitorConfigOptions,
): T {
  const userSourceMaps = userConfig.productionBrowserSourceMaps;
  const weEnabledSourceMaps = userSourceMaps === undefined;
  const result: NextConfigObjectLike = { ...userConfig };

  if (weEnabledSourceMaps) {
    result.productionBrowserSourceMaps = true;
  }

  let warnedSourceMapsFalse = false;
  let warnedMissingKey = false;

  const runForDistDir = async (distDir: string, projectDir: string): Promise<void> => {
    if (userSourceMaps === false) {
      if (!warnedSourceMapsFalse) {
        warnedSourceMapsFalse = true;
        console.warn(`${LOG_PREFIX} productionBrowserSourceMaps is set to false; skipping source map upload.`);
      }
      return;
    }

    const resolvedDistDir = path.isAbsolute(distDir)
      ? distDir
      : path.resolve(projectDir || process.cwd(), distDir || userConfig.distDir || '.next');
    const staticDir = path.join(resolvedDistDir, 'static');

    await runPostBuild({
      staticDir,
      basePath: userConfig.basePath,
      weEnabledSourceMaps,
      options,
      warnMissingKeyOnce: () => {
        if (!warnedMissingKey && options.silent !== true) {
          warnedMissingKey = true;
          console.warn(
            `${LOG_PREFIX} missing apiKey or appKey; injected debug IDs but skipped source map upload.`,
          );
        }
      },
    });
  };

  const nextVersion = detectNextVersion(process.cwd());
  const useAfterCompile =
    supportsRunAfterProductionCompile(nextVersion) ||
    typeof userConfig.compiler?.runAfterProductionCompile === 'function';

  if (useAfterCompile) {
    const userRunAfter = userConfig.compiler?.runAfterProductionCompile;
    result.compiler = {
      ...userConfig.compiler,
      runAfterProductionCompile: async (metadata) => {
        if (typeof userRunAfter === 'function') {
          await userRunAfter(metadata);
        }
        await runForDistDir(
          metadata?.distDir || userConfig.distDir || '.next',
          metadata?.projectDir || process.cwd(),
        );
      },
    };
  } else {
    const userWebpack = userConfig.webpack;
    result.webpack = (webpackConfig, ctx) => {
      const config = typeof userWebpack === 'function' ? userWebpack(webpackConfig, ctx) : webpackConfig;
      if (ctx && !ctx.dev && !ctx.isServer) {
        const plugin = {
          apply(compiler: WebpackCompilerLike) {
            compiler.hooks.afterEmit.tapPromise('CronitorSourceMapsPlugin', async () => {
              const outputPath = compiler.options?.output?.path;
              let staticDir: string;
              if (outputPath) {
                staticDir =
                  path.basename(outputPath) === 'static' ? outputPath : path.join(outputPath, 'static');
              } else {
                const distDir = ctx.config?.distDir || userConfig.distDir || '.next';
                staticDir = path.resolve(ctx.dir || process.cwd(), distDir, 'static');
              }

              if (userSourceMaps === false) {
                if (!warnedSourceMapsFalse) {
                  warnedSourceMapsFalse = true;
                  console.warn(
                    `${LOG_PREFIX} productionBrowserSourceMaps is set to false; skipping source map upload.`,
                  );
                }
                return;
              }

              await runPostBuild({
                staticDir,
                basePath: userConfig.basePath,
                weEnabledSourceMaps,
                options,
                warnMissingKeyOnce: () => {
                  if (!warnedMissingKey && options.silent !== true) {
                    warnedMissingKey = true;
                    console.warn(
                      `${LOG_PREFIX} missing apiKey or appKey; injected debug IDs but skipped source map upload.`,
                    );
                  }
                },
              });
            });
          },
        };
        config.plugins = Array.isArray(config.plugins) ? [...config.plugins, plugin] : [plugin];
      }
      return config;
    };
  }

  return result as T;
}

/**
 * Wraps a Next.js configuration so production builds inject TC39 debug IDs into
 * client bundles and upload their source maps to Cronitor.
 */
export function withCronitorConfig<T extends NextConfigLike>(
  nextConfig: T = {} as T,
  options: CronitorConfigOptions = {},
): T {
  if (options.disable) {
    return nextConfig;
  }

  if (typeof nextConfig === 'function') {
    const userFn = nextConfig as NextConfigFunctionLike;
    return ((phase: string, context: { defaultConfig: NextConfigObjectLike }) => {
      const resolved = userFn(phase, context);
      const finalize = (cfg: NextConfigObjectLike): NextConfigObjectLike => {
        if (phase !== PHASE_PRODUCTION_BUILD) return cfg;
        return applyCronitorConfig(cfg, options);
      };
      if (resolved && typeof (resolved as Promise<NextConfigObjectLike>).then === 'function') {
        return (resolved as Promise<NextConfigObjectLike>).then(finalize);
      }
      return finalize(resolved as NextConfigObjectLike);
    }) as T;
  }

  return applyCronitorConfig(nextConfig as NextConfigObjectLike, options) as T;
}
