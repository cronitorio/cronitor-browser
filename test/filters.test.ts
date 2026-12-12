import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MonitorioClient } from '../src/client';
import type { MonitorioEvent } from '../src/types';

function makeClient(
  opts: Partial<ConstructorParameters<typeof MonitorioClient>[0]> = {},
): { client: MonitorioClient; events: MonitorioEvent[] } {
  const events: MonitorioEvent[] = [];
  const client = new MonitorioClient(
    {
      ingestKey: '0123456789abcdef0123456789abcdef',
      ingestUrl: 'http://127.0.0.1:9999',
      transport: (req) => {
        events.push(req.event);
        return { status: 200 };
      },
      ...opts,
    },
    { installBrowserHooks: false },
  );
  return { client, events };
}

describe('filtering, dedupe, sampleRate, and beforeSend', () => {
  it('becomes a no-op and logs one warning when ingestKey/dsn is missing', () => {
    const warnings: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      const client = new MonitorioClient({}, { installBrowserHooks: false });
      assert.equal(client.enabled, false);
      assert.equal(client.captureException(new Error('nope')), null);
      assert.equal(client.captureMessage('nope'), null);
      assert.equal(warnings.length, 1);
    } finally {
      console.warn = origWarn;
    }
  });

  it('dedupes identical consecutive events and allows distinct ones', async () => {
    const { client, events } = makeClient();
    const err = new Error('same error');
    client.captureException(err);
    client.captureException(err);
    client.captureException(new Error('different error'));
    await client.flush();

    assert.equal(events.length, 2);
    assert.equal(events[0].exception?.values[0].value, 'same error');
    assert.equal(events[1].exception?.values[0].value, 'different error');
  });

  it('filters events matching ignoreErrors (string and RegExp)', async () => {
    const { client, events } = makeClient({
      ignoreErrors: ['ResizeObserver loop', /^TypeError: ignored/],
    });
    client.captureException(new Error('ResizeObserver loop limit exceeded'));
    client.captureException(new TypeError('ignored failure'));
    client.captureException(new TypeError('kept failure'));
    await client.flush();

    assert.equal(events.length, 1);
    assert.equal(events[0].exception?.values[0].value, 'kept failure');
  });

  it('honours sampleRate 0 and 1', async () => {
    const dropped = makeClient({ sampleRate: 0 });
    dropped.client.captureMessage('never');
    await dropped.client.flush();
    assert.equal(dropped.events.length, 0);

    const kept = makeClient({ sampleRate: 1 });
    kept.client.captureMessage('always');
    await kept.client.flush();
    assert.equal(kept.events.length, 1);
  });

  it('supports synchronous and async beforeSend returning null or modified event', async () => {
    const syncDrop = makeClient({
      beforeSend: (event) => (event.message === 'drop me' ? null : { ...event, tags: { modified: 'yes' } }),
    });
    syncDrop.client.captureMessage('drop me');
    syncDrop.client.captureMessage('keep me');
    await syncDrop.client.flush();
    assert.equal(syncDrop.events.length, 1);
    assert.equal(syncDrop.events[0].tags?.modified, 'yes');

    const asyncHook = makeClient({
      beforeSend: async (event) => {
        await Promise.resolve();
        if (event.message === 'async drop') return null;
        return { ...event, tags: { async: '1' } };
      },
    });
    asyncHook.client.captureMessage('async drop');
    asyncHook.client.captureMessage('async keep');
    await asyncHook.client.flush();
    assert.equal(asyncHook.events.length, 1);
    assert.equal(asyncHook.events[0].tags?.async, '1');
  });
});
