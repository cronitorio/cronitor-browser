// The stack parser runs on text an attacker can choose: the stack string of a V8 error starts
// with the error message, and applications put request input into messages. These tests check
// that parsing time grows linearly with the input, and that message text never becomes a frame.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildExceptionValues } from '../src/client';
import { parseStack } from '../src/stack';

const CHILD_FLAG = 'MONITORIO_STACK_TIMING_CHILD';
// The parser needs a few milliseconds for each case. The limit leaves room for a loaded machine
// and is still far below what the old backtracking patterns needed (seconds to hours).
const CASE_LIMIT_MS = 250;
const CHILD_LIMIT_MS = 20_000;

const KB = 1024;
const MB = 1024 * KB;

/** `count` copies of `line`, each on its own line. */
function lines(line: string, count: number): string {
  return Array.from({ length: count }, () => line).join('\n');
}

/** As many copies of `line` as fit into `bytes`. */
function fill(line: string, bytes: number): string {
  return lines(line, Math.ceil(bytes / (line.length + 1)));
}

interface TimingCase {
  label: string;
  stack: () => string;
  options?: Record<string, unknown>;
}

const WHITESPACE: Array<[string, string]> = [
  ['spaces', ' '],
  ['tabs', '\t'],
];

function timingCases(): TimingCase[] {
  const cases: TimingCase[] = [];
  for (const [name, ws] of WHITESPACE) {
    // One line of 100 KB and one of 1 MB for each pattern.
    for (const size of [100 * KB, MB]) {
      const kb = size / KB;
      cases.push(
        { label: `V8 "at" + ${kb} KB of ${name}`, stack: () => `Error: x\n    at ${ws.repeat(size)}x` },
        { label: `V8 "at f (" + ${kb} KB of ${name}`, stack: () => `Error: x\n    at f${ws.repeat(size)}(x` },
        { label: `V8 "eval at" + ${kb} KB of ${name}`, stack: () => `Error: x\n    at f (eval at${ws.repeat(size)}x)` },
        { label: `Gecko "f@a" + ${kb} KB of ${name}`, stack: () => `f@a${ws.repeat(size)}b` },
        { label: `Gecko eval + ${kb} KB of ${name}`, stack: () => `f@a${ws.repeat(size)}line${ws.repeat(size)}1 > eval` },
        { label: `URL line + ${kb} KB of ${name}`, stack: () => `https://h/a.js${ws.repeat(size)}:1:2` },
      );
    }
    // 1 MB of lines that are each a little shorter than any sensible line limit.
    for (const length of [500, 1000, 2000]) {
      const run = ws.repeat(length);
      cases.push(
        { label: `1 MB of V8 "at" + ${length} ${name}`, stack: () => `Error: x\n${fill(`    at ${run}x`, MB)}` },
        { label: `1 MB of V8 "at f (" + ${length} ${name}`, stack: () => `Error: x\n${fill(`    at f${run}(x`, MB)}` },
        { label: `1 MB of V8 "at async" + ${length} ${name}`, stack: () => `Error: x\n${fill(`    at async${run}`, MB)}x` },
        { label: `1 MB of V8 "eval at" + ${length} ${name}`, stack: () => `Error: x\n${fill(`    at f (eval at${run}x)`, MB)}` },
        { label: `1 MB of V8 "eval at f" + ${length} ${name} + "(x)"`, stack: () => `Error: x\n${fill(`    at f (eval at f${run}(x),${run}<anonymous>:1:`, MB)}` },
        { label: `1 MB of Gecko "f@a" + ${length} ${name}`, stack: () => fill(`f@a${run}b`, MB) },
        { label: `1 MB of Gecko eval + ${length} ${name}`, stack: () => fill(`f@a${run}line${run}1${run}>${run}eval:1`, MB) },
        { label: `1 MB of URL lines + ${length} ${name}`, stack: () => fill(`${run}https://h/a.js${run}`, MB) },
        {
          label: `1 MB of React 16 "created by" + ${length} ${name}`,
          stack: () => fill(`    in Cart${run}(created by${run}`, MB),
          options: { componentStack: true },
        },
        {
          label: `1 MB of React 16 "at" + ${length} ${name}`,
          stack: () => fill(`    in Cart${run}(at${run}`, MB),
          options: { componentStack: true },
        },
      );
    }
  }
  const nested = (depth: number) => `    at f (${'eval at f ('.repeat(depth)}https://h/a.js:1:2${')'.repeat(depth)})`;
  cases.push(
    { label: '1 MB of nested "eval at" (180 levels)', stack: () => `Error: x\n${fill(nested(180), MB)}` },
    { label: '1 MB of "(" after "at"', stack: () => `Error: x\n${fill(`    at f ${' ('.repeat(900)}`, MB)}` },
    { label: '1 MB of ":1" after "at"', stack: () => `Error: x\n${fill(`    at ${':1'.repeat(900)}x`, MB)}` },
    { label: '1 MB of ":1" after a URL', stack: () => fill(`https://h/${':1'.repeat(900)}x`, MB) },
    { label: '1 MB of Gecko " line 1 > eval"', stack: () => fill(`f@a${' line 1 > eval'.repeat(140)}x`, MB) },
    { label: '1 MB of "@"', stack: () => fill('@'.repeat(1900), MB) },
    { label: '1 MB of one-character lines', stack: () => fill('x', MB) },
    { label: '1 MB of empty lines', stack: () => '\n'.repeat(MB) },
    { label: '1 MB of short Gecko frames', stack: () => fill('f@https://h/a.js:1:2', MB) },
    { label: '1 MB of short V8 frames', stack: () => `Error: x\n${fill('    at f (https://h/a.js:1:2)', MB)}` },
    { label: '1 MB of SDK frames', stack: () => `Error: x\n${fill('    at __monitorio_wrap__ (https://h/a.js:1:2)', MB)}` },
    { label: 'one line of 1 MB without whitespace', stack: () => `Error: x\n    at f (https://h/${'a'.repeat(MB)}.js:1:2)` },
  );
  // A real error whose message holds request input, as the client passes it to the parser.
  for (const [name, ws] of WHITESPACE) {
    const error = new Error(`Unknown product: x\n at${ws.repeat(100 * KB)}y\n${fill(`    at${ws.repeat(1000)}y`, MB)}`);
    cases.push(
      { label: `real Error, 1 MB of ${name} in the message, header known`, stack: () => error.stack || '', options: { name: error.name, message: error.message } },
      { label: `real Error, 1 MB of ${name} in the message, header unknown`, stack: () => error.stack || '' },
    );
  }
  return cases;
}

// Child mode: time every case and print one JSON line for each as soon as it is done, so that
// the parent can name the case that did not finish.
if (process.env[CHILD_FLAG]) {
  for (const { label, stack, options } of timingCases()) {
    const input = stack();
    const start = process.hrtime.bigint();
    const frames = parseStack(input, options);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    fs.writeSync(1, `${JSON.stringify({ label, ms, bytes: input.length, frames: frames.length })}\n`);
  }
  process.exit(0);
}

function runTimingChild(): Promise<{ results: Array<{ label: string; ms: number; bytes: number }>; finished: boolean }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, [CHILD_FLAG]: '1' };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_LIMIT_MS);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      const results = out.split('\n').filter(Boolean).map((line) => JSON.parse(line));
      resolve({ results, finished: code === 0 });
    });
  });
}

describe('parseStack with hostile input', () => {
  it('parses lines of 100 KB and stacks of 1 MB in linear time', async () => {
    const cases = timingCases();
    const { results, finished } = await runTimingChild();
    const stuck = cases[results.length]?.label;
    assert.ok(
      finished,
      `the parser did not finish within ${CHILD_LIMIT_MS} ms: ${results.length} of ${cases.length} cases done, stuck on "${stuck}"`,
    );
    assert.equal(results.length, cases.length);
    assert.ok(results.some((r) => r.bytes >= MB), 'a case is 1 MB long');
    const slow = results.filter((r) => r.ms > CASE_LIMIT_MS).map((r) => `${r.label}: ${r.ms.toFixed(0)} ms`);
    assert.deepEqual(slow, [], `every case takes less than ${CASE_LIMIT_MS} ms`);
  });

  it('skips a line that is too long to be a frame and keeps the others', () => {
    const stack = [
      'Error: x',
      '    at first (https://app.example.com/a.js:1:2)',
      `    at huge (https://app.example.com/${'a'.repeat(100 * KB)}.js:3:4)`,
      '    at last (https://app.example.com/a.js:5:6)',
    ].join('\n');
    assert.deepEqual(parseStack(stack).map((f) => f.function), ['last', 'first']);
  });

  it('keeps the 25 oldest and the 25 newest of many frames', () => {
    const v8 = ['Error: deep'];
    const gecko = [];
    for (let i = 1; i <= 120; i++) {
      v8.push(`    at f${i} (https://app.example.com/a.js:${i}:1)`);
      if (i % 3 === 0) v8.push('    at __monitorio_wrap__ (https://app.example.com/sdk.js:1:1)');
      gecko.push(`f${i}@https://app.example.com/a.js:${i}:1`);
    }
    const expected = [];
    for (let i = 120; i > 95; i--) expected.push(`f${i}`);
    for (let i = 25; i >= 1; i--) expected.push(`f${i}`);
    assert.deepEqual(parseStack(v8.join('\n')).map((f) => f.function), expected);
    assert.deepEqual(parseStack(gecko.join('\n')).map((f) => f.function), expected);
    assert.deepEqual(parseStack(`${gecko.join('\n')}\n`).map((f) => f.function), expected);

    const fifty = gecko.slice(0, 50).join('\n');
    assert.equal(parseStack(fifty).length, 50);
    const fiftyOne = parseStack(gecko.slice(0, 51).join('\n')).map((f) => f.function);
    assert.equal(fiftyOne.length, 50);
    assert.equal(fiftyOne.includes('f26'), false);
  });

  it('finds the frames at both ends of a stack with 100,000 other lines in the middle', () => {
    const stack = [
      'Error: x',
      '    at newest (https://app.example.com/a.js:1:2)',
      lines('not a frame', 100_000),
      '    at oldest (https://app.example.com/a.js:3:4)',
    ].join('\n');
    assert.deepEqual(parseStack(stack).map((f) => f.function), ['oldest', 'newest']);
  });

  it('keeps SDK frames when the stack holds nothing else', () => {
    const stack = `Error: x\n${lines('    at __monitorio_wrap__ (https://app.example.com/sdk.js:1:1)', 3)}`;
    assert.equal(parseStack(stack).length, 3);
    assert.equal(parseStack(stack)[0].in_app, false);
  });
});

describe('parseStack and the message of the error', () => {
  // True when the newest frame is the test that made the error and no frame holds message text.
  const here = (frames: Array<{ filename: string; function: string }>) =>
    /stack-hostile/.test(frames[frames.length - 1].filename) &&
    !frames.some((f) => /Error|failed|redis|10\.0\.0\.5|example\.com|row 7/.test(`${f.function} ${f.filename}`));

  for (const message of [
    'Cannot connect to redis://default@10.0.0.5:6379',
    'Mail to bob@example.com:25 failed',
    'upload failed\nhttps://cdn.example.com/u/123/file.png:80',
    'query failed\n    at row 7:12',
    'query failed\n    at row 7:12\n\n    at parse (https://evil.example.com/x.js:1:1)',
    'first@https://evil.example.com/x.js:1:1\nsecond@https://evil.example.com/x.js:2:2',
  ]) {
    it(`takes no frame from the message ${JSON.stringify(message)}`, () => {
      const error = new Error(message);
      const frames = parseStack(error.stack, { name: error.name, message: error.message });
      assert.ok(frames.length > 0, 'the real frames are parsed');
      assert.ok(here(frames), JSON.stringify(frames));
    });
  }

  it('an event takes its frames from the stack and not from the message', () => {
    const error = new Error('query failed\n    at row 7:12\nmail to bob@example.com:25');
    const [value] = buildExceptionValues(error, { type: 'generic', handled: true });
    const frames = value.stacktrace?.frames || [];
    assert.ok(frames.length > 0 && here(frames), JSON.stringify(frames));
  });

  it('finds the header when the name was set after the error was made', () => {
    const error = new Error('query failed\n    at row 7:12');
    // V8 writes the header when the stack is first read.
    assert.match(error.stack || '', /^Error: query failed/);
    error.name = 'QueryError';
    const frames = parseStack(error.stack, { name: error.name, message: error.message });
    assert.ok(frames.length > 0 && here(frames), JSON.stringify(frames));
  });

  it('drops the lines before the first V8 frame when the header is not known', () => {
    const error = new Error('upload failed\nhttps://cdn.example.com/u/123/file.png:80\nto bob@example.com:25');
    for (const options of [undefined, { name: 'Error', message: 'another message' }]) {
      const frames = parseStack(error.stack, options);
      assert.ok(frames.length > 0 && here(frames), JSON.stringify(frames));
    }
  });

  it('keeps every frame of a stack that has no header (Firefox, Safari)', () => {
    const stack = [
      'computeTotal@https://app.example.com/bundle.js:10:5',
      'https://app.example.com/bundle.js:22:14',
      'global code@https://app.example.com/bundle.js:30:5',
    ].join('\n');
    for (const message of ['boom', '5', 'computeTotal', 'https://app.example.com/bundle.js:10:5', '']) {
      const frames = parseStack(stack, { name: 'Error', message });
      assert.deepEqual(frames.map((f) => f.lineno), [30, 22, 10], `message ${JSON.stringify(message)}`);
    }
  });

  it('parses a stack with CRLF line ends', () => {
    const v8 = 'Error: x\r\n    at f (https://app.example.com/a.js:1:2)\r\n    at https://app.example.com/a.js:3:4\r\n';
    assert.deepEqual(parseStack(v8).map((f) => [f.function, f.lineno, f.colno]), [['?', 3, 4], ['f', 1, 2]]);
  });
});
