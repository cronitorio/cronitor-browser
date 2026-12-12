// The package as npm would publish it: pack the tarball from a copy of the checkout that has no
// dist/, install it into empty projects outside the repository, load every export with require
// and import in plain Node, and typecheck a strict TypeScript consumer of every export under
// node16 and bundler resolution.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const KEY = '0'.repeat(32);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-browser-package-'));
// `bare` holds the tarball only. `full` adds the optional peer (react) and what a TypeScript
// consumer has, linked from this repository's node_modules so that nothing is downloaded.
const bare = path.join(work, 'bare');
const full = path.join(work, 'full');
// What `npm publish` starts from on a release machine: the files of the repository, no build.
const checkout = path.join(work, 'checkout');
const NOT_IN_A_CHECKOUT = new Set(['node_modules', 'dist', '.git', '.test-dist']);
let packed;

const EXPORTS = {
  '@monitorio/browser': [
    'init', 'captureException', 'captureMessage', 'setUser', 'setTag', 'setTags', 'setContext', 'setExtra',
    'setExtras', 'addBreadcrumb', 'withScope', 'flush', 'close', 'lastEventId', 'parseStack', 'Scope',
    'MonitorioClient',
  ],
  '@monitorio/browser/rum': ['load', 'config', 'track', 'captureError'],
  '@monitorio/browser/react': [
    'init', 'ErrorBoundary', 'withErrorBoundary', 'reactErrorHandler', 'captureException', 'captureMessage',
    'setUser', 'setTag', 'setTags', 'setContext', 'setExtra', 'setExtras', 'addBreadcrumb', 'withScope', 'flush',
    'close', 'lastEventId',
  ],
  '@monitorio/browser/nextjs': [
    'init', 'onRouterTransitionStart', 'ErrorBoundary', 'withErrorBoundary', 'reactErrorHandler',
    'captureException', 'captureMessage', 'setUser', 'setTag', 'setTags', 'setContext', 'setExtra', 'setExtras',
    'addBreadcrumb', 'withScope', 'flush', 'close', 'lastEventId',
  ],
  '@monitorio/browser/nextjs/rum': ['useMonitorio', 'useCronitor'],
  '@monitorio/browser/nextjs/server': [
    'init', 'onRequestError', 'captureException', 'captureMessage', 'setUser', 'setTag', 'setTags', 'setContext',
    'setExtra', 'setExtras', 'addBreadcrumb', 'withScope', 'flush', 'close', 'lastEventId',
  ],
  '@monitorio/browser/nextjs/config': ['withMonitorioConfig', 'withCronitorConfig'],
  '@monitorio/browser/debug-ids': ['injectDebugIds', 'injectNextDebugIds', 'monitorioDebugIds', 'generateDebugId'],
};
const NEEDS_REACT = ['@monitorio/browser/react', '@monitorio/browser/nextjs', '@monitorio/browser/nextjs/rum'];

// Prints `{ exportName: typeof value }` for one specifier. There is no `window` in Node.
const PROBE_CJS = `
if (typeof window !== 'undefined') throw new Error('expected plain Node');
const mod = require(process.argv[2]);
process.stdout.write(JSON.stringify(Object.fromEntries(Object.keys(mod).sort().map((k) => [k, typeof mod[k]]))));
`;
const PROBE_ESM = `
if (typeof window !== 'undefined') throw new Error('expected plain Node');
const mod = await import(process.argv[2]);
process.stdout.write(JSON.stringify(Object.fromEntries(Object.keys(mod).sort().map((k) => [k, typeof mod[k]]))));
`;

function run(command, args, cwd) {
  return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function node(cwd, script, ...args) {
  return run(process.execPath, [script, ...args], cwd);
}

function probe(cwd, kind, specifier) {
  return JSON.parse(node(cwd, kind === 'require' ? 'probe.cjs' : 'probe.mjs', specifier));
}

function makeConsumer(dir, tarball) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'consumer', version: '1.0.0', private: true }));
  // --offline: the package has no dependency to fetch. If it ever gets one, this fails.
  run(NPM, ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', tarball], dir);
  fs.writeFileSync(path.join(dir, 'probe.cjs'), PROBE_CJS);
  fs.writeFileSync(path.join(dir, 'probe.mjs'), PROBE_ESM);
}

function link(dir, name) {
  const target = path.join(ROOT, 'node_modules', name);
  assert.ok(fs.existsSync(target), `${name} is installed in the repository`);
  const destination = path.join(dir, 'node_modules', name);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.symlinkSync(target, destination, 'dir');
}

before(() => {
  fs.cpSync(ROOT, checkout, {
    recursive: true,
    filter: (source) => !NOT_IN_A_CHECKOUT.has(path.relative(ROOT, source).split(path.sep)[0]),
  });
  // The build tools come from the repository, as after `npm ci`.
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(checkout, 'node_modules'), 'dir');
  assert.equal(fs.existsSync(path.join(checkout, 'dist')), false, 'the copy starts without dist/');

  // `npm pack` runs the same `prepack` script as `npm publish`. It has to build dist/.
  // The build prints its report first. The answer of npm is the JSON array after it.
  const output = run(NPM, ['pack', '--json', '--pack-destination', work], checkout);
  [packed] = JSON.parse(output.slice(output.lastIndexOf('\n[\n') + 1));
  assert.ok(fs.existsSync(path.join(checkout, 'dist', 'index.mjs')), 'prepack built dist/');
  const tarball = path.join(work, packed.filename);

  makeConsumer(bare, tarball);
  makeConsumer(full, tarball);
  for (const name of ['react', 'react-dom', 'esbuild', '@types/react', '@types/node']) link(full, name);
});

after(() => fs.rmSync(work, { recursive: true, force: true }));

test('the tarball holds dist, README, LICENSE and package.json, and nothing else', () => {
  assert.equal(packed.name, PKG.name);
  assert.equal(packed.version, PKG.version);
  const files = packed.files.map((file) => file.path).sort();

  const unexpected = files.filter(
    (file) => !/^(?:package\.json|README\.md|LICENSE|dist\/[\w-]+\.(?:mjs|cjs|d\.ts|d\.cts)|dist\/script\.js)$/.test(file),
  );
  assert.deepEqual(unexpected, []);
  // The script-tag build, the file that rum.cronitor.io/script.js serves.
  assert.ok(files.includes('dist/script.js'), 'dist/script.js');
  for (const required of ['package.json', 'README.md', 'LICENSE']) assert.ok(files.includes(required), required);

  // Every declaration exists for both module systems.
  const declarations = files.filter((file) => file.endsWith('.d.ts'));
  assert.ok(declarations.length > 0);
  for (const file of declarations) assert.ok(files.includes(file.replace(/\.d\.ts$/, '.d.cts')), `${file} has a .d.cts`);
  assert.ok(packed.unpackedSize < 1024 * 1024, `unpacked size ${packed.unpackedSize}`);
});

test('every path that package.json points to is in the tarball', () => {
  const files = new Set(packed.files.map((file) => `./${file.path}`));
  const targets = [PKG.main, PKG.module, PKG.types];
  assert.deepEqual(Object.keys(PKG.exports), ['.', './rum', './react', './nextjs', './nextjs/rum', './nextjs/server', './nextjs/config', './debug-ids', './package.json']);
  // Tools read the manifest of a package: a bundler for `sideEffects`, a script for the version.
  assert.equal(PKG.exports['./package.json'], './package.json');
  for (const [subpath, conditions] of Object.entries(PKG.exports)) {
    if (subpath === './package.json') continue;
    assert.deepEqual(Object.keys(conditions), ['import', 'require'], subpath);
    for (const [condition, entry] of Object.entries(conditions)) {
      // TypeScript takes the first condition that matches, so `types` must come first.
      assert.deepEqual(Object.keys(entry), ['types', 'default'], `${subpath} ${condition}`);
      assert.match(entry.default, condition === 'import' ? /\.mjs$/ : /\.cjs$/);
      assert.match(entry.types, condition === 'import' ? /\.d\.ts$/ : /\.d\.cts$/);
      targets.push(entry.types, entry.default);
    }
  }
  for (const target of targets) assert.ok(files.has(target), `${target} is packed`);
});

test('package.json names the source repository, so that the npm page links to it', () => {
  assert.deepEqual(PKG.repository, { type: 'git', url: 'git+https://github.com/monitor-io/monitorio-browser.git' });
  assert.equal(PKG.bugs?.url, 'https://github.com/monitor-io/monitorio-browser/issues');
  assert.equal(PKG.homepage, 'https://monitor.io');
});

test('@monitorio/browser/package.json can be loaded by a consumer', () => {
  const script = "process.stdout.write(require('@monitorio/browser/package.json').version)";
  assert.equal(run(process.execPath, ['-e', script], bare), PKG.version);
  const viaImport =
    "import { createRequire } from 'node:module';" +
    "process.stdout.write(createRequire(import.meta.url).resolve('@monitorio/browser/package.json'))";
  assert.match(run(process.execPath, ['--input-type=module', '-e', viaImport], bare), /@monitorio[/\\]browser[/\\]package\.json$/);
});

test('installing the tarball brings in no other package', () => {
  const installed = fs.readdirSync(path.join(bare, 'node_modules')).filter((name) => !name.startsWith('.'));
  assert.deepEqual(installed, ['@monitorio']);
  assert.deepEqual(fs.readdirSync(path.join(bare, 'node_modules', '@monitorio')), ['browser']);
  const manifest = JSON.parse(fs.readFileSync(path.join(bare, 'node_modules/@monitorio/browser/package.json'), 'utf8'));
  assert.equal(manifest.dependencies, undefined);
  assert.deepEqual(manifest.peerDependenciesMeta, { next: { optional: true }, react: { optional: true } });
});

for (const [specifier, names] of Object.entries(EXPORTS)) {
  const needsReact = NEEDS_REACT.includes(specifier);

  test(`${specifier} loads with require and with import in plain Node`, () => {
    const viaRequire = probe(full, 'require', specifier);
    const viaImport = probe(full, 'import', specifier);

    assert.deepEqual(Object.keys(viaImport), Object.keys(viaRequire), 'both builds export the same names');
    for (const name of names) {
      assert.equal(viaRequire[name], 'function', `require: ${name}`);
      assert.equal(viaImport[name], 'function', `import: ${name}`);
    }
  });

  if (needsReact) {
    test(`${specifier} needs the optional peer react and says so when it is missing`, () => {
      for (const kind of ['require', 'import']) {
        assert.throws(
          () => probe(bare, kind, specifier),
          (error) => /Cannot find (?:module|package) 'react'/.test(String(error.stderr)),
          kind,
        );
      }
    });
  } else {
    test(`${specifier} loads without react or next installed`, () => {
      assert.deepEqual(Object.keys(probe(bare, 'require', specifier)), Object.keys(probe(bare, 'import', specifier)));
    });
  }
}

test('nextjs/config detects next installed beside the package in both ESM and CJS regardless of cwd', () => {
  const beside = path.join(work, 'beside-next');
  const unrelatedCwd = path.join(work, 'unrelated-cwd');
  fs.mkdirSync(path.join(beside, 'node_modules', 'next'), { recursive: true });
  fs.mkdirSync(unrelatedCwd, { recursive: true });
  fs.cpSync(
    path.join(bare, 'node_modules', '@monitorio', 'browser'),
    path.join(beside, 'node_modules', '@monitorio', 'browser'),
    { recursive: true },
  );
  fs.writeFileSync(
    path.join(beside, 'node_modules', 'next', 'package.json'),
    JSON.stringify({ name: 'next', version: '16.5.1' }),
  );

  const esmEntry = path.join(beside, 'node_modules', '@monitorio', 'browser', 'dist', 'nextjs-config.mjs');
  const cjsEntry = path.join(beside, 'node_modules', '@monitorio', 'browser', 'dist', 'nextjs-config.cjs');

  const esmOut = JSON.parse(
    run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { withMonitorioConfig } from ${JSON.stringify(esmEntry)};` +
          `const cfg = withMonitorioConfig({ poweredByHeader: false });` +
          `process.stdout.write(JSON.stringify({ maps: cfg.productionBrowserSourceMaps, hasHook: typeof cfg.compiler?.runAfterProductionCompile === 'function', hasWebpack: typeof cfg.webpack === 'function' }));`,
      ],
      unrelatedCwd,
    ),
  );
  assert.deepEqual(esmOut, { maps: true, hasHook: true, hasWebpack: false });

  const cjsOut = JSON.parse(
    run(
      process.execPath,
      [
        '-e',
        `const { withMonitorioConfig } = require(${JSON.stringify(cjsEntry)});` +
          `const cfg = withMonitorioConfig({ poweredByHeader: false });` +
          `process.stdout.write(JSON.stringify({ maps: cfg.productionBrowserSourceMaps, hasHook: typeof cfg.compiler?.runAfterProductionCompile === 'function', hasWebpack: typeof cfg.webpack === 'function' }));`,
      ],
      unrelatedCwd,
    ),
  );
  assert.deepEqual(cjsOut, { maps: true, hasHook: true, hasWebpack: false });
});

test('the require and import builds share one client', () => {
  fs.writeFileSync(
    path.join(bare, 'dual.mjs'),
    `
    import { createRequire } from 'node:module';
    const cjs = createRequire(import.meta.url)('@monitorio/browser');
    const esm = await import('@monitorio/browser');
    const sent = [];
    cjs.init({ ingestKey: '${KEY}', transport: (request) => { sent.push(request.event.message); return { status: 200 }; } });
    const id = esm.captureMessage('sent through the other build');
    await esm.flush();
    process.stdout.write(JSON.stringify({ id, sent }));
    `,
  );
  const result = JSON.parse(node(bare, 'dual.mjs'));

  assert.match(result.id, /^[0-9a-f]{32}$/);
  assert.deepEqual(result.sent, ['sent through the other build']);
});

test('init and capture work in plain Node without touching globals, and ErrorBoundary renders on the server', () => {
  fs.writeFileSync(
    path.join(full, 'ssr.mjs'),
    `
    import * as React from 'react';
    import { renderToString } from 'react-dom/server';
    import * as Monitorio from '@monitorio/browser/react';

    const globalsBefore = [globalThis.fetch, globalThis.setTimeout, console.error];
    const sent = [];
    Monitorio.init({
      ingestKey: '${KEY}',
      ingestUrl: 'http://127.0.0.1:9',
      transport: (request) => { sent.push(JSON.parse(request.body.split('\\n')[2])); return { status: 200 }; },
    });
    const html = renderToString(
      React.createElement(
        Monitorio.ErrorBoundary,
        { fallback: React.createElement('p', null, 'fallback') },
        React.createElement('main', null, 'server rendered'),
      ),
    );
    const id = Monitorio.captureException(new Error('captured on the server'));
    await Monitorio.flush();
    const globalsAfter = [globalThis.fetch, globalThis.setTimeout, console.error];
    process.stdout.write(JSON.stringify({
      html,
      id,
      events: sent,
      untouched: globalsBefore.every((value, i) => value === globalsAfter[i]),
      reactVersion: React.version,
    }));
    `,
  );
  const result = JSON.parse(node(full, 'ssr.mjs'));

  assert.equal(result.html, '<main>server rendered</main>');
  assert.equal(result.untouched, true);
  assert.equal(result.events.length, 1);
  const [event] = result.events;
  assert.equal(event.event_id, result.id);
  assert.equal(event.platform, 'javascript');
  assert.equal(event.exception.values[0].value, 'captured on the server');
  assert.deepEqual(event.contexts.react, { version: result.reactVersion });
  assert.equal(event.request?.url, undefined, 'there is no page URL on the server');
});

const COMPILER_OPTIONS = {
  target: 'es2022',
  lib: ['es2022', 'dom'],
  strict: true,
  noEmit: true,
  noUnusedLocals: true,
  // Also check the declaration files of the package itself.
  skipLibCheck: false,
  types: ['node'],
};

function typecheck(project, compilerOptions, sources) {
  const dir = path.join(full, project);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(sources)) fs.writeFileSync(path.join(dir, name), text);
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { ...COMPILER_OPTIONS, ...compilerOptions }, include: ['./*'] }),
  );
  const tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  try {
    return run(process.execPath, [tsc, '-p', dir, '--listFiles'], full);
  } catch (error) {
    // Without the file listing that --listFiles prints after the diagnostics.
    const diagnostics = String(error.stdout).split('\n').filter((line) => !/^(?:\/|[A-Za-z]:\\)\S*$/.test(line));
    throw new Error(`tsc failed for ${project}:\n${diagnostics.join('\n')}${error.stderr}`);
  }
}

function consumerSources(extension) {
  const dir = path.join(HERE, 'consumer');
  const out = {};
  for (const file of fs.readdirSync(dir)) {
    out[file.replace(/\.ts$/, extension)] = fs.readFileSync(path.join(dir, file), 'utf8');
  }
  assert.deepEqual(Object.keys(out).length, Object.keys(EXPORTS).length, 'one consumer file per export');
  return out;
}

function declarationsUsed(listing) {
  return listing
    .split('\n')
    .filter((line) => line.includes(`${path.sep}node_modules${path.sep}@monitorio${path.sep}browser${path.sep}dist${path.sep}`))
    .map((line) => path.basename(line.trim()));
}

const ENTRY_DECLARATIONS = ['index', 'rum', 'react', 'nextjs', 'nextjs-rum', 'nextjs-server', 'nextjs-config', 'debug-ids'];

test('a strict TypeScript ES module consumer typechecks under moduleResolution node16', () => {
  const used = declarationsUsed(typecheck('ts-node16-esm', { module: 'node16', moduleResolution: 'node16' }, consumerSources('.mts')));

  for (const entry of ENTRY_DECLARATIONS) assert.ok(used.includes(`${entry}.d.ts`), `${entry}.d.ts`);
  assert.deepEqual(used.filter((file) => file.endsWith('.d.cts')), [], 'only the import declarations are read');
});

test('a strict TypeScript CommonJS consumer typechecks under moduleResolution node16', () => {
  const used = declarationsUsed(typecheck('ts-node16-cjs', { module: 'node16', moduleResolution: 'node16' }, consumerSources('.cts')));

  for (const entry of ENTRY_DECLARATIONS) assert.ok(used.includes(`${entry}.d.cts`), `${entry}.d.cts`);
  assert.deepEqual(used.filter((file) => file.endsWith('.d.ts')), [], 'only the require declarations are read');
});

test('a strict TypeScript consumer typechecks under moduleResolution bundler', () => {
  const used = declarationsUsed(typecheck('ts-bundler', { module: 'esnext', moduleResolution: 'bundler' }, consumerSources('.ts')));

  for (const entry of ENTRY_DECLARATIONS) assert.ok(used.includes(`${entry}.d.ts`), `${entry}.d.ts`);
});
