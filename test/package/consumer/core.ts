// A strict TypeScript consumer of `@monitorio/browser`. Typechecked, never run.
import * as Cronitor from '@monitorio/browser';
import type {
  Breadcrumb,
  CronitorBrowserOptions,
  CronitorEvent,
  EventHint,
  SeverityLevel,
  TransportFn,
} from '@monitorio/browser';

const transport: TransportFn = async (request) => {
  const url: string = request.url;
  const body: string = request.body;
  return { status: url.length + body.length > 0 ? 200 : 500 };
};

const options: CronitorBrowserOptions = {
  ingestKey: '0'.repeat(32),
  ingestUrl: 'http://127.0.0.1:9',
  release: 'web@1.0.0',
  environment: 'test',
  sampleRate: 1,
  ignoreErrors: ['ignored', /ignored/],
  denyUrls: [/vendor/],
  maxBreadcrumbs: 50,
  transport,
  beforeSend(event: CronitorEvent, hint: EventHint): CronitorEvent | null {
    return hint.originalException ? event : null;
  },
  beforeBreadcrumb(crumb: Breadcrumb): Breadcrumb | null {
    return crumb.category === 'console' ? null : crumb;
  },
};

const client = Cronitor.init(options);
export const enabled: boolean = client.enabled;
export const eventId: string | null = Cronitor.captureException(new Error('typed'), { tags: { area: 'cart' } });

const level: SeverityLevel = 'warning';
Cronitor.captureMessage('typed', level);
Cronitor.captureMessage('typed', { level: 'fatal', tags: { area: 'cart' }, user: { id: 1 } });
Cronitor.setUser({ id: 'u_1', email: 'ana@example.com', plan: 'pro' });
Cronitor.setUser(null);
Cronitor.setTag('plan', 'business');
Cronitor.setTags({ a: 'b' });
Cronitor.setContext('order', { id: 42 });
Cronitor.setContext('order', null);
Cronitor.setExtra('anything', { nested: [1, 2, 3] });
Cronitor.addBreadcrumb({ category: 'cart', message: 'added', level: 'info', data: { sku: 'A-1' } });

export const scoped: number = Cronitor.withScope((scope) => {
  scope.setTag('step', 'payment');
  scope.setFingerprint(['payment']);
  return 1;
});
export const flushed: Promise<boolean> = Cronitor.flush(1000);
export const closed: Promise<boolean> = Cronitor.close();
export const last: string | null = Cronitor.lastEventId();

// The declarations are really applied: each of these must be a type error.
// @ts-expect-error the message is a string
Cronitor.captureMessage(42);
// @ts-expect-error not an option
Cronitor.init({ ingestKey: 'x', notAnOption: true });
// @ts-expect-error not a level
Cronitor.captureMessage('typed', 'loud');
