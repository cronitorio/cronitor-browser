import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Runs test files with the `node:test` runner and exits non-zero when a test fails
 * or when no test ran at all (an empty glob or a suite that skipped everything would
 * otherwise look like a pass).
 */
export function runNodeTests(files, { cwd = process.cwd(), env = process.env, label = 'tests' } = {}) {
  if (files.length === 0) {
    console.error(`No test files found for ${label}.`);
    return 1;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-browser-tap-'));
  const tapFile = path.join(tmp, 'results.tap');
  try {
    const result = spawnSync(
      process.execPath,
      [
        '--test',
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        '--test-reporter=tap',
        `--test-reporter-destination=${tapFile}`,
        ...files,
      ],
      { cwd, env, stdio: 'inherit' },
    );
    if (result.error) throw result.error;

    const tap = fs.existsSync(tapFile) ? fs.readFileSync(tapFile, 'utf8') : '';
    const count = (name) => {
      const match = new RegExp(`^# ${name} (\\d+)$`, 'm').exec(tap);
      return match ? Number(match[1]) : 0;
    };
    const executed = count('pass') + count('fail');
    if (result.status !== 0) return result.status || 1;
    if (executed === 0) {
      console.error(`No tests ran for ${label}: ${files.length} file(s), 0 passed or failed.`);
      return 1;
    }
    return 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function findTestFiles(dir, suffix) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') out.push(...findTestFiles(full, suffix));
    } else if (entry.name.endsWith(suffix)) {
      out.push(full);
    }
  }
  return out.sort();
}
