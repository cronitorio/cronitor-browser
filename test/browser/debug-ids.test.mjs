// An application bundle built with esbuild and the debug ID plugin, as the README describes:
// the SDK is bundled and minified with the application, and events name the bundle's debug ID.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { DIST, FIXTURES, primaryException, runInlineScript, topFrame, useBrowser } from './harness.mjs';

const assets = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-browser-assets-'));
const suite = useBrowser({ mounts: { '/assets/': assets, '/dist/': DIST, '/': FIXTURES } });
let debugId;

before(async () => {
  const { monitorioDebugIds } = await import(pathToFileURL(path.join(DIST, 'debug-ids.mjs')).href);
  await esbuild.build({
    entryPoints: [path.join(FIXTURES, 'bundled-entry.js')],
    bundle: true,
    minify: true,
    format: 'iife',
    sourcemap: 'linked',
    outfile: path.join(assets, 'app.js'),
    alias: { '@monitorio/browser': path.join(DIST, 'index.mjs') },
    plugins: [monitorioDebugIds()],
    logLevel: 'warning',
  });
  debugId = JSON.parse(fs.readFileSync(path.join(assets, 'app.js.map'), 'utf8')).debugId;
});

after(() => fs.rmSync(assets, { recursive: true, force: true }));

const openBundled = (t) => suite.open(t, { path: '/bundled.html', ready: () => Boolean(window.bundled) });

test('the plugin writes the same debug ID into the bundle and its source map', () => {
  assert.match(debugId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const bundle = fs.readFileSync(path.join(assets, 'app.js'), 'utf8');
  assert.ok(bundle.includes(`//# debugId=${debugId}`));
  assert.ok(bundle.trimEnd().endsWith('//# sourceMappingURL=app.js.map') || bundle.includes('//# sourceMappingURL=app.js.map'));
});

test('an event from the bundle names the bundle and its debug ID in debug_meta', async (t) => {
  const ctx = await openBundled(t);
  await ctx.init();

  await runInlineScript(ctx.page, `bundled.failInBundle('thrown in the bundle')`);
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(primaryException(event).value, 'thrown in the bundle');
  assert.equal(topFrame(event).filename, `${ctx.site.url}/assets/app.js`);
  assert.deepEqual(event.debug_meta, {
    images: [{ type: 'sourcemap', code_file: `${ctx.site.url}/assets/app.js`, debug_id: debugId }],
  });
});

test('an event with no frame in a registered file has no debug_meta', async (t) => {
  const ctx = await openBundled(t);
  await ctx.init();

  await runInlineScript(ctx.page, `app.throwError('thrown outside the bundle')`);
  await ctx.sink.waitForEvents(1);
  const [event] = await ctx.settle();

  assert.equal(primaryException(event).value, 'thrown outside the bundle');
  assert.equal('debug_meta' in event, false);
});

test('the minified SDK still strips its own wrapper frames', async (t) => {
  const ctx = await openBundled(t);
  await ctx.init();

  await ctx.page.evaluate(() => window.bundled.failLater('thrown in a bundled timer'));
  await ctx.sink.waitForEvents(1);
  const events = await ctx.settle();

  assert.equal(events.length, 1);
  const exception = primaryException(events[0]);
  assert.equal(exception.mechanism.type, 'auto.browser.browserapierrors.setTimeout');
  const names = exception.stacktrace.frames.map((frame) => frame.function);
  // The timer callback and the function it calls. A third frame would be the SDK's wrapper.
  assert.equal(names.length, 2, names.join(', '));
  assert.equal(names.some((name) => name.includes('__monitorio_')), false);
});
