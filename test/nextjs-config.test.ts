import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { decodeVlq, encodeVlq, flattenSourceMap } from '../src/sourcemap-flatten';
import { withMonitorioConfig, withCronitorConfig, type NextConfigObjectLike } from '../src/nextjs-config';
import { serverUserAgent } from '../src/user-agent';

const APP_KEY = 'app_0123456789abcdef';
const API_KEY = 'secret_test_api_key_9876543210';

interface DecodedLookup {
  source: string;
  origLine: number;
  origCol: number;
  name: string | null;
}

interface ParsedMultipartPart {
  field: string;
  filename: string | null;
  contentType: string | null;
  data: Buffer;
}

function parseMultipart(body: Buffer, contentType: string): ParsedMultipartPart[] {
  const m = /boundary=(?:"([^"]+)"|([^\s;]+))/.exec(contentType);
  assert.ok(m, `missing multipart boundary in ${contentType}`);
  const boundary = m[1] || m[2];
  const delim = Buffer.from(`--${boundary}`);
  const parts: ParsedMultipartPart[] = [];

  let idx = body.indexOf(delim);
  while (idx !== -1) {
    let start = idx + delim.length;
    if (body[start] === 45 && body[start + 1] === 45) break; // '--' end boundary
    if (body[start] === 13 && body[start + 1] === 10) start += 2;

    const nextIdx = body.indexOf(delim, start);
    if (nextIdx === -1) break;
    let end = nextIdx;
    if (end >= 2 && body[end - 2] === 13 && body[end - 1] === 10) end -= 2;

    const chunk = body.subarray(start, end);
    const sep = chunk.indexOf('\r\n\r\n');
    if (sep !== -1) {
      const headerText = chunk.subarray(0, sep).toString('utf8');
      const data = chunk.subarray(sep + 4);
      const disp = /content-disposition:\s*form-data;\s*([^\r\n]+)/i.exec(headerText)?.[1] ?? '';
      const field = /\bname="([^"]+)"/.exec(disp)?.[1] ?? '';
      const filename = /\bfilename="([^"]+)"/.exec(disp)?.[1] ?? null;
      const partCt = /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1]?.trim() ?? null;
      parts.push({ field, filename, contentType: partCt, data });
    }
    idx = nextIdx;
  }
  return parts;
}

function resolvePathForTest(source: string, sourceRoot: string): string {
  if (sourceRoot && source && !source.includes('://') && !source.startsWith('/') && !source.startsWith('[project]/')) {
    return sourceRoot.endsWith('/') ? `${sourceRoot}${source}` : `${sourceRoot}/${source}`;
  }
  return source || sourceRoot;
}

function lookupFlatMap(mapObj: Record<string, unknown>, targetLine: number, targetCol: number): DecodedLookup | null {
  const mappings = mapObj.mappings as string;
  const sources = (mapObj.sources as string[]) || [];
  const names = (mapObj.names as string[]) || [];
  const sourceRoot = typeof mapObj.sourceRoot === 'string' ? mapObj.sourceRoot : '';

  let line = 0;
  let genCol = 0;
  let sourceIdx = 0;
  let origLine = 0;
  let origCol = 0;
  let nameIdx = 0;
  let pos = 0;
  let best: DecodedLookup | null = null;
  let bestCol = -1;

  while (pos < mappings.length) {
    const ch = mappings.charCodeAt(pos);
    if (ch === 59) {
      if (line === targetLine) break;
      line++;
      genCol = 0;
      pos++;
      continue;
    }
    if (ch === 44) {
      pos++;
      continue;
    }

    const d0 = decodeVlq(mappings, pos);
    genCol += d0.value;
    pos = d0.next;

    let mapped = false;
    let segName = -1;
    if (pos < mappings.length && mappings.charCodeAt(pos) !== 44 && mappings.charCodeAt(pos) !== 59) {
      mapped = true;
      const d1 = decodeVlq(mappings, pos);
      sourceIdx += d1.value;
      pos = d1.next;
      const d2 = decodeVlq(mappings, pos);
      origLine += d2.value;
      pos = d2.next;
      const d3 = decodeVlq(mappings, pos);
      origCol += d3.value;
      pos = d3.next;
      if (pos < mappings.length && mappings.charCodeAt(pos) !== 44 && mappings.charCodeAt(pos) !== 59) {
        const d4 = decodeVlq(mappings, pos);
        nameIdx += d4.value;
        pos = d4.next;
        segName = nameIdx;
      }
    }

    if (line === targetLine && genCol <= targetCol && genCol >= bestCol) {
      bestCol = genCol;
      if (mapped && sourceIdx >= 0 && sourceIdx < sources.length) {
        best = {
          source: resolvePathForTest(sources[sourceIdx], sourceRoot),
          origLine,
          origCol,
          name: segName >= 0 && segName < names.length ? names[segName] : null,
        };
      } else {
        best = null;
      }
    }
  }
  return best;
}

function lookupIndexMap(mapObj: Record<string, unknown>, targetLine: number, targetCol: number): DecodedLookup | null {
  if (!Array.isArray(mapObj.sections)) {
    return lookupFlatMap(mapObj, targetLine, targetCol);
  }
  const sections = mapObj.sections as Array<{ offset: { line: number; column: number }; map: Record<string, unknown> }>;
  let chosen: { offset: { line: number; column: number }; map: Record<string, unknown> } | null = null;
  for (const sec of sections) {
    const afterStart =
      sec.offset.line < targetLine || (sec.offset.line === targetLine && sec.offset.column <= targetCol);
    if (afterStart) {
      chosen = sec;
    } else {
      break;
    }
  }
  if (!chosen) return null;
  const relLine = targetLine - chosen.offset.line;
  const relCol = relLine === 0 ? targetCol - chosen.offset.column : targetCol;
  return lookupIndexMap(chosen.map, relLine, relCol);
}

function encodeSimpleMappings(lines: Array<Array<[number] | [number, number, number, number] | [number, number, number, number, number]>>): string {
  let prevSource = 0;
  let prevOrigLine = 0;
  let prevOrigCol = 0;
  let prevName = 0;
  return lines
    .map((segs) => {
      let prevCol = 0;
      return segs
        .map((seg) => {
          let out = encodeVlq(seg[0] - prevCol);
          prevCol = seg[0];
          if (seg.length >= 4) {
            out += encodeVlq(seg[1] - prevSource);
            prevSource = seg[1];
            out += encodeVlq(seg[2] - prevOrigLine);
            prevOrigLine = seg[2];
            out += encodeVlq(seg[3] - prevOrigCol);
            prevOrigCol = seg[3];
            if (seg.length === 5) {
              out += encodeVlq(seg[4] - prevName);
              prevName = seg[4];
            }
          }
          return out;
        })
        .join(',');
    })
    .join(';');
}

async function startMockServer(
  handler: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, Buffer.concat(chunks), res));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function makeFakeWebpackCompiler(outputPath: string) {
  let tapCallback: ((compilation: unknown) => Promise<void>) | null = null;
  const compiler = {
    options: { output: { path: outputPath } },
    hooks: {
      afterEmit: {
        tapPromise(_name: string, fn: (compilation: unknown) => Promise<void>) {
          tapCallback = fn;
        },
      },
    },
  };
  return {
    compiler,
    async emit() {
      assert.ok(tapCallback, 'expected plugin to tap afterEmit');
      await tapCallback({});
    },
  };
}

function createFakeNextApp(nextVersion: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-nextcfg-'));
  const pkgDir = path.join(dir, 'node_modules', 'next');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'next', version: nextVersion }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'test-app', private: true }));
  return dir;
}

describe('flattenSourceMap', () => {
  it('flattens a multi-section and nested index map with identical lookup results everywhere', () => {
    const indexMap: Record<string, unknown> = {
      version: 3,
      file: 'chunk-abc.js',
      debugId: '11111111-1111-4111-8111-111111111111',
      debug_id: '11111111-1111-4111-8111-111111111111',
      sections: [
        {
          // Shifted by 1 line (e.g. after injectDebugIds).
          offset: { line: 1, column: 0 },
          map: {
            version: 3,
            sourceRoot: 'turbopack:///[project]',
            sources: ['src/alpha.ts', 'src/shared.ts'],
            sourcesContent: ['export function alpha() { return 1; }\n', null],
            names: ['alpha', 'sharedFn'],
            mappings: encodeSimpleMappings([
              [
                [0, 0, 0, 0, 0],
                [14],
                [20, 1, 2, 4, 1],
              ],
              [[4, 0, 0, 16]],
            ]),
          },
        },
        {
          // Mid-line section starting at column 18 on line 2, with a gap before its first mapping on line 0.
          offset: { line: 2, column: 18 },
          map: {
            version: 3,
            sources: ['turbopack:///[project]/src/shared.ts', 'turbopack:///[project]/src/beta.ts'],
            sourcesContent: ['export const shared = () => 42;\n', 'export function beta() { throw new Error("boom"); }\n'],
            names: ['beta', 'sharedFn'],
            mappings: encodeSimpleMappings([
              [
                [4, 0, 0, 13, 1],
                [12, 1, 0, 0, 0],
              ],
              [
                [0, 1, 0, 25],
                [15, 0, 0, 28],
              ],
            ]),
          },
        },
        {
          // Nested indexed section starting at line 5, column 0.
          offset: { line: 5, column: 0 },
          map: {
            version: 3,
            sections: [
              {
                offset: { line: 0, column: 6 },
                map: {
                  version: 3,
                  sources: ['src/nested.ts'],
                  sourcesContent: ['export const nested = true;\n'],
                  names: ['nested'],
                  mappings: encodeSimpleMappings([[[0, 0, 0, 13, 0]]]),
                },
              },
              {
                offset: { line: 1, column: 0 },
                map: {
                  version: 3,
                  sources: ['src/nested2.ts'],
                  sourcesContent: ['export const n2 = 2;\n'],
                  names: ['n2'],
                  mappings: encodeSimpleMappings([[[2, 0, 0, 13, 0]]]),
                },
              },
            ],
          },
        },
      ],
    };

    const result = flattenSourceMap(indexMap);
    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.flattened, true);
    assert.equal('sections' in result.map, false);
    assert.equal(result.map.version, 3);
    assert.equal(result.map.file, 'chunk-abc.js');
    assert.equal(result.map.debugId, '11111111-1111-4111-8111-111111111111');
    assert.equal(result.map.debug_id, '11111111-1111-4111-8111-111111111111');
    // `src/shared.ts` is deduplicated by resolved path and filled with sourcesContent from section 1.
    assert.equal(result.map.sources.filter((s) => s.endsWith('src/shared.ts')).length, 1);
    const sharedIdx = result.map.sources.findIndex((s) => s.endsWith('src/shared.ts'));
    assert.equal(result.map.sourcesContent?.[sharedIdx], 'export const shared = () => 42;\n');

    // Every (line, col) must resolve identically in the index map and the flattened map.
    for (let line = 0; line <= 7; line++) {
      for (let col = 0; col <= 45; col++) {
        const expected = lookupIndexMap(indexMap, line, col);
        const actual = lookupFlatMap(result.map as unknown as Record<string, unknown>, line, col);
        assert.deepEqual(
          actual,
          expected,
          `mismatch at line=${line}, col=${col}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
        );
      }
    }
  });

  it('rejects index map sections that reference an external url', () => {
    const result = flattenSourceMap({
      version: 3,
      sections: [{ offset: { line: 0, column: 0 }, url: 'https://example.com/part.js.map' }],
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.reason, /external URL/i);
    }
  });

  it('returns already-flat v3 maps untouched', () => {
    const flat = { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' };
    const result = flattenSourceMap(flat);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.flattened, false);
      assert.equal(result.map, flat);
    }
  });

  it('clips section segments that overflow at or past the next section offset', () => {
    const indexMap: Record<string, unknown> = {
      version: 3,
      sections: [
        {
          // Starts at (1, 10); has segments at col 10, 15, and overflowing segments at col 20, 25, plus line 2 col 3.
          offset: { line: 1, column: 10 },
          map: {
            version: 3,
            sources: ['src/overflow.ts'],
            sourcesContent: ['export const overflow = 1;\n'],
            names: ['overflow'],
            mappings: encodeSimpleMappings([
              [
                [0, 0, 0, 0, 0],
                [5, 0, 0, 5, 0],
                [10, 0, 0, 10, 0],
                [15, 0, 0, 15, 0],
              ],
              [[3, 0, 0, 20, 0]],
            ]),
          },
        },
        {
          // Covers col 20..24 with an unmapped segment ("A").
          offset: { line: 1, column: 20 },
          map: {
            version: 3,
            sources: [],
            names: [],
            mappings: 'A',
          },
        },
        {
          // Covers col 24.. with empty mappings (""), like Turbopack section boundaries.
          offset: { line: 1, column: 24 },
          map: {
            version: 3,
            sources: [],
            names: [],
            mappings: '',
          },
        },
        {
          // Next line starts at (2, 0) with a mapping at col 5.
          offset: { line: 2, column: 0 },
          map: {
            version: 3,
            sources: ['src/next.ts'],
            sourcesContent: ['export const next = 2;\n'],
            names: ['next'],
            mappings: encodeSimpleMappings([[[5, 0, 0, 0, 0]]]),
          },
        },
      ],
    };

    const result = flattenSourceMap(indexMap);
    assert.equal(result.ok, true);
    if (!result.ok) return;

    for (let line = 0; line <= 3; line++) {
      for (let col = 0; col <= 35; col++) {
        const expected = lookupIndexMap(indexMap, line, col);
        const actual = lookupFlatMap(result.map as unknown as Record<string, unknown>, line, col);
        assert.deepEqual(
          actual,
          expected,
          `mismatch at line=${line}, col=${col}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
        );
      }
    }
    // Specifically verify the overflowing positions resolve to null.
    assert.equal(lookupFlatMap(result.map as unknown as Record<string, unknown>, 1, 20), null);
    assert.equal(lookupFlatMap(result.map as unknown as Record<string, unknown>, 1, 25), null);
    assert.equal(lookupFlatMap(result.map as unknown as Record<string, unknown>, 2, 3), null);
  });
});

describe('withMonitorioConfig', () => {
  it('composes object, sync function, and async function configs without mutating inputs, and is a no-op in dev', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);
    try {
      const userObj: NextConfigObjectLike = { poweredByHeader: false };
      const wrappedObj = withMonitorioConfig(userObj, { appKey: APP_KEY, apiKey: API_KEY });
      assert.notEqual(wrappedObj, userObj);
      assert.equal(userObj.productionBrowserSourceMaps, undefined, 'user object not mutated');
      assert.equal(wrappedObj.productionBrowserSourceMaps, true);
      assert.equal(typeof wrappedObj.compiler?.runAfterProductionCompile, 'function');
      assert.equal(wrappedObj.webpack, undefined, 'Next >= 15.4 uses runAfterProductionCompile without touching webpack');

      // disable: true returns original untouched.
      assert.equal(withMonitorioConfig(userObj, { disable: true }), userObj);

      // Sync function config: dev phase returns user config untouched; prod phase wraps it.
      const syncFn = (phase: string, { defaultConfig }: { defaultConfig: NextConfigObjectLike }) => ({
        ...defaultConfig,
        poweredByHeader: phase === 'phase-development-server',
      });
      const wrappedSync = withMonitorioConfig(syncFn, { appKey: APP_KEY, apiKey: API_KEY });
      const devResult = wrappedSync('phase-development-server', { defaultConfig: {} });
      assert.equal(devResult.productionBrowserSourceMaps, undefined);
      assert.equal(devResult.compiler, undefined);
      assert.equal(devResult.webpack, undefined);

      const prodResult = wrappedSync('phase-production-build', { defaultConfig: {} });
      assert.equal(prodResult.productionBrowserSourceMaps, true);
      assert.equal(typeof prodResult.compiler?.runAfterProductionCompile, 'function');

      // Async function config: dev is no-op, prod wraps and preserves user's runAfterProductionCompile.
      const callOrder: string[] = [];
      const asyncFn = async (phase: string, { defaultConfig }: { defaultConfig: NextConfigObjectLike }) => ({
        ...defaultConfig,
        compiler: {
          runAfterProductionCompile: async () => {
            callOrder.push(`user:${phase}`);
          },
        },
      });
      const wrappedAsync = withMonitorioConfig(asyncFn, { appKey: APP_KEY, apiKey: API_KEY, dryRun: true, silent: true });
      const asyncDev = await wrappedAsync('phase-development-server', { defaultConfig: {} });
      assert.equal(asyncDev.productionBrowserSourceMaps, undefined);

      const asyncProd = await wrappedAsync('phase-production-build', { defaultConfig: {} });
      assert.equal(asyncProd.productionBrowserSourceMaps, true);
      await asyncProd.compiler?.runAfterProductionCompile?.({ distDir: '.next', projectDir: appDir });
      assert.deepEqual(callOrder, ['user:phase-production-build']);
    } finally {
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('uses webpack plugin on Next < 15.4, preserves user webpack fn, and skips dev/server compilations', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('14.2.35');
    process.chdir(appDir);
    try {
      const userCalls: string[] = [];
      const userConfig: NextConfigObjectLike = {
        webpack(cfg, ctx) {
          userCalls.push(`${ctx.dev ? 'dev' : 'prod'}:${ctx.isServer ? 'server' : 'client'}`);
          return { ...cfg, custom: true };
        },
      };
      const wrapped = withMonitorioConfig(userConfig, { appKey: APP_KEY, apiKey: API_KEY, dryRun: true, silent: true });
      assert.equal(wrapped.compiler, undefined);
      assert.equal(typeof wrapped.webpack, 'function');

      const devCfg = wrapped.webpack!({ plugins: [] }, { dev: true, isServer: false });
      assert.equal(devCfg.custom, true);
      assert.equal(devCfg.plugins?.length, 0, 'dev build gets no plugin');

      const serverCfg = wrapped.webpack!({ plugins: [] }, { dev: false, isServer: true });
      assert.equal(serverCfg.plugins?.length, 0, 'server build gets no plugin');

      const clientCfg = wrapped.webpack!({ plugins: [] }, { dev: false, isServer: false });
      assert.equal(clientCfg.plugins?.length, 1, 'prod client build gets plugin');
      assert.deepEqual(userCalls, ['dev:client', 'prod:server', 'prod:client']);
    } finally {
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('injects debug IDs, skips upload with one warning when keys are missing, and does not throw', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const staticDir = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticDir, { recursive: true });
    const jsPath = path.join(staticDir, 'app.js');
    const mapPath = path.join(staticDir, 'app.js.map');
    fs.writeFileSync(jsPath, 'console.log("hi");\n//# sourceMappingURL=app.js.map\n');
    fs.writeFileSync(mapPath, JSON.stringify({ version: 3, sources: ['src/app.ts'], names: [], mappings: 'AAAA' }));

    const prevKey = process.env.CRONITOR_API_KEY;
    const prevMonitorioKey = process.env.MONITORIO_API_KEY;
    delete process.env.CRONITOR_API_KEY;
    delete process.env.MONITORIO_API_KEY;
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      const wrapped = withMonitorioConfig({}, {});
      await wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      await wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });

      assert.equal(warnings.length, 1, 'logs missing key warning once');
      assert.match(warnings[0], /\[monitorio-browser\].*missing apiKey or appKey/i);
      const jsAfter = fs.readFileSync(jsPath, 'utf8');
      assert.match(jsAfter, /\/\/# debugId=[0-9a-f-]{36}/);
      assert.doesNotMatch(jsAfter, /sourceMappingURL=/);
      assert.equal(fs.existsSync(mapPath), false, 'deletes map created because wrapper enabled productionBrowserSourceMaps');
    } finally {
      console.warn = origWarn;
      if (prevKey !== undefined) process.env.CRONITOR_API_KEY = prevKey;
      if (prevMonitorioKey !== undefined) process.env.MONITORIO_API_KEY = prevMonitorioKey;
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('uploads flattened maps only with Basic auth, JS-derived names, release, retries 5xx, does not retry 4xx, never leaks apiKey, and deletes maps', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const received: Array<{
      url: string;
      auth: string | undefined;
      parts: ParsedMultipartPart[];
    }> = [];
    let attempt = 0;

    const srv = await startMockServer((req, body, res) => {
      attempt++;
      const parts = parseMultipart(body, req.headers['content-type'] || '');
      received.push({ url: req.url || '', auth: req.headers.authorization, parts });

      // First request fails with 503 to verify retry.
      if (attempt === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `temporary failure for ${API_KEY}` }));
        return;
      }

      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    // Differently hashed map filename (as emitted by Turbopack).
    const jsPath = path.join(staticChunks, '02kqz7qlqgyu5.js');
    const mapPath = path.join(staticChunks, '24qrypvlscft8.js.map');
    fs.writeFileSync(jsPath, 'export function run(){return 1}\n//# sourceMappingURL=24qrypvlscft8.js.map\n');
    // Indexed source map (like Next 16 Turbopack).
    fs.writeFileSync(
      mapPath,
      JSON.stringify({
        version: 3,
        file: '02kqz7qlqgyu5.js',
        sections: [
          {
            offset: { line: 0, column: 0 },
            map: { version: 3, sources: ['src/main.ts'], names: ['run'], mappings: 'AAAA,SAASA' },
          },
        ],
      }),
    );

    const logs: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    console.warn = (...args: unknown[]) => logs.push(args.join(' '));

    try {
      const wrapped = withMonitorioConfig(
        { basePath: '/docs' },
        {
          appKey: APP_KEY,
          apiKey: API_KEY,
          apiUrl: srv.url,
          release: 'web@2.0.0',
        },
      );
      await wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });

      assert.equal(attempt, 2, 'retried once after 503');
      const last = received[1];
      assert.equal(last.url, `/api/error-apps/${APP_KEY}/sourcemaps`);
      assert.equal(last.auth, `Basic ${Buffer.from(`${API_KEY}:`).toString('base64')}`);

      const releases = last.parts.filter((p) => p.field === 'release').map((p) => p.data.toString('utf8'));
      assert.deepEqual(releases, ['web@2.0.0']);
      assert.equal(last.parts.filter((p) => p.field === 'debug_id').length, 0, 'never sends debug_id form field');

      const files = last.parts.filter((p) => p.field === 'file');
      const names = last.parts.filter((p) => p.field === 'name').map((p) => p.data.toString('utf8'));
      assert.equal(files.length, 1, 'uploads maps only (no JS part)');
      assert.equal(names.length, 1);
      assert.deepEqual(names, ['~/docs/_next/static/chunks/02kqz7qlqgyu5.js.map']);
      assert.equal(files[0].filename, '02kqz7qlqgyu5.js.map');

      const uploadedMap = JSON.parse(files[0].data.toString('utf8'));
      assert.equal('sections' in uploadedMap, false, 'uploaded map was flattened');
      assert.equal(uploadedMap.version, 3);
      assert.equal(uploadedMap.mappings, ';AAAA,SAASA');
      assert.match(uploadedMap.debugId, /^[0-9a-f-]{36}$/);

      // After upload: .map deleted and //# sourceMappingURL= stripped, //# debugId= kept.
      assert.equal(fs.existsSync(mapPath), false);
      const diskJs = fs.readFileSync(jsPath, 'utf8');
      assert.ok(diskJs.includes(`//# debugId=${uploadedMap.debugId}`));
      assert.doesNotMatch(diskJs, /sourceMappingURL=/);

      assert.ok(logs.some((l) => l.includes('[monitorio-browser] uploaded 1 source map (1 request)')));
      for (const line of logs) {
        assert.equal(line.includes(API_KEY), false, 'API key must never appear in console output');
        assert.equal(line.includes(Buffer.from(`${API_KEY}:`).toString('base64')), false);
      }
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('does not retry 4xx errors, sanitizes leaked keys in errors, and respects deleteSourceMapsAfterUpload on user-enabled maps', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('14.2.35');
    process.chdir(appDir);

    let hits = 0;
    const srv = await startMockServer((_req, _body, res) => {
      hits++;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Unauthorized for key ${API_KEY}` }));
    });

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    const jsPath = path.join(staticChunks, 'chunk.js');
    const mapPath = path.join(staticChunks, 'chunk.js.map');
    fs.writeFileSync(jsPath, 'console.log(1);\n//# sourceMappingURL=chunk.js.map\n');
    fs.writeFileSync(mapPath, JSON.stringify({ version: 3, sources: ['src/c.ts'], names: [], mappings: 'AAAA' }));

    const logs: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => logs.push(args.join(' '));
    try {
      const wrapped = withMonitorioConfig(
        { productionBrowserSourceMaps: true },
        {
          appKey: APP_KEY,
          apiKey: API_KEY,
          apiUrl: srv.url,
          failOnError: true,
        },
      );
      const wpCfg = wrapped.webpack!({ plugins: [] }, { dev: false, isServer: false });
      const { compiler, emit } = makeFakeWebpackCompiler(path.join(appDir, '.next'));
      (wpCfg.plugins![0] as { apply: (c: typeof compiler) => void }).apply(compiler);

      await assert.rejects(
        () => emit(),
        (err: Error) => {
          assert.match(err.message, /HTTP 401/);
          assert.equal(err.message.includes(API_KEY), false, 'thrown error must not contain API key');
          return true;
        },
      );
      assert.equal(hits, 1, '401 must not be retried');
      assert.equal(fs.existsSync(mapPath), true, 'user-enabled source maps are kept on failed upload');
    } finally {
      console.warn = origWarn;
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('ignores symlinks escaping <distDir>/static', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-outside-'));
    process.chdir(appDir);

    const outsideJs = path.join(outsideDir, 'secret.js');
    const outsideMap = path.join(outsideDir, 'secret.js.map');
    const origOutsideJs = 'export const secret = 1;\n//# sourceMappingURL=secret.js.map\n';
    const origOutsideMap = JSON.stringify({ version: 3, sources: ['secret.ts'], names: [], mappings: 'AAAA' });
    fs.writeFileSync(outsideJs, origOutsideJs);
    fs.writeFileSync(outsideMap, origOutsideMap);

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    // Real in-bounds file pair.
    const realJs = path.join(staticChunks, 'real.js');
    const realMap = path.join(staticChunks, 'real.js.map');
    fs.writeFileSync(realJs, 'export const ok = 1;\n//# sourceMappingURL=real.js.map\n');
    fs.writeFileSync(realMap, JSON.stringify({ version: 3, sources: ['real.ts'], names: [], mappings: 'AAAA' }));

    // Symlinked JS + map escaping staticDir.
    fs.symlinkSync(outsideJs, path.join(staticChunks, 'escape.js'));
    fs.symlinkSync(outsideMap, path.join(staticChunks, 'escape.js.map'));
    // Real JS whose sibling .map is a symlink escaping staticDir.
    const hybridJs = path.join(staticChunks, 'hybrid.js');
    fs.writeFileSync(hybridJs, 'export const h = 1;\n//# sourceMappingURL=hybrid.js.map\n');
    fs.symlinkSync(outsideMap, path.join(staticChunks, 'hybrid.js.map'));

    const uploadedNames: string[] = [];
    const srv = await startMockServer((req, body, res) => {
      const parts = parseMultipart(body, req.headers['content-type'] || '');
      for (const p of parts) {
        if (p.field === 'name') uploadedNames.push(p.data.toString('utf8'));
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });

    try {
      const wrapped = withMonitorioConfig(
        {},
        {
          appKey: APP_KEY,
          apiKey: API_KEY,
          apiUrl: srv.url,
          silent: true,
        },
      );
      await wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });

      assert.deepEqual(uploadedNames, ['~/_next/static/chunks/real.js.map']);
      assert.equal(fs.readFileSync(outsideJs, 'utf8'), origOutsideJs, 'outside JS untouched');
      assert.equal(fs.readFileSync(outsideMap, 'utf8'), origOutsideMap, 'outside map untouched');
      assert.equal(fs.existsSync(outsideMap), true, 'outside map not deleted');
      assert.equal(fs.existsSync(realMap), false, 'in-bounds map deleted');
    } finally {
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('bounds stalled error response bodies with timeoutMs, retries, respects failOnError, and cleans up maps', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    let hits = 0;
    const srv = await startMockServer((_req, _body, res) => {
      hits++;
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.write('partial');
      // Intentionally keep the response open to verify timeoutMs bounds body reads.
    });

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    const jsPath = path.join(staticChunks, 'a.js');
    const mapPath = path.join(staticChunks, 'a.js.map');
    fs.writeFileSync(jsPath, 'console.log(1);\n//# sourceMappingURL=a.js.map\n');
    fs.writeFileSync(mapPath, JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' }));

    try {
      const wrapped = withMonitorioConfig(
        {},
        {
          appKey: APP_KEY,
          apiKey: API_KEY,
          apiUrl: srv.url,
          timeoutMs: 250,
          failOnError: true,
        },
      );
      const t0 = Date.now();
      await assert.rejects(
        () => wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir }),
        /timed out after 250ms/,
      );
      const elapsed = Date.now() - t0;
      assert.equal(hits, 3, 'retried twice after initial timeout');
      assert.ok(elapsed < 5_000, `expected bounded timeout, took ${elapsed}ms`);
      assert.equal(fs.existsSync(mapPath), false, 'cleanup still removes wrapper-enabled maps after timeout');
    } finally {
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('redacts API key and its base64 form before truncating server error bodies', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const b64Key = Buffer.from(API_KEY).toString('base64');
    const srv = await startMockServer((_req, _body, res) => {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end(`${'x'.repeat(285)} ${API_KEY} ${b64Key}`);
    });

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    fs.writeFileSync(path.join(staticChunks, 'a.js'), 'console.log(1);\n//# sourceMappingURL=a.js.map\n');
    fs.writeFileSync(
      path.join(staticChunks, 'a.js.map'),
      JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' }),
    );

    try {
      const wrapped = withMonitorioConfig(
        {},
        {
          appKey: APP_KEY,
          apiKey: API_KEY,
          apiUrl: srv.url,
          failOnError: true,
        },
      );
      await assert.rejects(
        () => wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir }),
        (err: Error) => {
          assert.equal(err.message.includes(API_KEY.slice(0, 10)), false, 'no prefix of API key may leak');
          assert.equal(err.message.includes(b64Key.slice(0, 10)), false, 'no prefix of base64 key may leak');
          assert.match(err.message, /\[REDACTED\]/);
          return true;
        },
      );
    } finally {
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('never edits code lines when stripping sourceMappingURL comments', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    const jsPath = path.join(staticChunks, 'tpl.js');
    const mapPath = path.join(staticChunks, 'tpl.js.map');
    const code = 'var u="app.js";globalThis.out=`//# sourceMappingURL=${u}.map`';
    fs.writeFileSync(jsPath, `${code}\n//# sourceMappingURL=tpl.js.map\n`);
    fs.writeFileSync(mapPath, JSON.stringify({ version: 3, sources: ['tpl.ts'], names: [], mappings: 'AAAA' }));

    const prevKey = process.env.CRONITOR_API_KEY;
    delete process.env.CRONITOR_API_KEY;
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const wrapped = withMonitorioConfig({}, {});
      await wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      const after = fs.readFileSync(jsPath, 'utf8');
      assert.ok(after.includes(code), 'code line preserved intact');
      assert.doesNotMatch(after, /(?:^|\n)\/\/# sourceMappingURL=tpl\.js\.map/);
      new vm.Script(after);
    } finally {
      console.warn = origWarn;
      if (prevKey !== undefined) process.env.CRONITOR_API_KEY = prevKey;
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('pre-validates #966 limits, continues remaining batches after a 400, and fails on skipped or failed maps with failOnError', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const makeChunks = (dir: string) => {
      const chunksDir = path.join(dir, '.next', 'static', 'chunks');
      fs.rmSync(chunksDir, { recursive: true, force: true });
      fs.mkdirSync(chunksDir, { recursive: true });
      // 55 valid chunks -> 2 batches (50 + 5).
      for (let i = 0; i < 55; i++) {
        const name = `c${String(i).padStart(2, '0')}.js`;
        fs.writeFileSync(path.join(chunksDir, name), `console.log(${i});\n//# sourceMappingURL=${name}.map\n`);
        fs.writeFileSync(
          path.join(chunksDir, `${name}.map`),
          JSON.stringify({ version: 3, sources: [`s${i}.ts`], names: [], mappings: 'AAAA' }),
        );
      }
      // Over lines + segments > 1M (< 6M chars).
      fs.writeFileSync(path.join(chunksDir, 'over-segs.js'), 'console.log("segs");\n//# sourceMappingURL=over-segs.js.map\n');
      fs.writeFileSync(
        path.join(chunksDir, 'over-segs.js.map'),
        JSON.stringify({ version: 3, sources: ['s.ts'], names: [], mappings: 'AAAA,'.repeat(1_000_005).slice(0, -1) }),
      );
      // Over source lines > 2M.
      fs.writeFileSync(path.join(chunksDir, 'over-lines.js'), 'console.log("lines");\n//# sourceMappingURL=over-lines.js.map\n');
      fs.writeFileSync(
        path.join(chunksDir, 'over-lines.js.map'),
        JSON.stringify({ version: 3, sources: ['s.ts'], sourcesContent: ['\n'.repeat(2_000_001)], names: [], mappings: 'AAAA' }),
      );
      // Invalid JSON map.
      fs.writeFileSync(path.join(chunksDir, 'bad-json.js'), 'console.log("bad");\n//# sourceMappingURL=bad-json.js.map\n');
      fs.writeFileSync(path.join(chunksDir, 'bad-json.js.map'), '{not json');
    };

    let reqNum = 0;
    const srv = await startMockServer((_req, _body, res) => {
      reqNum++;
      if (reqNum === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Rejected batch 1' }));
      } else {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [] }));
      }
    });

    const warnings: string[] = [];
    const origWarn = console.warn;
    const origLog = console.log;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    console.log = () => {};

    try {
      // failOnError: false -> attempts both batches, warns once with summary, cleans up all maps.
      makeChunks(appDir);
      const wrappedWarn = withMonitorioConfig(
        {},
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: srv.url, failOnError: false },
      );
      await wrappedWarn.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      assert.equal(reqNum, 2, 'batch 2 is still attempted after batch 1 returns 400');
      assert.ok(
        warnings.some((w) => w.includes('50 source maps failed to upload') && w.includes('3 source maps skipped')),
        `expected summary warning with failed and skipped counts, got: ${JSON.stringify(warnings)}`,
      );
      const mapsLeftWarn = fs.readdirSync(path.join(appDir, '.next', 'static', 'chunks')).filter((f) => f.endsWith('.map'));
      assert.equal(mapsLeftWarn.length, 0);

      // failOnError: true -> attempts both batches, then throws.
      reqNum = 0;
      makeChunks(appDir);
      const wrappedFail = withMonitorioConfig(
        {},
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: srv.url, failOnError: true },
      );
      await assert.rejects(
        () => wrappedFail.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir }),
        /50 source maps failed to upload and 3 source maps skipped/,
      );
      assert.equal(reqNum, 2, 'all batches attempted before throwing with failOnError');
      const mapsLeftFail = fs.readdirSync(path.join(appDir, '.next', 'static', 'chunks')).filter((f) => f.endsWith('.map'));
      assert.equal(mapsLeftFail.length, 0);

      // failOnError: true with only a skipped map (invalid JSON) and 1 good map -> throws after uploading good map.
      reqNum = 10; // all 201
      const chunksDir = path.join(appDir, '.next', 'static', 'chunks');
      fs.rmSync(chunksDir, { recursive: true, force: true });
      fs.mkdirSync(chunksDir, { recursive: true });
      fs.writeFileSync(path.join(chunksDir, 'good.js'), 'console.log(1);\n//# sourceMappingURL=good.js.map\n');
      fs.writeFileSync(path.join(chunksDir, 'good.js.map'), JSON.stringify({ version: 3, sources: ['g.ts'], names: [], mappings: 'AAAA' }));
      fs.writeFileSync(path.join(chunksDir, 'broken.js'), 'console.log(2);\n//# sourceMappingURL=broken.js.map\n');
      fs.writeFileSync(path.join(chunksDir, 'broken.js.map'), '{invalid');

      await assert.rejects(
        () => wrappedFail.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir }),
        /1 source map skipped/,
      );
    } finally {
      console.warn = origWarn;
      console.log = origLog;
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('omits basePath from default artifact prefix when assetPrefix is set', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    fs.writeFileSync(path.join(staticChunks, 'app.js'), 'console.log(1);\n//# sourceMappingURL=app.js.map\n');
    fs.writeFileSync(
      path.join(staticChunks, 'app.js.map'),
      JSON.stringify({ version: 3, sources: ['app.ts'], names: [], mappings: 'AAAA' }),
    );

    const uploadedNames: string[] = [];
    const srv = await startMockServer((req, body, res) => {
      for (const p of parseMultipart(body, req.headers['content-type'] || '')) {
        if (p.field === 'name') uploadedNames.push(p.data.toString('utf8'));
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });

    try {
      const wrapped = withMonitorioConfig(
        { basePath: '/docs', assetPrefix: 'https://cdn.example.com' },
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: srv.url, silent: true },
      );
      await wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      assert.deepEqual(uploadedNames, ['~/_next/static/chunks/app.js.map']);

      // Host + path assetPrefix keeps the path and drops the host, still ignoring basePath.
      uploadedNames.length = 0;
      fs.writeFileSync(path.join(staticChunks, 'app.js'), 'console.log(1);\n//# sourceMappingURL=app.js.map\n');
      fs.writeFileSync(
        path.join(staticChunks, 'app.js.map'),
        JSON.stringify({ version: 3, sources: ['app.ts'], names: [], mappings: 'AAAA' }),
      );
      const wrappedPath = withMonitorioConfig(
        { basePath: '/docs', assetPrefix: 'https://cdn.example.com/app' },
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: srv.url, silent: true },
      );
      await wrappedPath.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      assert.deepEqual(uploadedNames, ['~/app/_next/static/chunks/app.js.map']);

      // Relative path assetPrefix also keeps the path and ignores basePath.
      uploadedNames.length = 0;
      fs.writeFileSync(path.join(staticChunks, 'app.js'), 'console.log(1);\n//# sourceMappingURL=app.js.map\n');
      fs.writeFileSync(
        path.join(staticChunks, 'app.js.map'),
        JSON.stringify({ version: 3, sources: ['app.ts'], names: [], mappings: 'AAAA' }),
      );
      const wrappedRel = withMonitorioConfig(
        { basePath: '/docs', assetPrefix: '/app/' },
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: srv.url, silent: true },
      );
      await wrappedRel.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      assert.deepEqual(uploadedNames, ['~/app/_next/static/chunks/app.js.map']);
    } finally {
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('resolves trailing standalone sourceMappingURL past string literals and counts unresolved trailing comments as skipped', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    const aJs = path.join(staticChunks, 'a.js');
    const aMap = path.join(staticChunks, '0zzhash.js.map');
    fs.writeFileSync(
      aJs,
      'var s="\\n//# sourceMappingURL="+u;console.log(s);\n//# sourceMappingURL=0zzhash.js.map\n',
    );
    fs.writeFileSync(aMap, JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' }));

    const uploadedNames: string[] = [];
    const srv = await startMockServer((req, body, res) => {
      for (const p of parseMultipart(body, req.headers['content-type'] || '')) {
        if (p.field === 'name') uploadedNames.push(p.data.toString('utf8'));
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      const wrapped = withMonitorioConfig(
        {},
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: srv.url, failOnError: true, silent: true },
      );
      await wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      assert.deepEqual(uploadedNames, ['~/_next/static/chunks/a.js.map']);
      assert.match(fs.readFileSync(aJs, 'utf8'), /\/\/# debugId=[0-9a-f-]{36}/);
      assert.equal(fs.existsSync(aMap), false);

      // A chunk with a trailing sourceMappingURL whose target is missing counts as skipped.
      uploadedNames.length = 0;
      warnings.length = 0;
      fs.writeFileSync(path.join(staticChunks, 'orphan.js'), 'console.log(2);\n//# sourceMappingURL=missing.js.map\n');
      await assert.rejects(
        () => wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir }),
        /1 source map skipped/,
      );
      assert.ok(warnings.some((w) => w.includes('skipping orphan.js')));
    } finally {
      console.warn = origWarn;
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('strips only the single trailing sourceMappingURL comment and leaves multi-line template literals parseable', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    const jsPath = path.join(staticChunks, 'tpl2.js');
    const mapPath = path.join(staticChunks, 'tpl2.js.map');
    const code = 'globalThis.out=`inline map footer:\n//# sourceMappingURL=data:application/json;base64,e30=`';
    fs.writeFileSync(jsPath, `${code}\n//# sourceMappingURL=tpl2.js.map\n`);
    fs.writeFileSync(mapPath, JSON.stringify({ version: 3, sources: ['tpl2.ts'], names: [], mappings: 'AAAA' }));

    const prevKey = process.env.CRONITOR_API_KEY;
    delete process.env.CRONITOR_API_KEY;
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const wrapped = withMonitorioConfig({}, {});
      await wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      const after = fs.readFileSync(jsPath, 'utf8');
      assert.ok(after.includes(code), 'multi-line template literal preserved intact');
      assert.doesNotMatch(after, /(?:^|\n)\/\/# sourceMappingURL=tpl2\.js\.map/);
      new vm.Script(after);
    } finally {
      console.warn = origWarn;
      if (prevKey !== undefined) process.env.CRONITOR_API_KEY = prevKey;
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('never writes outside <distDir>/static and does not fall back to sibling map when sourceMappingURL escapes static', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const distDir = path.join(appDir, '.next');
    const staticChunks = path.join(distDir, 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });

    const outsideMap = path.join(distDir, 'outside.map');
    const origOutside = JSON.stringify({ version: 3, sources: ['secret.ts'], names: [], mappings: 'AAAA' });
    fs.writeFileSync(outsideMap, origOutside);

    const aJs = path.join(staticChunks, 'a.js');
    const siblingMap = path.join(staticChunks, 'a.js.map');
    fs.writeFileSync(aJs, 'console.log(1);\n//# sourceMappingURL=../../outside.map\n');
    fs.writeFileSync(siblingMap, JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' }));

    const uploadedNames: string[] = [];
    const srv = await startMockServer((req, body, res) => {
      for (const p of parseMultipart(body, req.headers['content-type'] || '')) {
        if (p.field === 'name') uploadedNames.push(p.data.toString('utf8'));
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      const wrapped = withMonitorioConfig(
        {},
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: srv.url, failOnError: true, silent: true },
      );
      await assert.rejects(
        () => wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir }),
        /1 source map skipped/,
      );
      assert.equal(uploadedNames.length, 0, 'escaping chunk must not fall back to sibling map');
      assert.equal(fs.readFileSync(outsideMap, 'utf8'), origOutside, 'outside file must stay byte-identical');
      assert.equal(fs.existsSync(siblingMap), false, 'cleanup removes in-bounds wrapper-enabled map');
      assert.ok(warnings.some((w) => w.includes('skipping a.js')));
    } finally {
      console.warn = origWarn;
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('catches unexpected I/O errors during injection/map preparation, runs cleanup, and respects failOnError', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    const jsPath = path.join(staticChunks, 'ro.js');
    const mapPath = path.join(staticChunks, 'ro.js.map');
    const otherMapPath = path.join(staticChunks, 'extra.js.map');
    fs.writeFileSync(jsPath, 'console.log(1);\n//# sourceMappingURL=ro.js.map\n');
    fs.writeFileSync(mapPath, JSON.stringify({ version: 3, sources: ['ro.ts'], names: [], mappings: 'AAAA' }));
    fs.writeFileSync(otherMapPath, JSON.stringify({ version: 3, sources: ['e.ts'], names: [], mappings: 'AAAA' }));
    // Make JS read-only so injectDebugIds fails with EACCES when writing.
    fs.chmodSync(jsPath, 0o444);

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      const wrapped = withMonitorioConfig(
        {},
        { appKey: APP_KEY, apiKey: API_KEY, dryRun: true, failOnError: false },
      );
      await wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      assert.ok(warnings.length >= 1, 'unexpected I/O error is logged as warning when failOnError is false');
      assert.equal(fs.existsSync(mapPath), false, 'cleanup still deletes map after injection error');
      assert.equal(fs.existsSync(otherMapPath), false, 'cleanup still deletes other maps after injection error');
    } finally {
      fs.chmodSync(jsPath, 0o644);
      console.warn = origWarn;
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('redacts both raw and trimmed whitespace-padded apiKey and ignores non-finite timeoutMs', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const paddedKey = `  ${API_KEY}\n`;
    const trimmedB64 = Buffer.from(`${API_KEY}:`).toString('base64');
    let receivedAuth: string | undefined;
    let statusToSend = 201;

    const srv = await startMockServer((req, _body, res) => {
      receivedAuth = req.headers.authorization;
      if (statusToSend === 401) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end(`bad trimmed=${API_KEY} raw=${paddedKey} b64=${trimmedB64}`);
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end('{"data":[]}');
    });

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    fs.writeFileSync(path.join(staticChunks, 'a.js'), 'console.log(1);\n//# sourceMappingURL=a.js.map\n');
    fs.writeFileSync(
      path.join(staticChunks, 'a.js.map'),
      JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' }),
    );

    try {
      // Infinity timeoutMs falls back to default rather than aborting after 1ms.
      const wrappedOk = withMonitorioConfig(
        {},
        { appKey: APP_KEY, apiKey: paddedKey, apiUrl: srv.url, timeoutMs: Infinity, failOnError: true, silent: true },
      );
      await wrappedOk.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      assert.equal(receivedAuth, `Basic ${trimmedB64}`);

      // Error responses containing either raw or trimmed key forms are redacted.
      statusToSend = 401;
      fs.writeFileSync(path.join(staticChunks, 'b.js'), 'console.log(2);\n//# sourceMappingURL=b.js.map\n');
      fs.writeFileSync(
        path.join(staticChunks, 'b.js.map'),
        JSON.stringify({ version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' }),
      );
      await assert.rejects(
        () => wrappedOk.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir }),
        (err: Error) => {
          assert.equal(err.message.includes(API_KEY), false, 'trimmed API key must not leak');
          assert.equal(err.message.includes(paddedKey), false, 'raw API key must not leak');
          assert.equal(err.message.includes(trimmedB64), false, 'base64 trimmed API key must not leak');
          return true;
        },
      );
    } finally {
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('installs both hooks with a run-once guard when candidate Next.js versions disagree across layouts', async () => {
    const origCwd = process.cwd();
    const origArgv1 = process.argv[1];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-hoisted-'));
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const req = createRequire(path.join(repoRoot, 'package.json'));
    const esbuild = req('esbuild') as typeof import('esbuild');

    let uploadHits = 0;
    const uploadedNames: string[] = [];
    const srv = await startMockServer((reqMsg, body, res) => {
      uploadHits++;
      for (const p of parseMultipart(body, reqMsg.headers['content-type'] || '')) {
        if (p.field === 'name') uploadedNames.push(p.data.toString('utf8'));
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end('{"data":[]}');
    });

    const writeSampleChunk = (appDir: string) => {
      const chunksDir = path.join(appDir, '.next', 'static', 'chunks');
      fs.rmSync(chunksDir, { recursive: true, force: true });
      fs.mkdirSync(chunksDir, { recursive: true });
      const jsPath = path.join(chunksDir, 'app.js');
      const mapPath = path.join(chunksDir, 'app.js.map');
      fs.writeFileSync(jsPath, 'console.log(1);\n//# sourceMappingURL=app.js.map\n');
      fs.writeFileSync(mapPath, JSON.stringify({ version: 3, sources: ['app.ts'], names: [], mappings: 'AAAA' }));
      return { jsPath, mapPath };
    };

    try {
      const monoDir = path.join(tmp, 'mono');
      const hoistedNextDir = path.join(monoDir, 'node_modules', 'next');
      const hoistedModDir = path.join(monoDir, 'node_modules', '@monitorio', 'browser', 'dist');
      const projectDir = path.join(monoDir, 'apps', 'web');
      const projectNextDir = path.join(projectDir, 'node_modules', 'next');
      const localModDir = path.join(projectDir, 'node_modules', '@monitorio', 'browser', 'dist');
      const emptyDir = path.join(tmp, 'empty');

      fs.mkdirSync(hoistedNextDir, { recursive: true });
      fs.mkdirSync(hoistedModDir, { recursive: true });
      fs.mkdirSync(projectNextDir, { recursive: true });
      fs.mkdirSync(localModDir, { recursive: true });
      fs.mkdirSync(emptyDir, { recursive: true });

      fs.writeFileSync(path.join(monoDir, 'package.json'), JSON.stringify({ name: 'mono', private: true }));
      fs.writeFileSync(path.join(hoistedNextDir, 'package.json'), JSON.stringify({ name: 'next', version: '14.2.30' }));
      fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'web', private: true }));
      fs.writeFileSync(path.join(projectNextDir, 'package.json'), JSON.stringify({ name: 'next', version: '16.5.1' }));

      const hoistedEntry = path.join(hoistedModDir, 'nextjs-config.mjs');
      const localEntry = path.join(localModDir, 'nextjs-config.mjs');
      for (const outfile of [hoistedEntry, localEntry]) {
        await esbuild.build({
          entryPoints: [path.join(repoRoot, 'src', 'nextjs-config.ts')],
          bundle: true,
          format: 'esm',
          platform: 'node',
          target: 'node20',
          external: ['node:*'],
          outfile,
          logLevel: 'warning',
        });
      }

      const hoistedMod = (await import(pathToFileURL(hoistedEntry).href)) as {
        withMonitorioConfig: typeof withMonitorioConfig;
      };
      const localMod = (await import(pathToFileURL(localEntry).href)) as {
        withMonitorioConfig: typeof withMonitorioConfig;
      };

      // Layout (a): hoisted Next 14 beside module + project Next 16 in cwd -> both hooks installed, runs once.
      process.argv[1] = path.join(monoDir, 'tools', 'build.mjs');
      process.chdir(projectDir);
      let userRunAfterCalls = 0;
      const layoutA = hoistedMod.withMonitorioConfig(
        {
          compiler: {
            runAfterProductionCompile: async () => {
              userRunAfterCalls++;
            },
          },
        },
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: srv.url, silent: true },
      );
      assert.equal(layoutA.productionBrowserSourceMaps, true);
      assert.equal(typeof layoutA.compiler?.runAfterProductionCompile, 'function');
      assert.equal(typeof layoutA.webpack, 'function');
      assert.deepEqual(layoutA.turbopack, {}, 'turbopack key keeps Next 16 from rejecting the webpack hook');

      const sampleA = writeSampleChunk(projectDir);
      uploadHits = 0;
      uploadedNames.length = 0;
      const wpCfgA = layoutA.webpack!({ plugins: [] }, { dev: false, isServer: false, dir: projectDir });
      const fakeWpA = makeFakeWebpackCompiler(path.join(projectDir, '.next'));
      (wpCfgA.plugins![0] as { apply: (c: typeof fakeWpA.compiler) => void }).apply(fakeWpA.compiler);
      await fakeWpA.emit();
      await layoutA.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir });
      assert.equal(uploadHits, 1, 'layout (a): only the first hook uploads');
      assert.deepEqual(uploadedNames, ['~/_next/static/chunks/app.js.map']);
      assert.equal(userRunAfterCalls, 1, 'user runAfterProductionCompile still executes');
      assert.equal(fs.existsSync(sampleA.mapPath), false);
      assert.match(fs.readFileSync(sampleA.jsPath, 'utf8'), /\/\/# debugId=[0-9a-f-]{36}/);

      const sampleA2 = writeSampleChunk(projectDir);
      uploadHits = 0;
      const wpCfgA2 = layoutA.webpack!({ plugins: [] }, { dev: false, isServer: false, dir: projectDir });
      const fakeWpA2 = makeFakeWebpackCompiler(path.join(projectDir, '.next'));
      (wpCfgA2.plugins![0] as { apply: (c: typeof fakeWpA2.compiler) => void }).apply(fakeWpA2.compiler);
      await fakeWpA2.emit();
      await layoutA.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir });
      assert.equal(uploadHits, 1, 'layout (a): a second build in the same process uploads again');
      assert.equal(fs.existsSync(sampleA2.mapPath), false);

      // Layout (b): cwd root has Next 14 + module-local Next 16 -> both hooks installed, runs once.
      process.chdir(monoDir);
      const layoutB = localMod.withMonitorioConfig(
        {},
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: srv.url, silent: true },
      );
      assert.equal(layoutB.productionBrowserSourceMaps, true);
      assert.equal(typeof layoutB.compiler?.runAfterProductionCompile, 'function');
      assert.equal(typeof layoutB.webpack, 'function');

      const sampleB = writeSampleChunk(projectDir);
      uploadHits = 0;
      uploadedNames.length = 0;
      const wpCfgB = layoutB.webpack!({ plugins: [] }, { dev: false, isServer: false, dir: projectDir });
      const fakeWpB = makeFakeWebpackCompiler(path.join(projectDir, '.next'));
      (wpCfgB.plugins![0] as { apply: (c: typeof fakeWpB.compiler) => void }).apply(fakeWpB.compiler);
      await fakeWpB.emit();
      await layoutB.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir });
      assert.equal(uploadHits, 1, 'layout (b): only the first hook uploads');
      assert.deepEqual(uploadedNames, ['~/_next/static/chunks/app.js.map']);
      assert.equal(fs.existsSync(sampleB.mapPath), false);
      assert.match(fs.readFileSync(sampleB.jsPath, 'utf8'), /\/\/# debugId=[0-9a-f-]{36}/);

      // Non-next argv[1] + empty cwd -> single candidate (hoisted Next 14) picks webpack only.
      process.chdir(emptyDir);
      const fallbackWrapped = hoistedMod.withMonitorioConfig({}, { appKey: APP_KEY, apiKey: API_KEY });
      assert.equal(typeof fallbackWrapped.webpack, 'function');
      assert.equal(fallbackWrapped.compiler, undefined);

      // Next 16 binary in argv[1] is unambiguous even when cwd has Next 14.
      const fakeNext16BinDir = path.join(projectNextDir, 'dist', 'bin');
      fs.mkdirSync(fakeNext16BinDir, { recursive: true });
      const fakeNext16Bin = path.join(fakeNext16BinDir, 'next');
      fs.writeFileSync(fakeNext16Bin, '#!/usr/bin/env node\n');
      process.chdir(monoDir);
      process.argv[1] = fakeNext16Bin;
      const argvWrapped = hoistedMod.withMonitorioConfig({}, { appKey: APP_KEY, apiKey: API_KEY });
      assert.equal(typeof argvWrapped.compiler?.runAfterProductionCompile, 'function');
      assert.equal(argvWrapped.webpack, undefined);
    } finally {
      await srv.close();
      process.argv[1] = origArgv1;
      process.chdir(origCwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('skips an unreadable JS chunk, counts it as skipped, and still processes remaining chunks', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    const writeChunks = () => {
      fs.rmSync(staticChunks, { recursive: true, force: true });
      fs.mkdirSync(staticChunks, { recursive: true });
      for (const name of ['a.js', 'b.js', 'z.js']) {
        fs.writeFileSync(path.join(staticChunks, name), `console.log(${JSON.stringify(name)});\n//# sourceMappingURL=${name}.map\n`);
        fs.writeFileSync(
          path.join(staticChunks, `${name}.map`),
          JSON.stringify({ version: 3, sources: [`${name}.ts`], names: [], mappings: 'AAAA' }),
        );
      }
      fs.chmodSync(path.join(staticChunks, 'b.js'), 0o000);
    };

    const uploadedNames: string[] = [];
    const srv = await startMockServer((req, body, res) => {
      for (const p of parseMultipart(body, req.headers['content-type'] || '')) {
        if (p.field === 'name') uploadedNames.push(p.data.toString('utf8'));
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end('{"data":[]}');
    });

    const warnings: string[] = [];
    const origWarn = console.warn;
    const origLog = console.log;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    console.log = () => {};

    try {
      writeChunks();
      const wrappedWarn = withMonitorioConfig(
        {},
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: srv.url, failOnError: false },
      );
      await wrappedWarn.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      uploadedNames.sort();
      assert.deepEqual(uploadedNames, [
        '~/_next/static/chunks/a.js.map',
        '~/_next/static/chunks/z.js.map',
      ]);
      assert.match(fs.readFileSync(path.join(staticChunks, 'a.js'), 'utf8'), /\/\/# debugId=[0-9a-f-]{36}/);
      assert.match(fs.readFileSync(path.join(staticChunks, 'z.js'), 'utf8'), /\/\/# debugId=[0-9a-f-]{36}/);
      assert.equal(fs.readdirSync(staticChunks).filter((f) => f.endsWith('.map')).length, 0);
      assert.ok(warnings.some((w) => w.includes('skipping b.js')));
      assert.ok(warnings.some((w) => w.includes('1 source map skipped')));

      // failOnError: true uploads readable chunks and then throws for the skipped chunk.
      fs.chmodSync(path.join(staticChunks, 'b.js'), 0o644);
      writeChunks();
      uploadedNames.length = 0;
      const wrappedFail = withMonitorioConfig(
        {},
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: srv.url, failOnError: true },
      );
      await assert.rejects(
        () => wrappedFail.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir }),
        /1 source map skipped/,
      );
      uploadedNames.sort();
      assert.deepEqual(uploadedNames, [
        '~/_next/static/chunks/a.js.map',
        '~/_next/static/chunks/z.js.map',
      ]);
    } finally {
      try {
        fs.chmodSync(path.join(staticChunks, 'b.js'), 0o644);
      } catch {
        // Best-effort permission restore before cleanup.
      }
      console.warn = origWarn;
      console.log = origLog;
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('returns right after debug-ID injection when uploadSourceMaps is false, without upload-limit warnings', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const staticChunks = path.join(appDir, '.next', 'static', 'chunks');
    fs.mkdirSync(staticChunks, { recursive: true });
    const jsPath = path.join(staticChunks, 'nonascii.js');
    const mapPath = path.join(staticChunks, 'nonascii.js.map');
    fs.writeFileSync(jsPath, 'console.log(1);\n//# sourceMappingURL=nonascii.js.map\n');
    // Valid JSON map that fails upload limit validation (non-ASCII character in mappings).
    fs.writeFileSync(mapPath, JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA\u00ff' }));

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      const wrapped = withMonitorioConfig(
        { productionBrowserSourceMaps: true },
        { uploadSourceMaps: false, failOnError: true },
      );
      await wrapped.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      assert.match(fs.readFileSync(jsPath, 'utf8'), /\/\/# debugId=[0-9a-f-]{36}/);
      const mapAfter = JSON.parse(fs.readFileSync(mapPath, 'utf8')) as { debugId?: string };
      assert.match(mapAfter.debugId ?? '', /^[0-9a-f-]{36}$/);
      assert.deepEqual(warnings, [], 'no upload-limit warnings when uploadSourceMaps is false');
    } finally {
      console.warn = origWarn;
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('accepts chunks starting with ".." inside staticDir and trims or falls back apiUrl', async () => {
    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const staticDir = path.join(appDir, '.next', 'static');
    fs.mkdirSync(staticDir, { recursive: true });
    const dotJs = path.join(staticDir, '..foo.js');
    const dotMap = path.join(staticDir, '..foo.js.map');
    fs.writeFileSync(dotJs, 'console.log(1);\n//# sourceMappingURL=..foo.js.map\n');
    fs.writeFileSync(dotMap, JSON.stringify({ version: 3, sources: ['foo.ts'], names: [], mappings: 'AAAA' }));

    const uploadedNames: string[] = [];
    const srv = await startMockServer((req, body, res) => {
      for (const p of parseMultipart(body, req.headers['content-type'] || '')) {
        if (p.field === 'name') uploadedNames.push(p.data.toString('utf8'));
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end('{"data":[]}');
    });

    const origFetch = globalThis.fetch;
    try {
      // Trimmed apiUrl uploads ..foo.js.map cleanly to the local server.
      const wrappedTrimmed = withMonitorioConfig(
        {},
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: `  ${srv.url}/  `, failOnError: true, silent: true },
      );
      await wrappedTrimmed.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      assert.deepEqual(uploadedNames, ['~/_next/static/..foo.js.map']);
      assert.match(fs.readFileSync(dotJs, 'utf8'), /\/\/# debugId=[0-9a-f-]{36}/);

      // Whitespace-only apiUrl falls back to https://monitor.io (captured via mocked fetch).
      fs.writeFileSync(dotJs, 'console.log(2);\n//# sourceMappingURL=..foo.js.map\n');
      fs.writeFileSync(dotMap, JSON.stringify({ version: 3, sources: ['foo.ts'], names: [], mappings: 'AAAA' }));
      const fetchedUrls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        fetchedUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        return new Response('{"data":[]}', { status: 201, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch;

      const wrappedBlank = withMonitorioConfig(
        {},
        { appKey: APP_KEY, apiKey: API_KEY, apiUrl: '   \t\n ', failOnError: true, silent: true },
      );
      await wrappedBlank.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });
      assert.deepEqual(fetchedUrls, [`https://monitor.io/api/error-apps/${APP_KEY}/sourcemaps`]);
    } finally {
      globalThis.fetch = origFetch;
      await srv.close();
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('detects Next version from process.argv[1] when cwd has no next, and refuses to enable maps when version is unknown', () => {
    const origCwd = process.cwd();
    const origArgv1 = process.argv[1];
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-nonext-'));
    const nextApp = createFakeNextApp('16.5.1');
    const fakeNextBinDir = path.join(nextApp, 'node_modules', 'next', 'dist', 'bin');
    fs.mkdirSync(fakeNextBinDir, { recursive: true });
    const fakeNextBin = path.join(fakeNextBinDir, 'next');
    fs.writeFileSync(fakeNextBin, '#!/usr/bin/env node\n');

    process.chdir(emptyDir);
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      // Unknown version (empty cwd, argv[1] not in next): must NOT enable maps or add webpack hook.
      const unknownWarn = withMonitorioConfig({ poweredByHeader: false }, { appKey: APP_KEY, apiKey: API_KEY });
      assert.equal(unknownWarn.productionBrowserSourceMaps, undefined);
      assert.equal(unknownWarn.webpack, undefined);
      assert.equal(unknownWarn.compiler, undefined);
      assert.ok(warnings.some((w) => w.includes('could not detect Next.js version')));

      assert.throws(
        () => withMonitorioConfig({ poweredByHeader: false }, { appKey: APP_KEY, apiKey: API_KEY, failOnError: true }),
        /could not detect Next\.js version/,
      );

      // Running next binary in argv[1] resolves Next 16 even from an unrelated cwd.
      process.argv[1] = fakeNextBin;
      const fromArgv = withMonitorioConfig({ poweredByHeader: false }, { appKey: APP_KEY, apiKey: API_KEY });
      assert.equal(fromArgv.productionBrowserSourceMaps, true);
      assert.equal(typeof fromArgv.compiler?.runAfterProductionCompile, 'function');
      assert.equal(fromArgv.webpack, undefined);
    } finally {
      process.argv[1] = origArgv1;
      console.warn = origWarn;
      process.chdir(origCwd);
      fs.rmSync(emptyDir, { recursive: true, force: true });
      fs.rmSync(nextApp, { recursive: true, force: true });
    }
  });

  it('exports withCronitorConfig as an alias for withMonitorioConfig and resolves MONITORIO_API_KEY with CRONITOR_API_KEY fallback', async () => {
    assert.equal(withCronitorConfig, withMonitorioConfig);

    const origCwd = process.cwd();
    const appDir = createFakeNextApp('16.5.1');
    process.chdir(appDir);

    const authHeaders: Array<string | undefined> = [];
    const userAgents: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      authHeaders.push(req.headers.authorization);
      userAgents.push(req.headers['user-agent']);
      req.resume();
      req.on('end', () => {
        res.statusCode = 200;
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const apiUrl = `http://127.0.0.1:${port}`;

    const prevMonitorio = process.env.MONITORIO_API_KEY;
    const prevCronitor = process.env.CRONITOR_API_KEY;
    const origLog = console.log;
    console.log = () => {};

    const writeSampleBundle = () => {
      const staticDir = path.join(appDir, '.next', 'static', 'chunks');
      fs.rmSync(staticDir, { recursive: true, force: true });
      fs.mkdirSync(staticDir, { recursive: true });
      fs.writeFileSync(path.join(staticDir, 'env.js'), 'console.log("env");\n//# sourceMappingURL=env.js.map\n');
      fs.writeFileSync(
        path.join(staticDir, 'env.js.map'),
        JSON.stringify({ version: 3, sources: ['src/env.ts'], names: [], mappings: 'AAAA' }),
      );
    };

    try {
      // 1. MONITORIO_API_KEY alone
      process.env.MONITORIO_API_KEY = 'monitorio_only_key';
      delete process.env.CRONITOR_API_KEY;
      writeSampleBundle();
      const cfg1 = withMonitorioConfig({}, { appKey: APP_KEY, apiUrl, silent: true });
      await cfg1.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });

      // 2. CRONITOR_API_KEY fallback when MONITORIO_API_KEY is unset
      delete process.env.MONITORIO_API_KEY;
      process.env.CRONITOR_API_KEY = 'cronitor_fallback_key';
      writeSampleBundle();
      const cfg2 = withMonitorioConfig({}, { appKey: APP_KEY, apiUrl, silent: true });
      await cfg2.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });

      // 3. MONITORIO_API_KEY takes precedence over CRONITOR_API_KEY
      process.env.MONITORIO_API_KEY = 'monitorio_preferred_key';
      process.env.CRONITOR_API_KEY = 'cronitor_ignored_key';
      writeSampleBundle();
      const cfg3 = withMonitorioConfig({}, { appKey: APP_KEY, apiUrl, silent: true });
      await cfg3.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });

      // 4. Explicit options.apiKey takes precedence over both
      writeSampleBundle();
      const cfg4 = withMonitorioConfig({}, { appKey: APP_KEY, apiKey: 'explicit_option_key', apiUrl, silent: true });
      await cfg4.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: appDir });

      assert.deepEqual(userAgents, authHeaders.map(() => serverUserAgent()));
      assert.deepEqual(authHeaders, [
        `Basic ${Buffer.from('monitorio_only_key:').toString('base64')}`,
        `Basic ${Buffer.from('cronitor_fallback_key:').toString('base64')}`,
        `Basic ${Buffer.from('monitorio_preferred_key:').toString('base64')}`,
        `Basic ${Buffer.from('explicit_option_key:').toString('base64')}`,
      ]);
    } finally {
      console.log = origLog;
      if (prevMonitorio === undefined) delete process.env.MONITORIO_API_KEY;
      else process.env.MONITORIO_API_KEY = prevMonitorio;
      if (prevCronitor === undefined) delete process.env.CRONITOR_API_KEY;
      else process.env.CRONITOR_API_KEY = prevCronitor;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      process.chdir(origCwd);
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });
});
