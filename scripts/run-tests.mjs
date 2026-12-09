import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const testDir = path.join(root, 'test');
const outDir = path.join(root, '.test-dist');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const files = fs.readdirSync(testDir)
  .filter((f) => f.endsWith('.test.ts'))
  .map((f) => path.join(testDir, f));

if (files.length === 0) {
  console.log('No test files found.');
  process.exit(0);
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
    __CRONITOR_SDK_VERSION__: JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version),
  },
  logLevel: 'warning',
});

const built = fs.readdirSync(outDir)
  .filter((f) => f.endsWith('.test.mjs'))
  .map((f) => path.join(outDir, f));

try {
  execFileSync(process.execPath, ['--test', ...built], { cwd: root, stdio: 'inherit' });
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
