import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseStack } from '../src/stack';

describe('parseStack', () => {
  it('parses a React component stack, outermost component first', () => {
    const stack = [
      '',
      '    at Bomb (https://app.example.com/static/app.js:90:19)',
      '    at section',
      '    at Cart (https://app.example.com/static/app.js:62:3)',
      '    at ErrorBoundary (https://app.example.com/static/app.js:30:7)',
    ].join('\n');

    const frames = parseStack(stack, { componentStack: true });
    assert.deepEqual(frames.map((f) => f.function), ['ErrorBoundary', 'Cart', 'section', 'Bomb']);
    assert.deepEqual(frames[3], {
      filename: 'https://app.example.com/static/app.js',
      function: 'Bomb',
      in_app: true,
      lineno: 90,
      colno: 19,
    });
    assert.deepEqual(frames[2], { filename: '<anonymous>', function: 'section', in_app: true });
  });

  it('parses the React 16 component stack format ("in Component")', () => {
    const stack = [
      '',
      '    in Bomb (at Cart.js:12)',
      '    in section (created by Cart)',
      '    in Cart',
      '    in ErrorBoundary',
    ].join('\n');

    const frames = parseStack(stack, { componentStack: true });
    assert.deepEqual(frames.map((f) => f.function), ['ErrorBoundary', 'Cart', 'section', 'Bomb']);
    assert.deepEqual(frames[3], { filename: 'Cart.js', function: 'Bomb', in_app: true, lineno: 12 });
    assert.deepEqual(frames[2], { filename: '<anonymous>', function: 'section', in_app: true });
    // Only in a component stack: an error message line that starts with "in" is not a frame.
    assert.deepEqual(parseStack('Error: failed\n    in Bomb'), []);
  });

  it('parses Chromium/V8 stack frames including async, new, eval, and native frames', () => {
    const stack = [
      "TypeError: Cannot read properties of null (reading 'amount')",
      '    at https://app.example.com/static/app.js:16:1628',
      '    at Array.reduce (<anonymous>)',
      '    at computeTotal (https://app.example.com/static/app.js:16:1604)',
      '    at async checkout (webpack-internal:///./src/checkout.ts:42:11)',
      '    at new Order (blob:https://app.example.com/550e8400-e29b-41d4-a716-446655440000:5:9)',
      '    at eval (eval at runCode (https://app.example.com/static/app.js:99:12), <anonymous>:1:7)',
      '    at Object.vendorFn (https://app.example.com/node_modules/pkg/index.js:10:2)',
      '    at extFn (chrome-extension://abcdef/content.js:4:8)',
      '    at __monitorio_wrap__ (https://app.example.com/static/app.js:1:500)',
    ].join('\n');

    const frames = parseStack(stack);
    // SDK wrapper frame stripped; oldest-first order
    assert.equal(frames.length, 8);
    assert.equal(frames[0].filename, 'chrome-extension://abcdef/content.js');
    assert.equal(frames[0].in_app, false);
    assert.equal(frames[1].filename, 'https://app.example.com/node_modules/pkg/index.js');
    assert.equal(frames[1].in_app, false);
    assert.equal(frames[2].function, 'eval');
    assert.equal(frames[2].filename, 'https://app.example.com/static/app.js');
    assert.equal(frames[2].lineno, 99);
    assert.equal(frames[3].function, 'new Order');
    assert.equal(frames[3].filename, 'blob:https://app.example.com/550e8400-e29b-41d4-a716-446655440000');
    assert.equal(frames[4].function, 'checkout');
    assert.equal(frames[4].filename, 'webpack-internal:///./src/checkout.ts');
    assert.equal(frames[5].function, 'computeTotal');
    assert.equal(frames[6].function, 'Array.reduce');
    assert.equal(frames[6].filename, '<anonymous>');
    assert.equal(frames[6].in_app, false);
    assert.equal(frames[7].function, '?');
    assert.equal(frames[7].lineno, 16);
    assert.equal(frames[7].colno, 1628);
    assert.equal(frames[7].in_app, true);
  });

  it('parses Firefox/SpiderMonkey stack frames including async*, eval, and moz-extension', () => {
    const stack = [
      'computeTotal@https://app.example.com/bundle.js:10:5',
      'async*checkout@https://app.example.com/bundle.js:22:14',
      '@https://app.example.com/bundle.js:30:1',
      'evalFn@https://app.example.com/bundle.js line 45 > eval:1:3',
      'ext@moz-extension://1234-5678/bg.js:12:4',
    ].join('\n');

    const frames = parseStack(stack);
    assert.equal(frames.length, 5);
    assert.equal(frames[0].filename, 'moz-extension://1234-5678/bg.js');
    assert.equal(frames[0].in_app, false);
    assert.equal(frames[1].filename, 'https://app.example.com/bundle.js');
    assert.equal(frames[1].lineno, 45);
    assert.equal(frames[2].function, '?');
    assert.equal(frames[2].lineno, 30);
    assert.equal(frames[3].function, 'checkout');
    assert.equal(frames[4].function, 'computeTotal');
    assert.equal(frames[4].colno, 5);
  });

  it('parses Safari/JSC stack frames including global code, bare URLs, native code, and app:///', () => {
    const stack = [
      'computeTotal@app:///_next/static/chunks/main.js:12:34',
      'forEach@[native code]',
      'https://app.example.com/app.js:88:12',
      'global code@https://app.example.com/app.js:1:1',
      'ext@safari-extension://com.example.ext/script.js:2:1',
    ].join('\n');

    const frames = parseStack(stack);
    assert.equal(frames.length, 5);
    assert.equal(frames[0].in_app, false);
    assert.equal(frames[1].function, '?');
    assert.equal(frames[1].lineno, 1);
    assert.equal(frames[2].function, '?');
    assert.equal(frames[2].lineno, 88);
    assert.equal(frames[3].function, 'forEach');
    assert.equal(frames[3].in_app, false);
    assert.equal(frames[4].filename, 'app:///_next/static/chunks/main.js');
    assert.equal(frames[4].in_app, true);
  });
});
