import { SDK_NAME, SDK_VERSION } from './version.js';

/**
 * `monitorio-browser/<version> (node/<version>; <os>/<arch>)` for requests that Node.js sends,
 * where a User-Agent header can be set. Without `process` (Edge runtime) only the token is returned.
 */
export function serverUserAgent(): string {
  const proc = typeof process !== 'undefined' ? process : undefined;
  const node = proc?.versions?.node;
  if (!node) return `${SDK_NAME}/${SDK_VERSION}`;
  const arch = proc.arch === 'x64' ? 'x86_64' : proc.arch;
  return `${SDK_NAME}/${SDK_VERSION} (node/${node}; ${proc.platform}/${arch})`;
}
