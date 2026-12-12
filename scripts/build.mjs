import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dist = path.join(root, 'dist');
const pkgVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

function siblingExternalPlugin(ext, externalSiblings) {
  return {
    name: 'sibling-external',
    setup(build) {
      if (externalSiblings.includes('index')) {
        build.onResolve({ filter: /^\.\/index(?:\.js)?$/ }, () => ({ path: `./index.${ext}`, external: true }));
      }
      if (externalSiblings.includes('rum')) {
        build.onResolve({ filter: /^\.\/rum(?:\.js)?$/ }, () => ({ path: `./rum.${ext}`, external: true }));
      }
      if (externalSiblings.includes('react')) {
        build.onResolve({ filter: /^\.\/react(?:\.js)?$/ }, () => ({ path: `./react.${ext}`, external: true }));
      }
      if (externalSiblings.includes('debug-ids')) {
        build.onResolve({ filter: /^\.\/debug-ids(?:\.js)?$/ }, () => ({ path: `./debug-ids.${ext}`, external: true }));
      }
    },
  };
}

const entries = [
  { name: 'index', entry: 'src/index.ts', platform: 'browser', external: [], siblings: [] },
  { name: 'rum', entry: 'src/rum.ts', platform: 'browser', external: [], siblings: [] },
  { name: 'react', entry: 'src/react.ts', platform: 'browser', external: ['react'], siblings: ['index'] },
  { name: 'nextjs', entry: 'src/nextjs.ts', platform: 'browser', external: ['react', 'next'], siblings: ['index', 'react'] },
  // A hook is client code. The directive lets a server component import the entry.
  { name: 'nextjs-rum', entry: 'src/nextjs-rum.ts', platform: 'browser', external: ['react'], siblings: ['rum'], banner: "'use client';" },
  { name: 'nextjs-server', entry: 'src/nextjs-server.ts', platform: 'neutral', external: [], siblings: [] },
  { name: 'debug-ids', entry: 'src/debug-ids.ts', platform: 'node', external: ['node:*', 'esbuild'], siblings: [] },
  { name: 'nextjs-config', entry: 'src/nextjs-config.ts', platform: 'node', external: ['node:*', 'next', 'webpack'], siblings: ['debug-ids'] },
];

for (const cfg of entries) {
  const entryPath = path.join(root, cfg.entry);
  for (const [format, ext] of [['esm', 'mjs'], ['cjs', 'cjs']]) {
    await esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      format,
      platform: cfg.platform,
      target: 'es2020',
      sourcemap: false,
      external: cfg.external,
      plugins: [siblingExternalPlugin(ext, cfg.siblings)],
      banner: cfg.banner ? { js: cfg.banner } : undefined,
      outfile: path.join(dist, `${cfg.name}.${ext}`),
      define: {
        __MONITORIO_SDK_VERSION__: JSON.stringify(pkgVersion),
        ...(format === 'cjs' ? { 'import.meta.url': '""' } : {}),
      },
      logLevel: 'warning',
    });
  }
}

// The script-tag build: one minified classic script, served as https://rum.cronitor.io/script.js.
// It keeps the browser support of the script it replaces, so the target is lower than es2020.
await esbuild.build({
  entryPoints: [path.join(root, 'src/rum-script.ts')],
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2017',
  sourcemap: false,
  outfile: path.join(dist, 'script.js'),
  define: {
    __MONITORIO_SDK_VERSION__: JSON.stringify(pkgVersion),
  },
  logLevel: 'warning',
});

execFileSync(path.join(root, 'node_modules/.bin/tsc'), ['--emitDeclarationOnly'], {
  cwd: root,
  stdio: 'inherit',
});

for (const file of fs.readdirSync(dist)) {
  if (!file.endsWith('.d.ts')) continue;
  const content = fs.readFileSync(path.join(dist, file), 'utf8');
  const cjsContent = content
    .replace(/((?:from|import)\s+['"]\.\/[^'"]+?)\.js(['"])/g, '$1.cjs$2')
    .replace(/(import\(\s*['"]\.\/[^'"]+?)\.js(['"]\s*\))/g, '$1.cjs$2');
  fs.writeFileSync(path.join(dist, file.replace(/\.d\.ts$/, '.d.cts')), cjsContent, 'utf8');
}

// Measure full bundled min+gz size for each browser/edge entrypoint (excluding react/next peer deps).
const sizeTargets = [
  ['@monitorio/browser (core)', 'src/index.ts', []],
  ['@monitorio/browser/rum', 'src/rum.ts', []],
  ['@monitorio/browser/react', 'src/react.ts', ['react']],
  ['@monitorio/browser/nextjs', 'src/nextjs.ts', ['react', 'next']],
  ['@monitorio/browser/nextjs/rum', 'src/nextjs-rum.ts', ['react']],
  ['@monitorio/browser/nextjs/server', 'src/nextjs-server.ts', []],
];

console.log('\nBundle sizes (min + gzip):');
{
  const buf = fs.readFileSync(path.join(dist, 'script.js'));
  const gz = zlib.gzipSync(buf, { level: 9 });
  console.log(`  ${'script.js (RUM script tag)'.padEnd(32)} ${(buf.length / 1024).toFixed(2)} KB min / ${(gz.length / 1024).toFixed(2)} KB gz`);
}
for (const [label, entry, ext] of sizeTargets) {
  const res = await esbuild.build({
    entryPoints: [path.join(root, entry)],
    bundle: true,
    minify: true,
    format: 'esm',
    target: 'es2020',
    write: false,
    external: ext,
    define: {
      __MONITORIO_SDK_VERSION__: JSON.stringify(pkgVersion),
    },
  });
  const buf = res.outputFiles[0].contents;
  const gz = zlib.gzipSync(buf, { level: 9 });
  console.log(`  ${label.padEnd(32)} ${(buf.length / 1024).toFixed(2)} KB min / ${(gz.length / 1024).toFixed(2)} KB gz`);
}
