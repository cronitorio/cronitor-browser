// Values the application passes in: an invalid sampleRate, and tags without a value.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MonitorioClient } from '../src/client';
import { Scope } from '../src/scope';
import type { MonitorioBrowserOptions, MonitorioEvent } from '../src/types';

function makeClient(options: Record<string, unknown>) {
  const events: MonitorioEvent[] = [];
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
  let client: MonitorioClient;
  try {
    client = new MonitorioClient(
      {
        ingestKey: '0123456789abcdef0123456789abcdef',
        ingestUrl: 'http://127.0.0.1:9',
        dedupe: false,
        transport: (req) => {
          events.push(req.event);
          return { status: 200 };
        },
        ...options,
      } as MonitorioBrowserOptions,
      { installBrowserHooks: false },
    );
  } finally {
    console.warn = realWarn;
  }
  return { client, events, warnings };
}

function sendTwenty(client: MonitorioClient): void {
  for (let i = 0; i < 20; i++) client.captureMessage(`message ${i}`);
}

describe('sampleRate', () => {
  it('is ignored, with one warning, when it is not a number between 0 and 1', () => {
    for (const value of [NaN, 2, -0.5, Infinity, 'half', '', '1.5', true, {}, []]) {
      const { client, events, warnings } = makeClient({ sampleRate: value });
      sendTwenty(client);
      const shown = typeof value === 'string' ? JSON.stringify(value) : String(value);
      assert.equal(events.length, 20, `sampleRate ${shown}: every event is sent`);
      assert.equal(warnings.length, 1, `sampleRate ${shown}: one warning`);
      assert.match(warnings[0], /^\[monitorio-browser\] sampleRate must be a number between 0 and 1/);
    }
  });

  it('accepts a number between 0 and 1 and a string that holds one', async () => {
    for (const [value, expected] of [
      [0, 0],
      ['0', 0],
      [' 0.0 ', 0],
      [1, 20],
      ['1', 20],
    ] as Array<[unknown, number]>) {
      const { client, events, warnings } = makeClient({ sampleRate: value });
      sendTwenty(client);
      assert.equal(events.length, expected, `sampleRate ${JSON.stringify(value)}`);
      assert.deepEqual(warnings, []);
    }

    // A rate in between drops some events and keeps some: 200 events, each kept with 1 in 2.
    const { client, events, warnings } = makeClient({ sampleRate: '0.5' });
    for (let i = 0; i < 10; i++) {
      sendTwenty(client);
      // At most 30 deliveries are in flight at a time.
      await client.flush();
    }
    assert.ok(events.length > 40 && events.length < 160, `${events.length} of 200 sent`);
    assert.deepEqual(warnings, []);
  });

  it('sends every event, without a warning, when it is not set', () => {
    for (const options of [{}, { sampleRate: undefined }, { sampleRate: null }]) {
      const { client, events, warnings } = makeClient(options);
      sendTwenty(client);
      assert.equal(events.length, 20);
      assert.deepEqual(warnings, []);
    }
  });
});

describe('tags without a value', () => {
  it('setTag(key, undefined) removes the tag instead of storing the text "undefined"', () => {
    const scope = new Scope();
    scope.setTag('plan', 'pro');
    scope.setTag('seats', 5 as unknown as string);
    scope.setTag('never', undefined as unknown as string);
    assert.deepEqual(scope.tags, { plan: 'pro', seats: '5' });

    scope.setTag('plan', undefined as unknown as string);
    scope.setTag('seats', null as unknown as string);
    assert.deepEqual(scope.tags, {});
  });

  it('setTags does the same for each key, and the event carries no such tag', () => {
    const { client, events } = makeClient({});
    client.scope.setTags({ plan: 'pro', region: undefined, zone: null, beta: false } as unknown as Record<string, string>);
    client.captureMessage('tags');
    assert.deepEqual(events[0].tags, { plan: 'pro', beta: 'false' });
  });
});

describe('sendDefaultPii', () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { location: g.location, document: g.document };
  function onPage(run: () => void): void {
    g.location = { href: 'https://app.example.com/search?email=a%40b.example&token=T&flag#top' };
    g.document = { referrer: 'https://app.example.com/login?next=%2Fsearch' };
    try {
      run();
    } finally {
      g.location = saved.location;
      g.document = saved.document;
    }
  }

  it('is off by default: no query value of the page URL or the Referer is sent', () => {
    for (const options of [{}, { sendDefaultPii: false }, { sendDefaultPii: undefined }]) {
      const { client, events } = makeClient(options);
      onPage(() => client.captureMessage('page'));
      assert.equal(events[0].request?.url, 'https://app.example.com/search?email=[Filtered]&token=[Filtered]&flag#top');
      assert.equal(events[0].request?.headers?.Referer, 'https://app.example.com/login?next=[Filtered]');
    }
  });

  it('with true, query values are sent, except those of sensitive names', () => {
    const { client, events } = makeClient({ sendDefaultPii: true });
    onPage(() => client.captureMessage('page'));
    assert.equal(events[0].request?.url, 'https://app.example.com/search?email=a%40b.example&token=[Filtered]&flag#top');
    assert.equal(events[0].request?.headers?.Referer, 'https://app.example.com/login?next=%2Fsearch');
  });

  it('only true turns it on', () => {
    for (const value of ['true', 1, 'yes']) {
      const { client, events } = makeClient({ sendDefaultPii: value });
      onPage(() => client.captureMessage('page'));
      assert.equal(events[0].request?.url, 'https://app.example.com/search?email=[Filtered]&token=[Filtered]&flag#top');
    }
  });
});
