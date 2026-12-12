import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { injectDebugIds } from '../src/debug-ids';
import { attachDebugMeta, resetDebugIdCache } from '../src/debug-ids-runtime';
import type { MonitorioEvent } from '../src/types';

describe('debug IDs', () => {
  it('injects deterministic debug IDs idempotently and shifts source map lines', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-debug-id-'));
    try {
      const jsFile = path.join(tmp, 'app.js');
      const originalJs = 'var ref=globalThis._monitorioDebugIds;function boom(){throw new Error("x")}\n//# sourceMappingURL=hashed-abc.js.map\n';
      const originalMap = {
        version: 3,
        file: 'app.js',
        sources: ['src/app.ts'],
        names: ['boom'],
        mappings: 'AAAA,SAASA',
      };
      const hashedMapFile = path.join(tmp, 'hashed-abc.js.map');
      fs.writeFileSync(jsFile, originalJs, 'utf8');
      fs.writeFileSync(hashedMapFile, JSON.stringify(originalMap), 'utf8');

      const first = injectDebugIds({ dir: tmp });
      assert.equal(first.length, 1);
      assert.equal(first[0].injected, true);
      assert.equal(first[0].mapFile, hashedMapFile);
      assert.match(first[0].debugId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

      const afterFirstJs = fs.readFileSync(jsFile, 'utf8');
      const afterFirstMap = JSON.parse(fs.readFileSync(hashedMapFile, 'utf8'));
      assert.ok(afterFirstJs.includes('_monitorioDebugIds'));
      assert.ok(afterFirstJs.indexOf('_monitorioDebugIds') < afterFirstJs.indexOf('function boom'));
      assert.ok(afterFirstJs.includes(`//# debugId=${first[0].debugId}`));
      assert.equal(afterFirstMap.debugId, first[0].debugId);
      assert.equal(afterFirstMap.debug_id, first[0].debugId);
      assert.equal(afterFirstMap.mappings, ';AAAA,SAASA');

      // Re-running must be idempotent: no double injection, same debug ID, identical file contents.
      const second = injectDebugIds({ dir: tmp });
      assert.equal(second.length, 1);
      assert.equal(second[0].injected, false);
      assert.equal(second[0].debugId, first[0].debugId);
      assert.equal(fs.readFileSync(jsFile, 'utf8'), afterFirstJs);
      assert.deepEqual(JSON.parse(fs.readFileSync(hashedMapFile, 'utf8')), afterFirstMap);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves "use strict" prologues, hashbangs, and shifts sectioned source maps', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-debug-id-strict-'));
    try {
      const strictFile = path.join(tmp, 'strict.js');
      const cliFile = path.join(tmp, 'cli.cjs');
      fs.writeFileSync(strictFile, '"use strict";\nexport const x = 1;\n//# sourceMappingURL=strict.js.map\n', 'utf8');
      fs.writeFileSync(
        strictFile + '.map',
        JSON.stringify({
          version: 3,
          sections: [
            { offset: { line: 0, column: 0 }, map: { version: 3, sources: ['a.js'], mappings: 'AAAA' } },
            { offset: { line: 1, column: 0 }, map: { version: 3, sources: ['b.js'], mappings: 'AAAA' } },
          ],
        }),
        'utf8',
      );
      fs.writeFileSync(cliFile, '#!/usr/bin/env node\n"use strict";\nconsole.log("ok");\n', 'utf8');
      fs.writeFileSync(cliFile + '.map', JSON.stringify({ version: 3, sources: [], mappings: 'AAAA;CCCC;EEEE' }), 'utf8');

      const results = injectDebugIds({ files: [strictFile, cliFile] });
      assert.equal(results.length, 2);

      const strictOut = fs.readFileSync(strictFile, 'utf8');
      assert.ok(strictOut.startsWith('"use strict";!function()'));
      assert.ok(strictOut.indexOf('_monitorioDebugIds') < strictOut.indexOf('export const x'));
      assert.ok(strictOut.indexOf('//# sourceMappingURL=') < strictOut.indexOf('//# debugId='));
      const strictMap = JSON.parse(fs.readFileSync(strictFile + '.map', 'utf8'));
      assert.equal(strictMap.sections[0].offset.line, 1);
      assert.equal(strictMap.sections[1].offset.line, 2);

      const cliOut = fs.readFileSync(cliFile, 'utf8');
      assert.ok(cliOut.startsWith('#!/usr/bin/env node\n"use strict";!function()'));
      assert.ok(cliOut.indexOf('_monitorioDebugIds') < cliOut.indexOf('console.log'));
      assert.ok(cliOut.includes(`//# debugId=${results[1].debugId}`));
      const cliMap = JSON.parse(fs.readFileSync(cliFile + '.map', 'utf8'));
      assert.equal(cliMap.mappings, 'AAAA;;CCCC;EEEE');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('injects into a file that only names a debugId comment inside a string', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-debug-id-'));
    try {
      const jsFile = path.join(tmp, 'docs.js');
      const inString = '00000000-0000-4000-8000-000000000000';
      fs.writeFileSync(
        jsFile,
        `var hint = "add //# debugId=${inString} to your file";\nconsole.log(hint);\n//# sourceMappingURL=docs.js.map\n`,
      );
      fs.writeFileSync(`${jsFile}.map`, JSON.stringify({ version: 3, sources: ['docs.ts'], names: [], mappings: 'AAAA' }));

      const [first] = injectDebugIds({ dir: tmp });
      assert.equal(first.injected, true);
      assert.notEqual(first.debugId, inString);
      const injected = fs.readFileSync(jsFile, 'utf8');
      assert.ok(injected.includes('_monitorioDebugIds'));
      assert.ok(injected.endsWith(`//# debugId=${first.debugId}\n`));
      assert.equal(JSON.parse(fs.readFileSync(`${jsFile}.map`, 'utf8')).debug_id, first.debugId);

      // The comment on a line of its own is what marks the file: the second run changes nothing.
      const [second] = injectDebugIds({ dir: tmp });
      assert.deepEqual({ injected: second.injected, debugId: second.debugId }, { injected: false, debugId: first.debugId });
      assert.equal(fs.readFileSync(jsFile, 'utf8'), injected);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('warns about what it could not inject, one line for each reason', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-debug-id-'));
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      const map = JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' });
      const write = (name: string, content: string) => fs.writeFileSync(path.join(tmp, name), content);
      write('good.js', 'console.log(1);\n//# sourceMappingURL=good.js.map\n');
      write('good.js.map', map);
      write('no-map-1.js', 'console.log(1);\n');
      write('no-map-2.js', 'console.log(2);\n');
      write('inline.js', `console.log(3);\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(map).toString('base64')}\n`);
      write('bad-map.js', 'console.log(4);\n//# sourceMappingURL=bad-map.js.map\n');
      write('bad-map.js.map', '{not json');

      const results = injectDebugIds({ dir: tmp, files: [path.join(tmp, 'missing.js')] });
      assert.deepEqual(results.map((r) => path.basename(r.file)), ['good.js']);
      warnings.sort();
      assert.equal(warnings.length, 3);
      assert.deepEqual(warnings.slice(0, 2), [
        `[monitorio-browser] injectDebugIds: 1 file got no debug ID (its source map is not valid JSON): ${path.join(tmp, 'bad-map.js')}`,
        `[monitorio-browser] injectDebugIds: 1 file got no debug ID (the file does not exist): ${path.join(tmp, 'missing.js')}`,
      ]);
      // The first of the three files is the one the directory lists first.
      assert.match(
        warnings[2],
        /^\[monitorio-browser\] injectDebugIds: 3 files got no debug ID \(no source map file next to it\): .*[/\\](?:inline|no-map-1|no-map-2)\.js and 2 more$/,
      );

      warnings.length = 0;
      assert.deepEqual(injectDebugIds({ dir: path.join(tmp, 'nowhere') }), []);
      assert.deepEqual(warnings, [`[monitorio-browser] injectDebugIds: the directory ${path.join(tmp, 'nowhere')} does not exist.`]);

      // Nothing to say when everything worked.
      warnings.length = 0;
      injectDebugIds({ files: [path.join(tmp, 'good.js')] });
      assert.deepEqual(warnings, []);
    } finally {
      console.warn = realWarn;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolves the trailing standalone sourceMappingURL comment even when earlier code contains one in a string', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-debug-id-trail-'));
    try {
      const jsFile = path.join(tmp, 'chunk.js');
      const mapFile = path.join(tmp, '0zzhash.js.map');
      fs.writeFileSync(
        jsFile,
        'var s="\\n//# sourceMappingURL="+u;console.log(s);\n//# sourceMappingURL=0zzhash.js.map\n',
        'utf8',
      );
      fs.writeFileSync(
        mapFile,
        JSON.stringify({ version: 3, sources: ['src/chunk.ts'], names: [], mappings: 'AAAA' }),
        'utf8',
      );

      const results = injectDebugIds({ files: [jsFile] });
      assert.equal(results.length, 1);
      assert.equal(results[0].mapFile, mapFile);
      assert.equal(results[0].injected, true);
      const afterJs = fs.readFileSync(jsFile, 'utf8');
      assert.ok(afterJs.includes(`//# debugId=${results[0].debugId}`));
      const afterMap = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
      assert.equal(afterMap.debugId, results[0].debugId);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses to follow sourceMappingURL outside rootDir and never mutates outside files', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-debug-id-root-'));
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      const staticDir = path.join(tmp, 'static');
      const chunksDir = path.join(staticDir, 'chunks');
      fs.mkdirSync(chunksDir, { recursive: true });

      const outsideMap = path.join(tmp, 'outside.map');
      const origOutside = JSON.stringify({ version: 3, sources: ['secret.ts'], names: [], mappings: 'AAAA' });
      fs.writeFileSync(outsideMap, origOutside, 'utf8');

      const jsFile = path.join(chunksDir, 'a.js');
      const siblingMap = path.join(chunksDir, 'a.js.map');
      const origSibling = JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' });
      fs.writeFileSync(jsFile, 'console.log(1);\n//# sourceMappingURL=../../outside.map\n', 'utf8');
      fs.writeFileSync(siblingMap, origSibling, 'utf8');

      const results = injectDebugIds({ files: [jsFile], rootDir: staticDir });
      assert.equal(results.length, 0);
      assert.equal(fs.readFileSync(outsideMap, 'utf8'), origOutside, 'outside map must stay byte-identical');
      assert.equal(fs.readFileSync(siblingMap, 'utf8'), origSibling, 'sibling map must not be used as fallback');

      // Explicitly passing an out-of-root map in mapFiles is also rejected by rootDir.
      const overrideResults = injectDebugIds({
        files: [jsFile],
        mapFiles: new Map([[jsFile, outsideMap]]),
        rootDir: staticDir,
      });
      assert.equal(overrideResults.length, 0);
      assert.equal(fs.readFileSync(outsideMap, 'utf8'), origOutside, 'outside map stays untouched via mapFiles');

      // A filename starting with ".." inside rootDir is accepted.
      const dotdotJs = path.join(staticDir, '..foo.js');
      const dotdotMap = path.join(staticDir, '..foo.js.map');
      fs.writeFileSync(dotdotJs, 'console.log(2);\n//# sourceMappingURL=..foo.js.map\n', 'utf8');
      fs.writeFileSync(dotdotMap, JSON.stringify({ version: 3, sources: ['dot.ts'], names: [], mappings: 'AAAA' }), 'utf8');
      const dotdotResults = injectDebugIds({ files: [dotdotJs], rootDir: staticDir });
      assert.equal(dotdotResults.length, 1);
      assert.equal(dotdotResults[0].injected, true);
      assert.equal(dotdotResults[0].mapFile, dotdotMap);
    } finally {
      console.warn = realWarn;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('attaches debug_meta from _monitorioDebugIds, legacy _cronitorDebugIds, and _sentryDebugIds', () => {
    const g = globalThis as Record<string, unknown>;
    const prevMonitorio = g._monitorioDebugIds;
    const prevCronitor = g._cronitorDebugIds;
    const prevSentry = g._sentryDebugIds;
    resetDebugIdCache();
    try {
      g._monitorioDebugIds = {
        'Error\n    at https://app.example.com/static/a.js:1:10': '11111111-1111-4111-8111-111111111111',
      };
      g._cronitorDebugIds = {
        'Error\n    at https://app.example.com/static/c.js:1:10': '33333333-3333-4333-8333-333333333333',
      };
      g._sentryDebugIds = {
        'Error\n    at https://app.example.com/static/b.js:1:10': '22222222-2222-4222-8222-222222222222',
      };

      const event: MonitorioEvent = {
        event_id: '0123456789abcdef0123456789abcdef',
        timestamp: 1700000000,
        level: 'error',
        platform: 'javascript',
        exception: {
          values: [
            {
              type: 'Error',
              value: 'boom',
              stacktrace: {
                frames: [
                  { filename: 'https://app.example.com/static/b.js', function: 'b', lineno: 2, colno: 1, in_app: true },
                  { filename: 'https://app.example.com/static/a.js', function: 'a', lineno: 5, colno: 3, in_app: true },
                  { filename: 'https://app.example.com/static/c.js', function: 'c', lineno: 7, colno: 2, in_app: true },
                ],
              },
            },
          ],
        },
      };

      attachDebugMeta(event);
      assert.deepEqual(event.debug_meta?.images, [
        { type: 'sourcemap', code_file: 'https://app.example.com/static/b.js', debug_id: '22222222-2222-4222-8222-222222222222' },
        { type: 'sourcemap', code_file: 'https://app.example.com/static/a.js', debug_id: '11111111-1111-4111-8111-111111111111' },
        { type: 'sourcemap', code_file: 'https://app.example.com/static/c.js', debug_id: '33333333-3333-4333-8333-333333333333' },
      ]);
    } finally {
      g._monitorioDebugIds = prevMonitorio;
      g._cronitorDebugIds = prevCronitor;
      g._sentryDebugIds = prevSentry;
      resetDebugIdCache();
    }
  });
});
