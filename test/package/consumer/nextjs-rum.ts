// A strict TypeScript consumer of `cronitor-browser/nextjs/rum`, as in a migration from
// `@cronitorio/cronitor-rum-nextjs`: the same hook with another import.
import { useCronitor } from 'cronitor-browser/nextjs/rum';
import type { CronitorRUMConfig } from 'cronitor-browser/nextjs/rum';

const options: CronitorRUMConfig = { environment: 'production', includeURLQueryParams: ['tab'] };

export function Analytics(): null {
  const Cronitor = useCronitor('client-key', options);
  Cronitor.track('Signup');
  return null;
}

// @ts-expect-error the client key is a string
export const wrong = () => useCronitor(42);
