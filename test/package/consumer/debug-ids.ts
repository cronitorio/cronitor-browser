// A strict TypeScript consumer of `cronitor-browser/debug-ids`, as in a build script.
import type { Plugin } from 'esbuild';
import { cronitorDebugIds, generateDebugId, injectDebugIds, injectNextDebugIds } from 'cronitor-browser/debug-ids';
import type { InjectResult } from 'cronitor-browser/debug-ids';

const results: InjectResult[] = injectDebugIds({ dir: 'dist' });
export const ids: string[] = results.map((result) => result.debugId);
export const fromFiles: InjectResult[] = injectDebugIds({ files: ['dist/app.js'] });
export const fromNext: InjectResult[] = injectNextDebugIds('.next');
export const id: string = generateDebugId('console.log(1)');

// The README passes the plugin to esbuild's `plugins`.
export const plugins: Plugin[] = [cronitorDebugIds()];

// @ts-expect-error dir is a string
injectDebugIds({ dir: 42 });
