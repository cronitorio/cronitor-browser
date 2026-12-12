// A strict TypeScript consumer of `@monitorio/browser`. Typechecked, never run.
import * as Monitorio from '@monitorio/browser';
import type {
  Breadcrumb,
  MonitorioBrowserOptions,
  MonitorioEvent,
  EventHint,
  SeverityLevel,
  TransportFn,
} from '@monitorio/browser';

const transport: TransportFn = async (request) => {
  const url: string = request.url;
  const body: string = request.body;
  return { status: url.length + body.length > 0 ? 200 : 500 };
};

const options: MonitorioBrowserOptions = {
  ingestKey: '0'.repeat(32),
  ingestUrl: 'http://127.0.0.1:9',
  release: 'web@1.0.0',
  environment: 'test',
  sampleRate: 1,
  ignoreErrors: ['ignored', /ignored/],
  denyUrls: [/vendor/],
  maxBreadcrumbs: 50,
  transport,
  beforeSend(event: MonitorioEvent, hint: EventHint): MonitorioEvent | null {
    return hint.originalException ? event : null;
  },
  beforeBreadcrumb(crumb: Breadcrumb): Breadcrumb | null {
    return crumb.category === 'console' ? null : crumb;
  },
};

const client = Monitorio.init(options);
export const enabled: boolean = client.enabled;
export const eventId: string | null = Monitorio.captureException(new Error('typed'), { tags: { area: 'cart' } });

const level: SeverityLevel = 'warning';
Monitorio.captureMessage('typed', level);
Monitorio.captureMessage('typed', { level: 'fatal', tags: { area: 'cart' }, user: { id: 1 } });
Monitorio.setUser({ id: 'u_1', email: 'ana@example.com', plan: 'pro' });
Monitorio.setUser(null);
Monitorio.setTag('plan', 'business');
Monitorio.setTags({ a: 'b' });
Monitorio.setContext('order', { id: 42 });
Monitorio.setContext('order', null);
Monitorio.setExtra('anything', { nested: [1, 2, 3] });
Monitorio.addBreadcrumb({ category: 'cart', message: 'added', level: 'info', data: { sku: 'A-1' } });

export const scoped: number = Monitorio.withScope((scope) => {
  scope.setTag('step', 'payment');
  scope.setFingerprint(['payment']);
  return 1;
});
export const flushed: Promise<boolean> = Monitorio.flush(1000);
export const closed: Promise<boolean> = Monitorio.close();
export const last: string | null = Monitorio.lastEventId();

// The declarations are really applied: each of these must be a type error.
// @ts-expect-error the message is a string
Monitorio.captureMessage(42);
// @ts-expect-error not an option
Monitorio.init({ ingestKey: 'x', notAnOption: true });
// @ts-expect-error not a level
Monitorio.captureMessage('typed', 'loud');
