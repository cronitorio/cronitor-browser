// `@monitorio/browser/rum`: real user monitoring for a Monitor.io Site (pageviews, Web Vitals and
// custom events). It does not import the error SDK, and it does not report errors.
export { captureError, config, load, track } from './rum-core.js';
export type { MonitorioRUMConfig, MonitorioRUMEvent } from './rum-core.js';
export type { MonitorioRUMConfig as CronitorRUMConfig, MonitorioRUMEvent as CronitorRUMEvent } from './rum-core.js';
