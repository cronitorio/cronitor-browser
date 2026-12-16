import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { injectDebugIds } from './debug-ids.js';
import { flattenSourceMap, type FlatSourceMap } from './sourcemap-flatten.js';
import { SDK_NAME, SDK_VERSION } from './version.js';

const LOG_PREFIX = '[monitorio-browser]';
const PHASE_PRODUCTION_BUILD = 'phase-production-build';
const DEFAULT_API_URL = 'https://monitor.io';
const DEFAULT_TIMEOUT_MS = 30_000;
const APP_KEY_RE = /^app_[0-9a-f]{16}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JS_EXT_RE = /\.(?:[cm]?js)$/;
const TRAILING_SOURCE_MAP_URL_RE = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=([^\s`]+)[ \t]*$/;
const MAX_RELEASE_LEN = 255;
const MAX_NAME_LEN = 512;

const MAX_FILES_PER_BATCH = 50;
const MAX_BYTES_PER_BATCH = 8 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_COMPRESSED_BYTES = 10 * 1024 * 1024;
const MAX_SEGMENTS = 1_000_000;
const MAX_MAPPINGS_CHARS = 6_000_000;
const MAX_SOURCE_LINES = 2_000_000;
const MAX_SOURCE_CHARS = 32 * 1024 * 1024;
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 200;

export interface MonitorioConfigOptions {
  /** Monitorio Error App key (`app_...`). Must be provided to upload source maps. */
  appKey?: string;
  /** Monitorio API key with `errors:write` scope. Defaults to `process.env.MONITORIO_API_KEY` (falling back to `process.env.CRONITOR_API_KEY`). */
  apiKey?: string;
  /** Monitorio API base URL. Defaults to `'https://monitor.io'`. */
  apiUrl?: string;
  /** Release identifier attached to uploaded source maps (at most 255 characters). */
  release?: string;
  /** Override for the artifact name prefix (default `'~/_next/static'`, or `'~/<basePath>/_next/static'` when `assetPrefix` is unset). */
  urlPrefix?: string;
  /** Upload source maps after injecting debug IDs. Defaults to `true`. */
  uploadSourceMaps?: boolean;
  /**
   * Delete `.map` files from `<distDir>/static` and strip `//# sourceMappingURL=` comments after upload.
   * Defaults to `true` when `withMonitorioConfig` enabled `productionBrowserSourceMaps`, otherwise `false`.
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

export type CronitorConfigOptions = MonitorioConfigOptions;

export interface NextCompilerConfigLike {
  runAfterProductionCompile?: (metadata: {
    distDir: string;
    projectDir: string;
  }) => any;
  [key: string]: any;
}

export interface WebpackContextLike {
  dev?: boolean;
  isServer?: boolean;
  dir?: string;
  config?: {
    distDir?: string;
    [key: string]: any;
  };
  [key: string]: any;
}

export interface WebpackCompilerLike {
  options?: {
    output?: {
      path?: string;
      [key: string]: any;
    };
    [key: string]: any;
  };
  hooks: {
    afterEmit: {
      tapPromise: (name: string, fn: (compilation: unknown) => Promise<void>) => void;
    };
  };
}

export interface WebpackConfigLike {
  plugins?: Array<{ apply?: (compiler: WebpackCompilerLike) => void } | unknown>;
  [key: string]: any;
}

export interface NextConfigObjectLike {
  distDir?: string;
  basePath?: string;
  assetPrefix?: string;
  productionBrowserSourceMaps?: boolean;
  compiler?: NextCompilerConfigLike;
  webpack?: ((config: any, context: any) => any) | null;
  [key: string]: any;
}

export type NextConfigFunctionLike<T extends object = NextConfigObjectLike> = (
  phase: string,
  context: { defaultConfig: any; [key: string]: any },
) => T | Promise<T>;

export type NextConfigLike = NextConfigObjectLike | ((phase: string, context: any) => any);

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

interface UploadItem {
  jsFile: string;
  mapFile: string;
  mapName: string;
  normMapName: string;
  debugId: string;
  mapBytes: Buffer;
}

function parseSemver(raw: string): ParsedVersion | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function readNextPackageVersion(pkgPath: string): ParsedVersion | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: unknown; version?: unknown };
    if (pkg.name === 'next' && typeof pkg.version === 'string') {
      return parseSemver(pkg.version);
    }
  } catch {
    // Ignore unreadable or malformed package.json files.
  }
  return null;
}

function detectNextVersionFromArgv(): ParsedVersion | null {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || !entry) return null;

  let resolved: string;
  try {
    resolved = fs.realpathSync(entry);
  } catch {
    resolved = path.resolve(entry);
  }

  let dir = path.dirname(resolved);
  while (true) {
    const candidate = path.join(dir, 'package.json');
    if (fs.existsSync(candidate)) {
      const parsed = readNextPackageVersion(candidate);
      if (parsed) return parsed;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function getModuleFilePath(): string | null {
  if (typeof __filename === 'string' && __filename) {
    return __filename;
  }
  const metaUrl = import.meta.url;
  if (typeof metaUrl === 'string' && metaUrl) {
    try {
      return fileURLToPath(metaUrl);
    } catch {
      return null;
    }
  }
  return null;
}

function detectNextVersionFromDir(baseDir: string): ParsedVersion | null {
  try {
    const req = createRequire(path.join(baseDir, 'package.json'));
    const pkgPath = req.resolve('next/package.json');
    const parsed = readNextPackageVersion(pkgPath);
    if (parsed) return parsed;
  } catch {
    // Fall back to walking ancestor node_modules when package.json resolution fails.
    let dir = path.resolve(baseDir);
    while (true) {
      const candidate = path.join(dir, 'node_modules', 'next', 'package.json');
      if (fs.existsSync(candidate)) {
        const parsed = readNextPackageVersion(candidate);
        if (parsed) return parsed;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

type HookMode = 'after-compile' | 'webpack' | 'both' | 'unknown';

function getConfigProjectDirs(
  userConfig: NextConfigObjectLike,
  configContext?: { dir?: unknown; [key: string]: unknown },
): string[] {
  const dirs: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) {
      dirs.push(value.trim());
    }
  };
  add(configContext?.dir);
  add(userConfig.turbopack?.root);
  add(userConfig.experimental?.turbo?.root);
  add(userConfig.outputFileTracingRoot);
  add(userConfig.experimental?.outputFileTracingRoot);
  return dirs;
}

function detectNextVersionCandidates(cwd: string, projectDirs: readonly string[]): ParsedVersion[] {
  const fromArgv = detectNextVersionFromArgv();
  if (fromArgv) {
    return [fromArgv];
  }

  const dirsToCheck = new Set<string>();
  for (const dir of projectDirs) {
    dirsToCheck.add(path.resolve(cwd, dir));
  }
  dirsToCheck.add(path.resolve(cwd));

  const moduleFile = getModuleFilePath();
  if (moduleFile) {
    dirsToCheck.add(path.resolve(path.dirname(moduleFile)));
  }

  const versions: ParsedVersion[] = [];
  const seen = new Set<string>();
  for (const dir of dirsToCheck) {
    const parsed = detectNextVersionFromDir(dir);
    if (!parsed) continue;
    const key = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
    if (!seen.has(key)) {
      seen.add(key);
      versions.push(parsed);
    }
  }
  return versions;
}

function supportsRunAfterProductionCompile(version: ParsedVersion | null): boolean {
  if (!version) return false;
  return version.major > 15 || (version.major === 15 && version.minor >= 4);
}

function selectHookMode(versions: readonly ParsedVersion[], hasUserRunAfter: boolean): HookMode {
  if (versions.length === 0) {
    return hasUserRunAfter ? 'after-compile' : 'unknown';
  }
  const anyAfterCompile = hasUserRunAfter || versions.some((v) => supportsRunAfterProductionCompile(v));
  const anyWebpack = versions.some((v) => !supportsRunAfterProductionCompile(v));
  if (anyAfterCompile && anyWebpack) return 'both';
  return anyAfterCompile ? 'after-compile' : 'webpack';
}

function getRunGuardKey(staticDir: string): string {
  const resolved = path.resolve(staticDir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    try {
      return path.join(fs.realpathSync(parent), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function isInsideDir(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join('/');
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

type ResolveMapResult =
  | { status: 'found'; mapPath: string }
  | { status: 'none' }
  | { status: 'skipped'; reason: string };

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

function resolveSafeMapPath(jsFile: string, resolvedRoot: string, realRoot: string): ResolveMapResult {
  let jsContent: string;
  try {
    jsContent = fs.readFileSync(jsFile, 'utf8');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { status: 'skipped', reason: `could not read JS file (${detail}).` };
  }
  const rawTarget = extractTrailingSourceMappingUrl(jsContent);
  if (rawTarget !== null) {
    if (rawTarget.startsWith('data:') || /^https?:\/\//i.test(rawTarget)) {
      return { status: 'skipped', reason: 'sourceMappingURL does not reference a local source map file.' };
    }
    let decoded = rawTarget;
    try {
      decoded = decodeURIComponent(rawTarget);
    } catch {
      // Keep raw target if malformed URI encoding.
    }
    const fromComment = path.resolve(path.dirname(jsFile), decoded);
    if (safeRealpath(fromComment, realRoot)) {
      return { status: 'found', mapPath: fromComment };
    }
    if (pathExistsLstat(fromComment) || !isInsideDir(fromComment, resolvedRoot)) {
      return { status: 'skipped', reason: 'sourceMappingURL target is outside the static directory or is a symlink.' };
    }
    const sibling = `${jsFile}.map`;
    if (safeRealpath(sibling, realRoot)) {
      return { status: 'found', mapPath: sibling };
    }
    return { status: 'skipped', reason: 'sourceMappingURL target could not be resolved.' };
  }
  const sibling = `${jsFile}.map`;
  return safeRealpath(sibling, realRoot) ? { status: 'found', mapPath: sibling } : { status: 'none' };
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
      break;
    }
    if (trimmed.startsWith('//')) {
      i--;
      continue;
    }
    break;
  }

  if (!changed) return jsContent;
  let out = lines.join(eol);
  if (hadTrailingNewline && !out.endsWith('\n')) out += eol;
  return out;
}

function countJsLineBreaks(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      count++;
    } else if (ch === 13) {
      count++;
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) i++;
    } else if (ch === 0x2028 || ch === 0x2029) {
      count++;
    }
  }
  return count;
}

function validateFlatSourceMapLimits(flatMap: FlatSourceMap): string | null {
  const mappings = flatMap.mappings;
  if (mappings.length > MAX_MAPPINGS_CHARS) {
    return `mappings exceed ${MAX_MAPPINGS_CHARS} characters.`;
  }

  if (Array.isArray(flatMap.sourcesContent)) {
    let totalSourceChars = 0;
    let totalSourceLines = 0;
    for (const content of flatMap.sourcesContent) {
      if (typeof content !== 'string') continue;
      totalSourceChars += content.length;
      if (totalSourceChars > MAX_SOURCE_CHARS) {
        return `sourcesContent exceeds ${MAX_SOURCE_CHARS} character limit.`;
      }
      totalSourceLines += countJsLineBreaks(content);
      if (totalSourceLines > MAX_SOURCE_LINES) {
        return `sourcesContent exceeds ${MAX_SOURCE_LINES} line break limit.`;
      }
    }
  }

  let lineCount = 0;
  let segmentCount = 0;
  let pos = 0;
  const len = mappings.length;
  while (pos < len) {
    const ch = mappings.charCodeAt(pos);
    if (ch === 59) {
      lineCount++;
      if (lineCount + segmentCount > MAX_SEGMENTS) {
        return `mappings exceed ${MAX_SEGMENTS} lines and segments.`;
      }
      pos++;
      continue;
    }
    if (ch === 44) {
      pos++;
      continue;
    }
    segmentCount++;
    if (lineCount + segmentCount > MAX_SEGMENTS) {
      return `mappings exceed ${MAX_SEGMENTS} lines and segments.`;
    }
    while (pos < len) {
      const c = mappings.charCodeAt(pos);
      if (c === 44 || c === 59) break;
      if (c >= 128) {
        return 'mappings contain a non-ASCII character.';
      }
      pos++;
    }
  }

  return null;
}

function extractAssetPrefixPath(assetPrefix: string): string {
  const trimmed = assetPrefix.trim();
  if (!trimmed) return '';
  let pathname: string;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      const schemeEnd = trimmed.indexOf('://');
      const slash = trimmed.indexOf('/', schemeEnd + 3);
      pathname = slash === -1 ? '' : trimmed.slice(slash);
    }
  } else if (trimmed.startsWith('//')) {
    try {
      pathname = new URL(`https:${trimmed}`).pathname;
    } catch {
      const slash = trimmed.indexOf('/', 2);
      pathname = slash === -1 ? '' : trimmed.slice(slash);
    }
  } else {
    pathname = trimmed;
  }
  pathname = pathname.split('?', 1)[0].split('#', 1)[0];
  return pathname.replace(/^\/+|\/+$/g, '');
}

function buildNamePrefix(
  basePath: string | undefined,
  assetPrefix: string | undefined,
  urlPrefix: string | undefined,
): string {
  if (urlPrefix !== undefined) {
    return urlPrefix.replace(/\/+$/, '');
  }
  if (typeof assetPrefix === 'string' && assetPrefix.trim() !== '') {
    const cleanAssetPath = extractAssetPrefixPath(assetPrefix);
    return cleanAssetPath ? `~/${cleanAssetPath}/_next/static` : '~/_next/static';
  }
  const cleanBase = typeof basePath === 'string' ? basePath.replace(/^\/+|\/+$/g, '') : '';
  return cleanBase ? `~/${cleanBase}/_next/static` : '~/_next/static';
}

function formatArtifactName(prefix: string, relPosix: string): string {
  return prefix ? `${prefix}/${relPosix}` : relPosix;
}

function redactSecret(text: string, secret: string): string {
  let out = text.split(secret).join('[REDACTED]');
  const basicEncoded = Buffer.from(`${secret}:`).toString('base64');
  if (basicEncoded) {
    out = out.split(basicEncoded).join('[REDACTED]');
  }
  const rawEncoded = Buffer.from(secret).toString('base64');
  if (rawEncoded) {
    out = out.split(rawEncoded).join('[REDACTED]');
  }
  return out;
}

function sanitizeText(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  const seen = new Set<string>();
  for (const secret of secrets) {
    if (!secret || seen.has(secret)) continue;
    seen.add(secret);
    out = redactSecret(out, secret);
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

function buildBatches(items: UploadItem[]): UploadItem[][] {
  const batches: UploadItem[][] = [];
  let current: UploadItem[] = [];
  let currentBytes = 0;
  let seenDebugIds = new Set<string>();
  let seenNormNames = new Set<string>();

  for (const item of items) {
    const itemBytes = item.mapBytes.byteLength;
    const conflict =
      seenDebugIds.has(item.debugId) ||
      (item.normMapName !== '' && seenNormNames.has(item.normMapName));

    if (
      current.length > 0 &&
      (current.length + 1 > MAX_FILES_PER_BATCH ||
        currentBytes + itemBytes > MAX_BYTES_PER_BATCH ||
        conflict)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
      seenDebugIds = new Set();
      seenNormNames = new Set();
    }

    current.push(item);
    currentBytes += itemBytes;
    seenDebugIds.add(item.debugId);
    if (item.normMapName) seenNormNames.add(item.normMapName);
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

/** monitorio-browser/<version> (node/<version>; <os>/<arch>) */
function uploadUserAgent(): string {
  const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
  return `${SDK_NAME}/${SDK_VERSION} (node/${process.versions.node}; ${process.platform}/${arch})`;
}

async function uploadBatch(
  batch: UploadItem[],
  endpoint: string,
  authHeader: string,
  apiKeySecrets: readonly string[],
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
    for (const item of batch) {
      const mapBlob = new Blob([new Uint8Array(item.mapBytes)], { type: 'application/json' });
      formData.append('file', mapBlob, `${path.basename(item.jsFile)}.map`);
      formData.append('name', item.mapName);
    }

    const controller = new AbortController();
    let timedOut = false;
    let nonRetryable = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(`request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    timeoutPromise.catch(() => {});

    try {
      const response = await Promise.race([
        fetch(endpoint, {
          method: 'POST',
          headers: { Authorization: authHeader, 'User-Agent': uploadUserAgent() },
          body: formData,
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);

      if (response.ok) {
        void response.body?.cancel().catch(() => {});
        return;
      }

      let text = '';
      try {
        text = await Promise.race([response.text(), timeoutPromise]);
      } catch (err) {
        if (timedOut || controller.signal.aborted) {
          void response.body?.cancel().catch(() => {});
          throw err;
        }
        // Ignore non-timeout body read errors so the HTTP status error is reported.
      }

      const detail = text ? `: ${sanitizeText(text, apiKeySecrets).slice(0, 300)}` : '';
      lastError = new Error(`source map upload returned HTTP ${response.status}${detail}`);
      if (!isRetryableStatus(response.status)) {
        nonRetryable = true;
        throw lastError;
      }
    } catch (err) {
      if (nonRetryable) {
        throw err;
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const isTimeout = timedOut || (err instanceof Error && err.name === 'AbortError');
      const msg = isTimeout ? `request timed out after ${timeoutMs}ms` : sanitizeText(rawMsg, apiKeySecrets);
      lastError = new Error(`source map upload failed: ${msg}`);
    } finally {
      clearTimeout(timer);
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

function formatUploadIssueSummary(failedCount: number, skippedCount: number, detail: string | null): string {
  const parts: string[] = [];
  if (failedCount > 0) {
    parts.push(`${failedCount} source map${failedCount === 1 ? '' : 's'} failed to upload`);
  }
  if (skippedCount > 0) {
    parts.push(`${skippedCount} source map${skippedCount === 1 ? '' : 's'} skipped`);
  }
  const summary = parts.join(' and ');
  return detail ? `${summary} (${detail})` : `${summary}.`;
}

interface PostBuildContext {
  staticDir: string;
  basePath: string | undefined;
  assetPrefix: string | undefined;
  weEnabledSourceMaps: boolean;
  options: MonitorioConfigOptions;
  warnMissingKeyOnce: () => void;
}

async function runPostBuild(ctx: PostBuildContext): Promise<void> {
  const { staticDir, basePath, assetPrefix, weEnabledSourceMaps, options } = ctx;
  const silent = options.silent === true;
  const failOnError = options.failOnError === true;
  const dryRun = options.dryRun === true;
  const shouldUpload = options.uploadSourceMaps !== false;
  const deleteAfter = options.deleteSourceMapsAfterUpload ?? weEnabledSourceMaps;
  const rawApiKey = options.apiKey ?? (process.env.MONITORIO_API_KEY || process.env.CRONITOR_API_KEY);
  const trimmedApiKey = rawApiKey?.trim() || undefined;
  const apiKeySecrets: string[] = [];
  if (trimmedApiKey) {
    if (rawApiKey && rawApiKey !== trimmedApiKey) {
      apiKeySecrets.push(rawApiKey);
    }
    apiKeySecrets.push(trimmedApiKey);
  }

  const info = (msg: string) => {
    if (!silent) console.log(`${LOG_PREFIX} ${sanitizeText(msg, apiKeySecrets)}`);
  };
  const warn = (msg: string) => {
    console.warn(`${LOG_PREFIX} ${sanitizeText(msg, apiKeySecrets)}`);
  };
  const handleError = (msg: string): void => {
    const safe = sanitizeText(msg, apiKeySecrets);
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

  const uploadedItems: UploadItem[] = [];

  try {
    const safeJsFiles: string[] = [];
    const safeMapFiles = new Map<string, string>();
    let skippedCount = 0;

    for (const jsFile of allJsFiles) {
      const resolved = resolveSafeMapPath(jsFile, resolvedStaticDir, realStaticDir);
      if (resolved.status === 'found') {
        safeJsFiles.push(jsFile);
        safeMapFiles.set(path.resolve(jsFile), resolved.mapPath);
      } else if (resolved.status === 'skipped') {
        warn(`skipping ${path.basename(jsFile)}: ${resolved.reason}`);
        skippedCount++;
      }
    }

    const injected =
      safeJsFiles.length > 0
        ? injectDebugIds({ files: safeJsFiles, mapFiles: safeMapFiles, rootDir: realStaticDir })
        : [];
    if (!shouldUpload) {
      return;
    }

    const injectedFiles = new Set(injected.map((item) => path.resolve(item.file)));
    for (const jsFile of safeJsFiles) {
      if (!injectedFiles.has(path.resolve(jsFile))) {
        skippedCount++;
      }
    }

    const prefix = buildNamePrefix(basePath, assetPrefix, options.urlPrefix);
    const uploadItems: UploadItem[] = [];

    for (const item of injected) {
      if (!safeRealpath(item.file, realStaticDir) || !safeRealpath(item.mapFile, realStaticDir)) {
        continue;
      }

      let rawMap: Record<string, unknown>;
      try {
        rawMap = JSON.parse(fs.readFileSync(item.mapFile, 'utf8')) as Record<string, unknown>;
      } catch {
        warn(`skipping ${path.basename(item.mapFile)}: source map is not valid JSON.`);
        skippedCount++;
        continue;
      }

      const rawDebugId =
        typeof rawMap.debugId === 'string' && rawMap.debugId
          ? rawMap.debugId
          : typeof rawMap.debug_id === 'string'
            ? rawMap.debug_id
            : '';
      if (!UUID_RE.test(rawDebugId)) {
        warn(`skipping ${path.basename(item.mapFile)}: missing a valid debugId.`);
        skippedCount++;
        continue;
      }
      const debugId = rawDebugId.toLowerCase();

      const flattened = flattenSourceMap(rawMap);
      if (!flattened.ok) {
        warn(`skipping ${path.basename(item.mapFile)}: ${flattened.reason}`);
        skippedCount++;
        continue;
      }

      const flatMap = flattened.map;
      const limitError = validateFlatSourceMapLimits(flatMap);
      if (limitError) {
        warn(`skipping ${path.basename(item.mapFile)}: ${limitError}`);
        skippedCount++;
        continue;
      }

      const mapBytes = flattened.flattened
        ? Buffer.from(JSON.stringify(flatMap), 'utf8')
        : fs.readFileSync(item.mapFile);

      if (mapBytes.byteLength > MAX_UNCOMPRESSED_BYTES) {
        warn(`skipping ${path.basename(item.mapFile)}: exceeds ${MAX_UNCOMPRESSED_BYTES} byte uncompressed limit.`);
        skippedCount++;
        continue;
      }
      if (zlib.gzipSync(mapBytes, { level: 6 }).byteLength > MAX_COMPRESSED_BYTES) {
        warn(`skipping ${path.basename(item.mapFile)}: exceeds ${MAX_COMPRESSED_BYTES} byte compressed limit.`);
        skippedCount++;
        continue;
      }

      const relJs = toPosixPath(path.relative(resolvedStaticDir, item.file));
      const mapName = `${formatArtifactName(prefix, relJs)}.map`;
      if (mapName.length > MAX_NAME_LEN) {
        warn(`skipping ${path.basename(item.mapFile)}: artifact name exceeds ${MAX_NAME_LEN} characters.`);
        skippedCount++;
        continue;
      }
      const normMapName = stripMapExt(normalizeAssetPath(mapName));

      uploadItems.push({
        jsFile: item.file,
        mapFile: item.mapFile,
        mapName,
        normMapName,
        debugId,
        mapBytes,
      });
    }

    const batches = buildBatches(uploadItems);

    if (dryRun) {
      info(
        `dry run: would upload ${uploadItems.length} source map${uploadItems.length === 1 ? '' : 's'} ` +
          `(${batches.length} request${batches.length === 1 ? '' : 's'})`,
      );
      if (skippedCount > 0) {
        handleError(formatUploadIssueSummary(0, skippedCount, null));
      }
      return;
    }

    const appKey = options.appKey?.trim();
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
      if (skippedCount > 0) {
        handleError(formatUploadIssueSummary(0, skippedCount, null));
      } else {
        info('no source maps found to upload.');
      }
      return;
    }

    const rawApiUrl = typeof options.apiUrl === 'string' ? options.apiUrl.trim() : '';
    const baseUrl = sanitizeUrl(rawApiUrl || DEFAULT_API_URL);
    const endpoint = `${baseUrl}/api/error-apps/${appKey}/sourcemaps`;
    const authHeader = `Basic ${Buffer.from(`${trimmedApiKey}:`).toString('base64')}`;
    const timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;

    let uploadedBatches = 0;
    let failedCount = 0;
    let lastBatchError: string | null = null;

    for (const batch of batches) {
      try {
        await uploadBatch(batch, endpoint, authHeader, apiKeySecrets, release, timeoutMs);
        uploadedBatches++;
        uploadedItems.push(...batch);
      } catch (err) {
        failedCount += batch.length;
        const rawMsg = err instanceof Error ? err.message : String(err);
        lastBatchError = rawMsg.startsWith(`${LOG_PREFIX} `) ? rawMsg.slice(LOG_PREFIX.length + 1) : rawMsg;
      }
    }

    if (uploadedItems.length > 0) {
      info(
        `uploaded ${uploadedItems.length} source map${uploadedItems.length === 1 ? '' : 's'} ` +
          `(${uploadedBatches} request${uploadedBatches === 1 ? '' : 's'})`,
      );
    }

    if (failedCount > 0 || skippedCount > 0) {
      handleError(formatUploadIssueSummary(failedCount, skippedCount, lastBatchError));
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const stripped = rawMsg.startsWith(`${LOG_PREFIX} `) ? rawMsg.slice(LOG_PREFIX.length + 1) : rawMsg;
    handleError(stripped);
  } finally {
    if (weEnabledSourceMaps) {
      if (deleteAfter) {
        cleanupSourceMaps(realStaticDir, allJsFiles, allMapFiles);
      }
    } else if (deleteAfter && uploadedItems.length > 0) {
      cleanupSourceMaps(
        realStaticDir,
        uploadedItems.map((p) => p.jsFile),
        uploadedItems.map((p) => p.mapFile),
      );
    }
  }
}

function applyMonitorioConfig(
  userConfig: NextConfigObjectLike,
  options: MonitorioConfigOptions,
  configContext?: { dir?: unknown; [key: string]: unknown },
): NextConfigObjectLike {
  const cwd = process.cwd();
  const projectDirs = getConfigProjectDirs(userConfig, configContext);
  const candidates = detectNextVersionCandidates(cwd, projectDirs);
  const hookMode = selectHookMode(
    candidates,
    typeof userConfig.compiler?.runAfterProductionCompile === 'function',
  );

  if (hookMode === 'unknown') {
    const msg = `${LOG_PREFIX} could not detect Next.js version; skipping source map upload setup.`;
    if (options.failOnError === true) {
      throw new Error(msg);
    }
    console.warn(msg);
    return { ...userConfig };
  }

  const userSourceMaps = userConfig.productionBrowserSourceMaps;
  const weEnabledSourceMaps = userSourceMaps === undefined;
  const result: NextConfigObjectLike = { ...userConfig };

  if (weEnabledSourceMaps) {
    result.productionBrowserSourceMaps = true;
  }

  let warnedSourceMapsFalse = false;
  let warnedMissingKey = false;
  const handledStaticDirs = hookMode === 'both' ? new Set<string>() : null;

  const runForStaticDir = async (staticDir: string): Promise<void> => {
    if (handledStaticDirs) {
      const key = getRunGuardKey(staticDir);
      if (handledStaticDirs.has(key)) return;
      handledStaticDirs.add(key);
    }

    if (userSourceMaps === false) {
      if (!warnedSourceMapsFalse) {
        warnedSourceMapsFalse = true;
        console.warn(`${LOG_PREFIX} productionBrowserSourceMaps is set to false; skipping source map upload.`);
      }
      return;
    }

    await runPostBuild({
      staticDir,
      basePath: userConfig.basePath,
      assetPrefix: userConfig.assetPrefix,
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

  if (hookMode === 'after-compile' || hookMode === 'both') {
    const userRunAfter = userConfig.compiler?.runAfterProductionCompile;
    result.compiler = {
      ...userConfig.compiler,
      runAfterProductionCompile: async (metadata: { distDir: string; projectDir: string }) => {
        if (typeof userRunAfter === 'function') {
          await userRunAfter(metadata);
        }
        const distDir = metadata?.distDir || userConfig.distDir || '.next';
        const projectDir = metadata?.projectDir || process.cwd();
        const resolvedDistDir = path.isAbsolute(distDir)
          ? distDir
          : path.resolve(projectDir, distDir);
        const staticDir = path.join(resolvedDistDir, 'static');
        try {
          await runForStaticDir(staticDir);
        } finally {
          handledStaticDirs?.delete(getRunGuardKey(staticDir));
        }
      },
    };
  }

  if (hookMode === 'both' && result.turbopack === undefined && result.experimental?.turbo === undefined) {
    result.turbopack = {};
  }

  if (hookMode === 'webpack' || hookMode === 'both') {
    const userWebpack = userConfig.webpack;
    result.webpack = (webpackConfig: WebpackConfigLike, ctx: WebpackContextLike) => {
      const config = typeof userWebpack === 'function' ? userWebpack(webpackConfig, ctx) : webpackConfig;
      if (ctx && !ctx.dev && !ctx.isServer) {
        const plugin = {
          apply(compiler: WebpackCompilerLike) {
            compiler.hooks.afterEmit.tapPromise('MonitorioSourceMapsPlugin', async () => {
              const outputPath = compiler.options?.output?.path;
              let staticDir: string;
              if (outputPath) {
                staticDir =
                  path.basename(outputPath) === 'static' ? outputPath : path.join(outputPath, 'static');
              } else {
                const distDir = ctx.config?.distDir || userConfig.distDir || '.next';
                staticDir = path.resolve(ctx.dir || process.cwd(), distDir, 'static');
              }
              await runForStaticDir(staticDir);
            });
          },
        };
        config.plugins = Array.isArray(config.plugins) ? [...config.plugins, plugin] : [plugin];
      }
      return config;
    };
  }

  return result;
}

/**
 * Wraps a Next.js configuration so production builds inject TC39 debug IDs into
 * client bundles and upload their source maps to Monitorio.
 */
export function withMonitorioConfig<T extends NextConfigLike = NextConfigObjectLike>(
  nextConfig: T = {} as T,
  options: MonitorioConfigOptions = {},
): T {
  if (options.disable) {
    return nextConfig;
  }

  if (typeof nextConfig === 'function') {
    const userFn = nextConfig as (phase: string, context: any) => any;
    return ((phase: string, context: any) => {
      const resolved = userFn(phase, context);
      const finalize = (cfg: NextConfigObjectLike): NextConfigObjectLike => {
        if (phase !== PHASE_PRODUCTION_BUILD) return cfg;
        return applyMonitorioConfig(cfg, options, context);
      };
      if (resolved && typeof resolved.then === 'function') {
        return resolved.then(finalize);
      }
      return finalize(resolved as NextConfigObjectLike);
    }) as T;
  }

  return applyMonitorioConfig(nextConfig as NextConfigObjectLike, options) as T;
}

/** Alias for `withMonitorioConfig` for migration from `cronitor-browser`. */
export const withCronitorConfig = withMonitorioConfig;
