// A strict TypeScript consumer of `@monitorio/browser/rum`, as in a migration from
// `@cronitorio/cronitor-rum`: the same calls with another import.
import * as Monitorio from '@monitorio/browser/rum';
import type { MonitorioRUMConfig, MonitorioRUMEvent } from '@monitorio/browser/rum';

const options: MonitorioRUMConfig = {
  environment: 'production',
  trackMode: 'history',
  includeURLQueryParams: ['tab'],
  includeURLFragment: false,
};
Monitorio.load('client-key', options);
Monitorio.config({ debug: true });
Monitorio.track('Pageview');

const dimensions: Partial<MonitorioRUMEvent> = { url: 'https://example.com/pricing' };
Monitorio.track('SignupClicked', dimensions);

// @ts-expect-error trackMode is one of three strings
Monitorio.load('client-key', { trackMode: 'always' });
