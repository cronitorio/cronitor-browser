// Bundles test/react/app.jsx twice, against React's development and production builds.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { DIST } from '../browser/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

export const REACT_VERSION = require('react/package.json').version;
export const REACT_MAJOR = Number(REACT_VERSION.split('.')[0]);
export const MODES = ['production', 'development'];

const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>@monitorio/browser React test page</title>
  </head>
  <body>
    <div id="root"></div>
    <script src="./app.js"></script>
  </body>
</html>
`;

/** Returns the directory that holds `<mode>/index.html` and `<mode>/app.js` for each mode. */
export async function buildReactApps() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorio-browser-react-'));
  const alias = { '@monitorio/browser/react': path.join(DIST, 'react.mjs') };
  if (REACT_MAJOR < 18) alias['react-dom/client'] = path.join(here, 'legacy-root.js');

  for (const mode of MODES) {
    await esbuild.build({
      entryPoints: [path.join(here, 'app.jsx')],
      bundle: true,
      format: 'iife',
      jsx: 'transform',
      outfile: path.join(dir, mode, 'app.js'),
      alias,
      define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
      logLevel: 'warning',
    });
    fs.writeFileSync(path.join(dir, mode, 'index.html'), PAGE);
  }
  return dir;
}
