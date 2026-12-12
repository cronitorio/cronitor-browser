#!/usr/bin/env node
// End-to-end test of the Next.js integration against a real Next.js
// application.
//
//   node scripts/test-nextjs.mjs --next <major> [options]
//
// What it does, in order:
//   1. builds the SDK and packs it with `npm pack`;
//   2. copies test/nextjs/fixture (plus the overlays of the chosen major) to a
//      scratch directory outside the repository and installs the tarball,
//      `next@<major>` and the matching React there;
//   3. starts a local envelope sink on 127.0.0.1 and points the SDK at it;
//   4. runs `next build` and `next start` (telemetry off, fake ingest key);
//   5. drives every scenario of test/nextjs/scenarios.mjs (plain HTTP for the
//      server ones, Chromium through Playwright for the client ones) and
//      checks the events that reached the sink;
//   6. prints a per-scenario report and exits 1 when a scenario failed.
//
// Options:
//   --next <major>       Next.js major to test (see test/nextjs/matrix.mjs). Required.
//   --work-dir <dir>     Scratch directory (default: a new one under the OS temp dir).
//   --keep               Keep the scratch directory when done (default: remove it).
//   --reuse              Keep the node_modules of an earlier run in --work-dir (saves the install).
//   --only <regexp>      Run only the scenarios whose id matches.
//   --save-envelopes <dir>  Write every envelope the sink received (.envelope + .meta.json).
//   --report <file>      Write the results as JSON.
//   --list               Print the scenario ids of the major and exit.
//
// Nothing here talks to another machine except `npm install` (the registry)
// and nothing is sent to a real Monitor.io host.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { run, startNext, httpRequest } from '../test/nextjs/lib/app.mjs';
import { startSink } from '../test/nextjs/lib/sink.mjs';
import { FEATURES, MATRIX } from '../test/nextjs/matrix.mjs';
import { scenarios as allScenarios, INGEST_KEY, RELEASE } from '../test/nextjs/scenarios.mjs';
import { Checks } from '../test/nextjs/lib/checks.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nextjsDir = path.join(root, 'test', 'nextjs');
const SCENARIO_TIMEOUT_MS = 45_000;
const SOURCEMAP_APP_KEY = 'app_0123456789abcdef';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function findRemainingMaps(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findRemainingMaps(full, out);
    else if (entry.isFile() && entry.name.endsWith('.map')) out.push(full);
  }
  return out;
}

function verifySourceMapUploads({ appDir, sink }) {
  const expectedAuth = `Basic ${Buffer.from(`${INGEST_KEY}:`).toString('base64')}`;
  const uploads = sink.sourcemapUploads;
  if (!uploads || uploads.length === 0) {
    throw new Error('expected at least one source map upload request during next build');
  }

  const staticDir = path.join(appDir, '.next', 'static');
  const uploadedDebugIds = new Set();
  let totalMaps = 0;

  for (const upload of uploads) {
    if (upload.appKey !== SOURCEMAP_APP_KEY) {
      throw new Error(`expected upload appKey ${SOURCEMAP_APP_KEY}, got ${upload.appKey}`);
    }
    if (upload.authorization !== expectedAuth) {
      throw new Error('source map upload Basic Authorization header did not carry the expected API key');
    }
    if (upload.release !== RELEASE) {
      throw new Error(`expected upload release ${RELEASE}, got ${upload.release}`);
    }

    if (upload.parts.some((p) => p.isJs)) {
      throw new Error('expected maps-only upload, but received a JS file part');
    }

    for (const mp of upload.parts) {
      totalMaps++;
      if (!mp.name.startsWith('~/_next/static/') || !mp.name.endsWith('.map')) {
        throw new Error(`uploaded map name must match ~/_next/static/<chunk>.map, got ${mp.name}`);
      }
      const relJs = mp.name.slice('~/_next/static/'.length, -'.map'.length);
      if (!/\.(?:[cm]?js)$/.test(relJs)) {
        throw new Error(`uploaded map name must correspond to a JS chunk, got ${mp.name}`);
      }
      const jsDiskPath = path.join(staticDir, ...relJs.split('/'));
      if (!isInside(jsDiskPath, staticDir) || !fs.existsSync(jsDiskPath) || !fs.statSync(jsDiskPath).isFile()) {
        throw new Error(`uploaded map ${mp.name} does not match a real JS chunk under .next/static (${relJs})`);
      }

      const parsed = JSON.parse(mp.bytes.toString('utf8'));
      if ('sections' in parsed) {
        throw new Error(`uploaded map ${mp.name} still contains sections`);
      }
      const debugId = parsed.debugId || parsed.debug_id;
      if (typeof debugId !== 'string' || !UUID_RE.test(debugId)) {
        throw new Error(`uploaded map ${mp.name} is missing a valid debugId`);
      }

      const jsText = fs.readFileSync(jsDiskPath, 'utf8');
      const debugIdMatch = /(?:^|\n)\/\/#[ \t]*debugId=([0-9a-f-]{36})[ \t]*(?:\r?\n|$)/i.exec(jsText);
      if (!debugIdMatch || debugIdMatch[1].toLowerCase() !== debugId.toLowerCase()) {
        throw new Error(`JS chunk ${relJs} does not carry //# debugId=${debugId}`);
      }
      uploadedDebugIds.add(debugId.toLowerCase());
    }
  }

  if (totalMaps < 1) {
    throw new Error('expected at least one uploaded source map');
  }

  const remainingMaps = findRemainingMaps(staticDir);
  if (remainingMaps.length > 0) {
    throw new Error(`expected no .map files left under .next/static, found ${remainingMaps.length}: ${remainingMaps[0]}`);
  }

  log(`source maps verified: ${totalMaps} map(s) uploaded across ${uploads.length} request(s), 0 .map files left in .next/static`);
  return uploadedDebugIds;
}

function parseArgs(argv) {
  const args = { next: null, workDir: null, keep: false, reuse: false, only: null, saveEnvelopes: null, report: null, list: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === '--next') args.next = value();
    else if (arg === '--work-dir') args.workDir = path.resolve(value());
    else if (arg === '--keep') args.keep = true;
    else if (arg === '--reuse') args.reuse = true;
    else if (arg === '--only') args.only = new RegExp(value());
    else if (arg === '--save-envelopes') args.saveEnvelopes = path.resolve(value());
    else if (arg === '--report') args.report = path.resolve(value());
    else if (arg === '--list') args.list = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!args.next || !MATRIX[args.next]) {
    throw new Error(`--next must be one of: ${Object.keys(MATRIX).join(', ')}`);
  }
  if (args.reuse && !args.workDir) throw new Error('--reuse needs --work-dir');
  return args;
}

const stamp = () => new Date().toISOString().slice(11, 19);
const log = (msg) => console.log(`[${stamp()}] ${msg}`);

async function timed(label, fn) {
  const start = Date.now();
  log(`${label} ...`);
  const result = await fn();
  log(`${label}: done in ${((Date.now() - start) / 1000).toFixed(1)} s`);
  return result;
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Splits the scenarios of a major into the ones to run and the ones it cannot support. */
function selectScenarios(row, only) {
  const selected = [];
  const leftOut = [];
  for (const scenario of allScenarios) {
    const missing = (scenario.requires ?? []).filter((f) => !row.features[f]);
    if (missing.length > 0) leftOut.push({ scenario, missing });
    else if (!only || only.test(scenario.id)) selected.push(scenario);
  }
  return { selected, leftOut };
}

async function prepareApp({ row, workDir, appDir, npmEnv, reuse }) {
  await timed('build the SDK (node scripts/build.mjs)', () =>
    run(process.execPath, [path.join(root, 'scripts', 'build.mjs')], { cwd: root, label: 'SDK build' }),
  );
  const packed = await timed('pack the SDK (npm pack)', async () => {
    const packDir = path.join(workDir, 'pack');
    fs.rmSync(packDir, { recursive: true, force: true });
    fs.mkdirSync(packDir, { recursive: true });
    await run('npm', ['pack', '--pack-destination', packDir], { cwd: root, label: 'npm pack' });
    const tarballs = fs.readdirSync(packDir).filter((f) => f.endsWith('.tgz'));
    if (tarballs.length !== 1) throw new Error(`npm pack left ${tarballs.length} tarballs in ${packDir}`);
    return path.join(packDir, tarballs[0]);
  });

  // A fresh copy of the fixture. With --reuse the installed packages stay; the
  // SDK itself is always installed again. The Next.js build cache (.next) goes
  // in every case: webpack trusts the version number of a package in
  // node_modules, so it would serve the previous build of the SDK.
  const keep = reuse ? ['node_modules'] : [];
  fs.mkdirSync(appDir, { recursive: true });
  for (const entry of fs.readdirSync(appDir)) {
    if (!keep.includes(entry)) fs.rmSync(path.join(appDir, entry), { recursive: true, force: true });
  }
  fs.rmSync(path.join(appDir, 'node_modules', '@monitorio', 'browser'), { recursive: true, force: true });
  fs.cpSync(path.join(nextjsDir, 'fixture'), appDir, { recursive: true });
  for (const overlay of row.overlays) {
    const overlayDir = path.join(nextjsDir, 'overlays', overlay);
    if (fs.readdirSync(overlayDir).some((entry) => /^next\.config\./.test(entry))) {
      for (const existing of fs.readdirSync(appDir)) {
        if (/^next\.config\./.test(existing)) {
          fs.rmSync(path.join(appDir, existing), { force: true });
        }
      }
    }
    fs.cpSync(overlayDir, appDir, { recursive: true });
  }
  const nextConfigs = fs.readdirSync(appDir).filter((entry) => /^next\.config\./.test(entry));
  if (nextConfigs.length !== 1) {
    throw new Error(`expected exactly one next.config.* file in ${appDir}, found: ${nextConfigs.join(', ') || 'none'}`);
  }
  const pkgPath = path.join(appDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.dependencies = {
    '@monitorio/browser': `file:${packed}`,
    next: `^${row.next}`,
    react: `^${row.react}`,
    'react-dom': `^${row.react}`,
  };
  pkg.devDependencies = {
    ...pkg.devDependencies,
    '@types/react': `^${row.typesReact}`,
    '@types/react-dom': `^${row.typesReact}`,
  };
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  await timed(`install next@${row.next} and react@${row.react} in the scratch application`, () =>
    run('npm', ['install', '--no-audit', '--no-fund', '--no-package-lock'], {
      cwd: appDir,
      env: npmEnv,
      label: 'npm install',
    }),
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const row = MATRIX[args.next];
  const { selected, leftOut } = selectScenarios(row, args.only);

  if (args.list) {
    for (const s of selected) console.log(s.id);
    return 0;
  }

  const workDir = args.workDir ?? fs.mkdtempSync(path.join(os.tmpdir(), `monitorio-browser-next${row.next}-`));
  if (isInside(workDir, root)) {
    throw new Error(`--work-dir must be outside the repository (${root}): Next.js would pick up its files`);
  }
  fs.mkdirSync(workDir, { recursive: true });
  const appDir = path.join(workDir, 'app');
  if (args.saveEnvelopes) fs.mkdirSync(args.saveEnvelopes, { recursive: true });

  const startedAt = Date.now();
  let sink;
  let app;
  let browser;
  const results = [];
  let fatal = null;

  try {
    sink = await startSink({ saveDir: args.saveEnvelopes });
    log(`sink listening on ${sink.url}`);

    // The browser bundle gets its configuration at build time (NEXT_PUBLIC_*),
    // the server reads it when it starts. Both point at the sink.
    const appEnv = {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: '1',
      MONITORIO_INGEST_KEY: INGEST_KEY,
      MONITORIO_INGEST_URL: sink.url,
      NEXT_PUBLIC_MONITORIO_INGEST_KEY: INGEST_KEY,
      NEXT_PUBLIC_MONITORIO_INGEST_URL: sink.url,
      NEXT_PUBLIC_RELEASE: RELEASE,
    };
    // `next build` and `next start` choose NODE_ENV themselves, and npm must
    // install the devDependencies of the fixture.
    delete appEnv.NODE_ENV;
    const npmEnv = { ...process.env, NEXT_TELEMETRY_DISABLED: '1' };
    delete npmEnv.NODE_ENV;

    await prepareApp({ row, workDir, appDir, npmEnv, reuse: args.reuse });
    const appRequire = createRequire(path.join(appDir, 'package.json'));
    // Read from disk: not every package exports its package.json.
    const versionOf = (name) =>
      JSON.parse(fs.readFileSync(path.join(appDir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')).version;
    const installed = {
      next: versionOf('next'),
      react: versionOf('react'),
      playwright: versionOf('playwright'),
      sdk: versionOf('@monitorio/browser'),
    };
    log(
      `testing @monitorio/browser ${installed.sdk} with next ${installed.next}, react ${installed.react}, ` +
        `playwright ${installed.playwright}, node ${process.version}`,
    );

    const nextBin = path.join(appDir, 'node_modules', 'next', 'dist', 'bin', 'next');
    const buildLog = await timed('next build', () =>
      run(process.execPath, [nextBin, 'build'], { cwd: appDir, env: appEnv, label: 'next build' }),
    );
    fs.writeFileSync(path.join(workDir, 'next-build.log'), buildLog);

    const uploadedDebugIds = verifySourceMapUploads({ appDir, sink });

    app = await timed('next start', () => startNext({ appDir, env: appEnv }));
    log(`application listening on ${app.baseUrl}`);

    const { chromium } = appRequire('playwright');
    const ctx = {
      major: Number(row.next),
      features: row.features,
      installed,
      baseUrl: app.baseUrl,
      appDir,
      sink,
      uploadedDebugIds,
      httpRequest,
      serverLog: () => app.log,
      browser: async () => (browser ??= await chromium.launch()),
    };

    for (const scenario of selected) {
      const t = new Checks();
      const sid = `${scenario.id}-${Math.random().toString(36).slice(2, 8)}`;
      const started = Date.now();
      const logMark = app.log.length;
      let timer;
      try {
        await Promise.race([
          scenario.run({ ...ctx, sid, t }),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`scenario timed out after ${SCENARIO_TIMEOUT_MS} ms`)),
              SCENARIO_TIMEOUT_MS,
            );
          }),
        ]);
      } catch (err) {
        t.fail(err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n') : String(err));
      } finally {
        clearTimeout(timer);
      }
      const result = {
        id: scenario.id,
        title: scenario.title,
        sid,
        expectedEvents: t.expectedEvents,
        ms: Date.now() - started,
        failures: t.failures,
        notes: t.notes,
        serverLog: app.log.slice(logMark),
      };
      results.push(result);
      console.log(`  ${result.failures.length ? 'FAIL' : 'ok  '} ${scenario.id} (${result.ms} ms)`);
    }

    // Exactly-once check. Every scenario has already seen the events it
    // expects. A duplicate would have been sent while its request was handled,
    // so it is in the sink by the time one more event from each server runtime
    // (sent now) has arrived. The browser scenarios wait for network idle
    // before they close their page for the same reason.
    if (results.length > 0) {
      const drain = `drain-${Math.random().toString(36).slice(2, 8)}`;
      await httpRequest(`${app.baseUrl}/api/node/message?case=${drain}-node`);
      await httpRequest(`${app.baseUrl}/api/edge/message?case=${drain}-edge`);
      await sink.waitFor(`${drain}-node`);
      await sink.waitFor(`${drain}-edge`);
      for (const result of results) {
        if (result.expectedEvents === null) continue;
        const got = sink.matching(result.sid).length;
        if (got !== result.expectedEvents) {
          result.failures.push(
            `expected exactly ${result.expectedEvents} event(s) for this scenario, the sink received ${got}`,
          );
        }
      }
      const preflights = sink.requests.filter((r) => r.method !== 'POST');
      if (preflights.length > 0) {
        log(`note: the sink received ${preflights.length} non-POST request(s) (${preflights[0].method} ${preflights[0].path})`);
      }
    }
  } catch (err) {
    fatal = err;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (app) await app.stop();
    if (sink) await sink.close();
  }

  // ---- report ------------------------------------------------------------
  const failed = results.filter((r) => r.failures.length > 0);
  console.log(`\nNext.js ${row.next}: ${results.length - failed.length} passed, ${failed.length} failed, ` +
    `${leftOut.length} not applicable (${((Date.now() - startedAt) / 1000).toFixed(0)} s)`);
  for (const r of results) {
    console.log(`  ${r.failures.length ? 'FAIL' : 'PASS'}  ${r.id.padEnd(34)} ${r.title}`);
    for (const note of r.notes) console.log(`          note: ${note}`);
  }
  // Scenarios that this major cannot support, grouped by the reason.
  const byReason = new Map();
  for (const { scenario, missing } of leftOut) {
    const reason = missing.map((f) => FEATURES[f]).join('; ');
    byReason.set(reason, [...(byReason.get(reason) ?? []), scenario.id]);
  }
  for (const [reason, ids] of byReason) {
    console.log(`  N/A   ${ids.length} scenario(s) left out on Next.js ${row.next}: ${reason}.`);
    console.log(`          ${ids.join(', ')}`);
  }
  for (const r of failed) {
    console.log(`\nFAIL ${r.id}: ${r.title}`);
    for (const failure of r.failures) console.log(`  - ${failure.split('\n').join('\n    ')}`);
    const serverLog = r.serverLog.trim();
    if (serverLog) {
      console.log(`  server log during this scenario:\n    ${serverLog.split('\n').slice(-30).join('\n    ')}`);
    } else if (app) {
      console.log(`  the server logged nothing during this scenario. Server log tail:\n    ${app.logTail(15).split('\n').join('\n    ')}`);
    }
  }
  if (fatal) {
    console.log(`\nFATAL: ${fatal && fatal.stack ? fatal.stack : fatal}`);
    if (app) console.log(`\nserver log tail:\n${app.logTail(60)}`);
  }

  if (args.report) {
    fs.mkdirSync(path.dirname(args.report), { recursive: true });
    fs.writeFileSync(
      args.report,
      JSON.stringify(
        {
          next: row.next,
          seconds: (Date.now() - startedAt) / 1000,
          fatal: fatal ? String(fatal) : null,
          results: results.map(({ serverLog, ...rest }) => rest),
          notApplicable: leftOut.map(({ scenario, missing }) => ({ id: scenario.id, missing })),
        },
        null,
        2,
      ),
    );
  }

  if (!args.keep && !args.reuse) {
    fs.rmSync(workDir, { recursive: true, force: true });
  } else {
    log(`scratch directory kept: ${workDir}`);
  }

  if (fatal || failed.length > 0) return 1;
  if (results.length === 0) {
    console.log('No scenario ran.');
    return 1;
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(2);
  },
);
