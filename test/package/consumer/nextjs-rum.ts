// A strict TypeScript consumer of `@monitorio/browser/nextjs/rum`, as in a migration from
// `@cronitorio/cronitor-rum-nextjs`: the same hook with another import.
import { useMonitorio, useCronitor } from '@monitorio/browser/nextjs/rum';
import type { MonitorioRUMConfig, CronitorRUMConfig } from '@monitorio/browser/nextjs/rum';

const options: MonitorioRUMConfig = { environment: 'production', includeURLQueryParams: ['tab'] };
const legacyOptions: CronitorRUMConfig = options;

export function Analytics(): null {
  const Monitorio = useMonitorio('client-key', options);
  Monitorio.track('Signup');
  const Cronitor = useCronitor('client-key', legacyOptions);
  Cronitor.track('Signup');
  return null;
}

// @ts-expect-error the client key is a string
export const wrong = () => useMonitorio(42);
