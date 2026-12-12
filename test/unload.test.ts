// Delivery while the page goes away: only keepalive requests survive, and the browser allows
// about 64 KiB of them in flight. The transport is driven here with a fetch that the test answers.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserTransport } from '../src/transport';
import type { MonitorioEvent } from '../src/types';

const KEEPALIVE_BYTES = 60 * 1024;

interface SeenRequest {
  keepalive: boolean;
  bytes: number;
  event: MonitorioEvent;
}

function setup() {
  const requests: SeenRequest[] = [];
  const warnings: string[] = [];
  const answers: Array<() => void> = [];
  const bodiesRead: Array<() => void> = [];
  const transport = new BrowserTransport({
    envelopeUrl: 'http://127.0.0.1:9/e',
    sdkName: 'monitorio-browser',
    debug: true,
    nativeFetch: ((_url: string, init: RequestInit) => {
      const body = String(init.body);
      requests.push({
        keepalive: Boolean(init.keepalive),
        bytes: Buffer.byteLength(body, 'utf8'),
        event: JSON.parse(body.split('\n')[2]),
      });
      const text = () => new Promise<string>((resolve) => bodiesRead.push(() => resolve('{}')));
      return new Promise((resolve) => answers.push(() => resolve({ status: 200, text } as Response)));
    }) as typeof fetch,
    nativeWarn: (...args: unknown[]) => warnings.push(args.join(' ')),
  });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  return {
    transport,
    requests,
    warnings,
    /** Answers every open request; the bodies of the answers are not read yet. */
    async answer() {
      for (const answer of answers.splice(0)) answer();
      await turn();
    },
    /** Lets every answer be read to its end. */
    async finish() {
      for (const answer of answers.splice(0)) answer();
      await turn();
      for (const read of bodiesRead.splice(0)) read();
      await turn();
    },
  };
}

let ids = 0;
function makeEvent(overrides: Partial<MonitorioEvent> = {}): MonitorioEvent {
  return {
    event_id: (++ids).toString(16).padStart(32, '0'),
    timestamp: 1700000000,
    level: 'error',
    platform: 'javascript',
    message: 'unload test',
    ...overrides,
  };
}

function wide(count: number, chars: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) out[`key${i}`] = String(i % 10).repeat(chars);
  return out;
}

/** About 100 KB, all of it in parts that trimming can cut. */
const large = () => makeEvent({ extra: wide(25, 4000), breadcrumbs: [{ message: 'a step' }] });
/** About 21 KB that trimming cannot cut: 50 tags of 400 characters. */
const solid = () => makeEvent({ tags: wide(50, 400) });

describe('delivery while the page goes away', () => {
  it('cuts a large event to fit a keepalive request after pageHide(), and not after pageShow()', async () => {
    const { transport, requests, finish } = setup();

    transport.send(large());
    assert.equal(requests[0].keepalive, false);
    assert.ok(requests[0].bytes > 100_000);
    await finish();

    transport.pageHide();
    transport.send(large());
    assert.equal(requests[1].keepalive, true);
    assert.ok(requests[1].bytes <= KEEPALIVE_BYTES, `${requests[1].bytes} bytes`);
    assert.equal(requests[1].event.extra?._trimmed, true);
    assert.deepEqual(requests[1].event.breadcrumbs, [{ message: 'a step' }], 'only what is large is cut');
    await finish();

    transport.pageShow();
    transport.send(large());
    assert.equal(requests[2].keepalive, false);
    assert.ok(requests[2].bytes > 100_000);
    await finish();
    assert.equal(transport.dropped, 0);
  });

  it('sends an event again, once, that is in flight without keepalive when the page is hidden', async () => {
    const { transport, requests, finish } = setup();

    const small = makeEvent();
    const big = large();
    transport.send(small);
    transport.send(big);
    assert.deepEqual(requests.map((r) => r.keepalive), [true, false]);

    transport.pageHide();
    transport.pageHide();
    assert.equal(requests.length, 3, 'the small event is in a keepalive request already');
    assert.equal(requests[2].keepalive, true);
    assert.equal(requests[2].event.event_id, big.event_id);
    assert.ok(requests[0].bytes + requests[2].bytes <= KEEPALIVE_BYTES);
    await finish();
    assert.equal(await transport.flush(), true);
  });

  it('drops an event that does not fit what is left of the keepalive budget, with a warning', async () => {
    const { transport, requests, warnings, finish } = setup();

    transport.pageHide();
    transport.send(solid());
    transport.send(solid());
    const third = transport.send(solid());
    await third;

    assert.deepEqual(requests.map((r) => r.keepalive), [true, true]);
    assert.equal(transport.dropped, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^\[monitorio-browser\] Event dropped: \d+ bytes cannot be sent while the page unloads\.$/);
    await finish();
  });

  it('counts the bytes of a keepalive request until its answer was read to the end', async () => {
    const { transport, requests, answer, finish } = setup();
    const medium = () => makeEvent({ extra: wide(10, 4000) });

    transport.send(medium());
    await answer();
    // The browser still counts the first request: a second keepalive request would be refused.
    transport.send(medium());
    assert.deepEqual(requests.map((r) => r.keepalive), [true, false]);

    await finish();
    transport.send(medium());
    assert.equal(requests[2].keepalive, true);
    await finish();
  });
});
