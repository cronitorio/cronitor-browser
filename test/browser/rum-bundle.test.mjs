// An analytics-only site must not download the error SDK: the RUM entry point stands alone
// and stays within a size budget.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import * as esbuild from 'esbuild';
import { DIST } from './harness.mjs';

// Minified and gzipped. The script that rum.cronitor.io serves today is 4,585 bytes.
const BUDGET_BYTES = 5 * 1024;

for (const file of ['rum.mjs', 'rum.cjs']) {
  test(`dist/${file} imports nothing and holds no error SDK code`, () => {
    const source = fs.readFileSync(path.join(DIST, file), 'utf8');
    assert.doesNotMatch(source, /\b(?:import|require)\s*\(?\s*['"]/, 'no import of another module');
    for (const marker of ['captureException', 'ingestKey', 'breadcrumb', 'envelope']) {
      assert.equal(source.includes(marker), false, `"${marker}" is error SDK code`);
    }
  });
}

test('the RUM entry point is within its size budget', async () => {
  const { code } = await esbuild.transform(fs.readFileSync(path.join(DIST, 'rum.mjs'), 'utf8'), { minify: true });
  const bytes = zlib.gzipSync(code, { level: 9 }).length;
  assert.ok(bytes <= BUDGET_BYTES, `${bytes} bytes min+gzip, the budget is ${BUDGET_BYTES}`);
});
