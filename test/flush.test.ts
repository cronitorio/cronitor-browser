// flush() and close() settle in bounded time, also when a beforeSend hook never settles.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MonitorioClient } from '../src/client';
import type { MonitorioBrowserOptions, TransportRequest } from '../src/types';

const GENEROUS_MS = 5000;

function makeClient(options: MonitorioBrowserOptions, hookTimeoutMs?: number) {
  const sent: TransportRequest[] = [];
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
  const client = new MonitorioClient(
    {
      ingestKey: '0123456789abcdef0123456789abcdef',
      ingestUrl: 'http://127.0.0.1:9',
      transport: (req) => {
        sent.push(req);
        return { status: 200 };
      },
      ...options,
    },
    { installBrowserHooks: false, hookTimeoutMs },
  );
  console.warn = realWarn;
  return { client, sent, warnings };
}

/** Fails when the promise is still pending after a time no working flush() needs. */
async function settled<T>(promise: Promise<T>, label: string): Promise<{ value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} was still pending after ${GENEROUS_MS} ms`)), GENEROUS_MS);
  });
  try {
    return { value: await Promise.race([promise, late]) };
  } finally {
    clearTimeout(timer);
  }
}

describe('flush() and close() with an async beforeSend that never settles', () => {
  const never = () => new Promise<null>(() => {});

  it('flush(timeout) and close(timeout) resolve false at the timeout', async () => {
    const { client } = makeClient({ beforeSend: never });
    client.captureMessage('held by the hook');
    assert.equal((await settled(client.flush(50), 'flush(50)')).value, false);
    assert.equal((await settled(client.close(50), 'close(50)')).value, false);
  });

  it('flush() and close() without a timeout settle when the deadline of the hook has passed', async () => {
    for (const method of ['flush', 'close'] as const) {
      const { client, sent, warnings } = makeClient({ beforeSend: never, debug: true }, 100);
      const captured = Date.now();
      client.captureMessage('held by the hook');
      const { value } = await settled(client[method](), `${method}()`);
      const waited = Date.now() - captured;
      assert.equal(value, true, 'nothing is pending any more');
      assert.ok(waited >= 90, `${method}() waited for the hook: ${waited} ms`);
      assert.deepEqual(sent, [], 'the event of a hook that did not answer is dropped');
      assert.equal(warnings.filter((w) => /beforeSend did not settle within 100 ms/.test(w)).length, 1);
    }
  });

  it('a hook that settles before its deadline sends its event, and no timer is left', async () => {
    const { client, sent, warnings } = makeClient(
      { beforeSend: (event) => new Promise((resolve) => setTimeout(() => resolve(event), 20)), debug: true },
      200,
    );
    client.captureMessage('slow hook');
    assert.equal((await settled(client.flush(), 'flush()')).value, true);
    assert.deepEqual(sent.map((req) => req.event.message), ['slow hook']);
    // Past the deadline: nothing more happens.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(warnings.filter((w) => /beforeSend/.test(w)), []);
    assert.equal(sent.length, 1);
  });
});
