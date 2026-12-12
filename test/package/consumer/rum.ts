// A strict TypeScript consumer of `@monitorio/browser/rum`, as in a migration from
// `@cronitorio/cronitor-rum`: the same calls with another import.
import * as Cronitor from '@monitorio/browser/rum';
import type { CronitorRUMConfig, CronitorRUMEvent } from '@monitorio/browser/rum';

const options: CronitorRUMConfig = {
  environment: 'production',
  trackMode: 'history',
  includeURLQueryParams: ['tab'],
  includeURLFragment: false,
};
Cronitor.load('client-key', options);
Cronitor.config({ debug: true });
Cronitor.track('Pageview');

const dimensions: Partial<CronitorRUMEvent> = { url: 'https://example.com/pricing' };
Cronitor.track('SignupClicked', dimensions);

// @ts-expect-error trackMode is one of three strings
Cronitor.load('client-key', { trackMode: 'always' });
