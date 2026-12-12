import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { runNodeTests } from './lib/run-node-tests.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const testDir = path.join(root, 'test');
const outDir = path.join(root, '.test-dist');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const files = fs.readdirSync(testDir)
  .filter((f) => f.endsWith('.test.ts'))
  .map((f) => path.join(testDir, f));

if (files.length === 0) {
  console.error('No test files found.');
  process.exit(1);
}

await esbuild.build({
  entryPoints: files,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outdir: outDir,
  outExtension: { '.js': '.mjs' },
  external: ['node:*'],
  define: {
    __MONITORIO_SDK_VERSION__: JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version),
  },
  logLevel: 'warning',
});

const built = fs.readdirSync(outDir)
  .filter((f) => f.endsWith('.test.mjs'))
  .map((f) => path.join(outDir, f));

let status = 1;
try {
  status = runNodeTests(built, { cwd: root, label: 'the unit tests' });
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
process.exit(status);
