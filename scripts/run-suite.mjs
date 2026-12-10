// Runs one of the suites that need the built package: `node scripts/run-suite.mjs <browser|react|package>`.
// It always rebuilds `dist/` first, so the suites test the files that would be published.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findTestFiles, runNodeTests } from './lib/run-node-tests.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const suites = ['browser', 'react', 'package'];
const suite = process.argv[2];

if (!suites.includes(suite)) {
  console.error(`Usage: node scripts/run-suite.mjs <${suites.join('|')}>`);
  process.exit(2);
}

execFileSync(process.execPath, [path.join(root, 'scripts/build.mjs')], { cwd: root, stdio: 'inherit' });

const files = findTestFiles(path.join(root, 'test', suite), '.test.mjs');
process.exit(runNodeTests(files, { cwd: root, label: `the ${suite} suite` }));
