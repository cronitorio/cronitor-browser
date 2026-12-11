// `cronitor-browser/rum`: real user monitoring for a Cronitor Site (pageviews, Web Vitals and
// custom events). It does not import the error SDK, and it does not report errors.
export { captureError, config, load, track } from './rum-core.js';
export type { CronitorRUMConfig, CronitorRUMEvent } from './rum-core.js';
