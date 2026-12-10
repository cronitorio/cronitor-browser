// Unit tests of the Next.js server entry (src/nextjs-server.ts) without Next.js.
// The real-application tests are in test/nextjs/ (scripts/test-nextjs.mjs).
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as Cronitor from '../src/nextjs-server';
import type { CronitorEvent } from '../src/types';

const INGEST_KEY = '0'.repeat(32); // fake key: the transport below never opens a connection

// The uncaught-exception tests run this file again as a plain script (not as a
// test): a process that dies of an uncaught exception cannot be a test.
const CHILD_MODE = process.env.CRONITOR_SERVER_TEST_CHILD;
if (CHILD_MODE) {
  Cronitor.init({
    ingestKey: INGEST_KEY,
    captureUncaughtExceptions: CHILD_MODE !== 'off',
    transport: (request) => {
      const exception = request.event.exception?.values?.[0];
      console.log(`EVENT ${JSON.stringify({ value: exception?.value, mechanism: exception?.mechanism })}`);
      return { status: 200 };
    },
  });
  if (CHILD_MODE === 'listener') {
    // The application handles uncaught exceptions itself and goes on.
    process.on('uncaughtException', () => {
      console.log('APPLICATION HANDLER');
      setTimeout(() => console.log('STILL RUNNING'), 20);
    });
  }
  setTimeout(() => {
    throw new Error('timer boom');
  }, 5);
}
const suite: typeof describe = CHILD_MODE ? ((() => undefined) as unknown as typeof describe) : describe;

function runChild(mode: string) {
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env: { ...process.env, CRONITOR_SERVER_TEST_CHILD: mode, NODE_TEST_CONTEXT: '' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  const events = result.stdout
    .split('\n')
    .filter((line) => line.startsWith('EVENT '))
    .map((line) => JSON.parse(line.slice(6)));
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, events };
}
const NEXT_REQUEST_CONTEXT = Symbol.for('@next/request-context');

// process.getBuiltinModule (Node.js 20.16+, 22.3+) is how the SDK reaches node:async_hooks and
// node:diagnostics_channel without a static import. Without it (Node.js 18) the SDK finds
// AsyncLocalStorage only as the global that Next.js publishes in both of its runtimes, and it
// cannot see the start of an HTTP request.
const HAS_BUILTIN_MODULE = typeof (process as { getBuiltinModule?: unknown }).getBuiltinModule === 'function';
const alsGlobal = globalThis as { AsyncLocalStorage?: unknown };
if (!CHILD_MODE && !HAS_BUILTIN_MODULE && typeof alsGlobal.AsyncLocalStorage !== 'function') {
  // Do what Next.js does, so that the tests run in the state the SDK meets under Next.js.
  alsGlobal.AsyncLocalStorage = AsyncLocalStorage;
}
const globals = globalThis as Record<symbol, unknown>;

/** Initialises the SDK with a transport that keeps the events in memory. */
function start(options: Cronitor.NextServerOptions = {}): CronitorEvent[] {
  const events: CronitorEvent[] = [];
  Cronitor.init({
    ingestKey: INGEST_KEY,
    transport: (request) => {
      events.push(request.event);
      return { status: 200 };
    },
    ...options,
  });
  return events;
}

const sleep = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Lets `count` async chains wait until all of them have arrived. */
function meetingPoint(count: number): () => Promise<void> {
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return () => {
    arrived += 1;
    if (arrived >= count) open();
    return opened;
  };
}

/** Collects console.warn calls until `restore()`. */
function captureWarnings(): { lines: string[]; restore: () => void } {
  const original = console.warn;
  const lines: string[] = [];
  console.warn = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  return { lines, restore: () => (console.warn = original) };
}

const byMessage = (events: CronitorEvent[], message: string) => events.find((e) => e.message === message);
const byError = (events: CronitorEvent[], value: string) =>
  events.find((e) => e.exception?.values?.some((v) => v.value === value));
const crumbs = (event: CronitorEvent | undefined) => (event?.breadcrumbs ?? []).map((c) => c.message);

const REQUEST = { path: '/api/x', method: 'GET', headers: {} };
const CONTEXT = { routerKind: 'App Router', routePath: '/api/x', routeType: 'route' };

if (!CHILD_MODE) {
  afterEach(async () => {
    await Cronitor.close();
    delete globals[NEXT_REQUEST_CONTEXT];
  });
}

suite('Next.js server entry: scope per request', () => {
  it('keeps the data of overlapping withScope calls apart, across await', async () => {
    const events = start();
    await sleep();
    const meet = meetingPoint(2);
    const work = (who: string) =>
      Cronitor.withScope(async (scope) => {
        scope.setExtra('via-scope-argument', who);
        Cronitor.setUser({ id: who });
        Cronitor.setTag('who', who);
        Cronitor.setContext('account', { owner: who });
        Cronitor.addBreadcrumb({ message: `crumb ${who}` });
        await meet();
        await sleep();
        Cronitor.captureMessage(`message ${who}`);
        Cronitor.captureException(new Error(`error ${who}`));
      });
    await Promise.all([work('alice'), work('bob')]);
    Cronitor.captureMessage('outside');
    await Cronitor.flush();

    for (const who of ['alice', 'bob']) {
      for (const event of [byMessage(events, `message ${who}`), byError(events, `error ${who}`)]) {
        assert.ok(event, `event of ${who}`);
        assert.deepEqual(event.user, { id: who });
        assert.equal(event.tags?.who, who);
        assert.deepEqual(event.contexts?.account, { owner: who });
        assert.deepEqual(event.extra, { 'via-scope-argument': who });
        assert.deepEqual(crumbs(event), [`crumb ${who}`]);
      }
    }
    const outside = byMessage(events, 'outside');
    assert.ok(outside);
    assert.equal(outside.user, undefined);
    assert.equal(outside.tags?.who, undefined);
    assert.equal(outside.contexts?.account, undefined);
    assert.equal(outside.extra, undefined);
    assert.equal(outside.breadcrumbs, undefined);
  });

  it('applies what is set right after init() to every event, under the data of the request', async () => {
    const events = start();
    Cronitor.setTag('region', 'eu-1');
    Cronitor.setTag('who', 'nobody');
    Cronitor.setContext('deployment', { id: 'd-1' });
    await sleep();

    await Cronitor.withScope(async () => {
      Cronitor.setTag('who', 'alice');
      await sleep();
      Cronitor.captureMessage('inside');
    });
    Cronitor.captureMessage('outside');
    await Cronitor.flush();

    const inside = byMessage(events, 'inside');
    const outside = byMessage(events, 'outside');
    assert.deepEqual(inside?.tags, { runtime: 'nodejs', region: 'eu-1', who: 'alice' });
    assert.deepEqual(outside?.tags, { runtime: 'nodejs', region: 'eu-1', who: 'nobody' });
    assert.deepEqual(inside?.contexts?.deployment, { id: 'd-1' });
    assert.deepEqual(outside?.contexts?.deployment, { id: 'd-1' });
  });

  const needsRequestStart = HAS_BUILTIN_MODULE
    ? {}
    : { skip: 'needs node:diagnostics_channel through process.getBuiltinModule (Node.js 20.16+ or 22.3+)' };
  it('gives every request of a Node.js HTTP server its own scope, also for onRequestError', needsRequestStart, async () => {
    const events = start();
    await sleep();
    const meet = meetingPoint(2);

    // Sets the user in a helper, after an await, the way an application reads a session.
    const authenticate = async (who: string) => {
      await sleep(1);
      Cronitor.setUser({ id: who });
      Cronitor.setTag('who', who);
    };
    const handle = async (who: string | null): Promise<void> => {
      if (!who) {
        Cronitor.captureMessage('message anonymous');
        return;
      }
      await authenticate(who);
      Cronitor.addBreadcrumb({ message: `crumb ${who}` });
      await meet();
      Cronitor.captureMessage(`message ${who}`);
      throw new Error(`error ${who}`);
    };
    const server = http.createServer((req, res) => {
      const who = new URL(req.url ?? '/', 'http://localhost').searchParams.get('who');
      // Like Next.js: the framework awaits the handler and calls the hook itself.
      handle(who)
        .catch((err) => Cronitor.onRequestError(err, REQUEST, CONTEXT))
        .then(() => res.end('ok'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    // One keep-alive connection per client, reused for the later request.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
    const get = (path: string) =>
      new Promise<void>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path, agent }, (res) => {
            res.resume();
            res.on('end', resolve);
          })
          .on('error', reject);
      });
    try {
      await Promise.all([get('/?who=alice'), get('/?who=bob')]);
      await get('/');
      await Cronitor.flush();
    } finally {
      agent.destroy();
      await new Promise((resolve) => server.close(resolve));
    }

    for (const who of ['alice', 'bob']) {
      for (const event of [byMessage(events, `message ${who}`), byError(events, `error ${who}`)]) {
        assert.ok(event, `event of ${who}`);
        assert.deepEqual(event.user, { id: who });
        assert.equal(event.tags?.who, who);
        assert.deepEqual(crumbs(event), [`crumb ${who}`]);
      }
    }
    const anonymous = byMessage(events, 'message anonymous');
    assert.ok(anonymous);
    assert.equal(anonymous.user, undefined);
    assert.equal(anonymous.tags?.who, undefined);
    assert.equal(anonymous.breadcrumbs, undefined);
    assert.equal(events.length, 5);
  });

  it("uses the platform's request context (Edge runtime, Vercel) to tell requests apart", async () => {
    // What the Edge sandbox of Next.js and the Vercel launchers publish: an
    // object with get() that returns one object per request.
    const platform = new AsyncLocalStorage<object>();
    globals[NEXT_REQUEST_CONTEXT] = { get: () => platform.getStore() };
    const events = start();
    await sleep();
    const meet = meetingPoint(2);

    const authenticate = async (who: string) => {
      await sleep(1);
      Cronitor.setUser({ id: who });
    };
    const request = (who: string) =>
      platform.run({ waitUntil: () => undefined }, async () => {
        try {
          await authenticate(who);
          await meet();
          Cronitor.captureMessage(`message ${who}`);
          throw new Error(`error ${who}`);
        } catch (err) {
          await Cronitor.onRequestError(err, REQUEST, CONTEXT);
        }
      });
    await Promise.all([request('alice'), request('bob')]);
    await platform.run({ waitUntil: () => undefined }, async () => {
      Cronitor.captureMessage('message anonymous');
    });
    await Cronitor.flush();

    for (const who of ['alice', 'bob']) {
      assert.deepEqual(byMessage(events, `message ${who}`)?.user, { id: who });
      assert.deepEqual(byError(events, `error ${who}`)?.user, { id: who });
    }
    const anonymous = byMessage(events, 'message anonymous');
    assert.ok(anonymous);
    assert.equal(anonymous.user, undefined);
  });

  it('ignores a write that belongs to no request, and says so once', async () => {
    const warnings = captureWarnings();
    try {
      const events = start();
      await sleep();
      // Neither in a request nor right after init(): for example a timer.
      Cronitor.setUser({ id: 'alice' });
      Cronitor.setTag('who', 'alice');
      Cronitor.setContext('account', { owner: 'alice' });
      Cronitor.setExtra('k', 'v');
      Cronitor.addBreadcrumb({ message: 'crumb alice' });
      Cronitor.captureMessage('message');
      await Cronitor.flush();

      const [event] = events;
      assert.equal(event.user, undefined);
      assert.deepEqual(event.tags, { runtime: 'nodejs' });
      assert.equal(event.contexts?.account, undefined);
      assert.equal(event.extra, undefined);
      assert.equal(event.breadcrumbs, undefined);
      assert.equal(warnings.lines.length, 1, warnings.lines.join('\n'));
      assert.match(warnings.lines[0], /setUser\(\)/);
      assert.match(warnings.lines[0], /withScope/);
    } finally {
      warnings.restore();
    }
  });

  it('does not trust a request context that is a new object on every read', async () => {
    const warnings = captureWarnings();
    try {
      // Some adapters build the object in get(): it cannot identify a request.
      globals[NEXT_REQUEST_CONTEXT] = { get: () => ({ waitUntil: () => undefined }) };
      const events = start();
      await sleep();
      Cronitor.setUser({ id: 'alice' });
      Cronitor.captureMessage('message');
      await Cronitor.flush();
      assert.equal(events[0].user, undefined);
      assert.equal(warnings.lines.length, 1);
    } finally {
      warnings.restore();
    }
  });

  it('fails safe without AsyncLocalStorage: nothing crosses from one chain to another', async () => {
    const warnings = captureWarnings();
    const proc = process as { getBuiltinModule?: unknown };
    const original = proc.getBuiltinModule;
    const originalGlobal = alsGlobal.AsyncLocalStorage;
    proc.getBuiltinModule = undefined;
    delete alsGlobal.AsyncLocalStorage;
    try {
      const events = start();
      await sleep();
      const meet = meetingPoint(2);
      const work = (who: string) =>
        Cronitor.withScope(async (scope) => {
          scope.setTag('who', who);
          Cronitor.setUser({ id: who });
          Cronitor.captureMessage(`before await ${who}`);
          await meet();
          Cronitor.setTag('late', who);
          Cronitor.captureMessage(`after await ${who}`);
        });
      await Promise.all([work('alice'), work('bob')]);
      await Cronitor.flush();

      for (const who of ['alice', 'bob']) {
        // The synchronous part of withScope works as before.
        const before = byMessage(events, `before await ${who}`);
        assert.deepEqual(before?.user, { id: who });
        assert.equal(before?.tags?.who, who);
        // After an await nothing says which chain is running: no data at all.
        const after = byMessage(events, `after await ${who}`);
        assert.ok(after);
        assert.equal(after.user, undefined);
        assert.deepEqual(after.tags, { runtime: 'nodejs' });
      }
      assert.equal(warnings.lines.length, 1);
    } finally {
      proc.getBuiltinModule = original;
      if (originalGlobal !== undefined) alsGlobal.AsyncLocalStorage = originalGlobal;
      warnings.restore();
    }
  });

  it('without process.getBuiltinModule (Node.js 18 under Next.js): a request gets no scope of its own, and nothing crosses', async () => {
    const warnings = captureWarnings();
    const proc = process as { getBuiltinModule?: unknown };
    const original = proc.getBuiltinModule;
    const originalGlobal = alsGlobal.AsyncLocalStorage;
    proc.getBuiltinModule = undefined;
    alsGlobal.AsyncLocalStorage = AsyncLocalStorage; // as Next.js publishes it
    let server: http.Server | undefined;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
    try {
      const events = start();
      await sleep();
      const meet = meetingPoint(2);
      const handle = async (who: string): Promise<void> => {
        await sleep(1);
        Cronitor.setUser({ id: who });
        Cronitor.setTag('who', who);
        Cronitor.addBreadcrumb({ message: `crumb ${who}` });
        await meet();
        Cronitor.captureMessage(`message ${who}`);
        // withScope still isolates, across await, because AsyncLocalStorage is there.
        await Cronitor.withScope(async () => {
          Cronitor.setTag('scoped', who);
          await sleep(1);
          Cronitor.captureMessage(`scoped ${who}`);
        });
      };
      server = http.createServer((req, res) => {
        const who = new URL(req.url ?? '/', 'http://localhost').searchParams.get('who') ?? 'nobody';
        handle(who).then(() => res.end('ok'));
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      const get = (path: string) =>
        new Promise<void>((resolve, reject) => {
          http
            .get({ host: '127.0.0.1', port, path, agent }, (res) => {
              res.resume();
              res.on('end', resolve);
            })
            .on('error', reject);
        });
      await Promise.all([get('/?who=alice'), get('/?who=bob')]);
      await Cronitor.flush();

      for (const who of ['alice', 'bob']) {
        // The writes outside withScope belong to no request the SDK can see: ignored, not shared.
        const plain = byMessage(events, `message ${who}`);
        assert.ok(plain, `event of ${who}`);
        assert.equal(plain.user, undefined);
        assert.deepEqual(plain.tags, { runtime: 'nodejs' });
        assert.equal(plain.breadcrumbs, undefined);
        const scoped = byMessage(events, `scoped ${who}`);
        assert.ok(scoped, `scoped event of ${who}`);
        assert.deepEqual(scoped.tags, { runtime: 'nodejs', scoped: who });
        assert.equal(scoped.user, undefined);
      }
      assert.equal(events.length, 4);
      assert.equal(warnings.lines.length, 1, warnings.lines.join('\n'));
    } finally {
      agent.destroy();
      if (server) await new Promise((resolve) => server!.close(resolve));
      proc.getBuiltinModule = original;
      if (originalGlobal === undefined) delete alsGlobal.AsyncLocalStorage;
      else alsGlobal.AsyncLocalStorage = originalGlobal;
      warnings.restore();
    }
  });
});

suite('Next.js server entry: duplicates', () => {
  const failingRequest = (): Error => new Error('database is down');

  it('reports the same kind of error from different requests every time', async () => {
    const events = start();
    for (let i = 0; i < 5; i++) {
      // Same message, same stack: only the object differs.
      await Cronitor.onRequestError(failingRequest(), REQUEST, CONTEXT);
    }
    for (let i = 0; i < 3; i++) Cronitor.captureMessage('cache miss');
    await Cronitor.flush();
    assert.equal(events.filter((e) => e.exception).length, 5);
    assert.equal(events.filter((e) => e.message === 'cache miss').length, 3);
  });

  it('reports one error object once: captureException, then onRequestError for the rethrown error', async () => {
    const events = start();
    const error = failingRequest();
    const first = Cronitor.captureException(error);
    await Cronitor.onRequestError(error, REQUEST, CONTEXT);
    const again = Cronitor.captureException(error);
    await Cronitor.flush();
    assert.equal(events.length, 1);
    assert.equal(events[0].event_id, first);
    assert.equal(again, first, 'the second call returns the id of the event that was sent');
  });

  it('reports one error object every time with dedupe: false', async () => {
    const events = start({ dedupe: false });
    const error = failingRequest();
    Cronitor.captureException(error);
    await Cronitor.onRequestError(error, REQUEST, CONTEXT);
    await Cronitor.flush();
    assert.equal(events.length, 2);
  });
});

suite('Next.js server entry: delivery and the response', () => {
  /**
   * A transport whose deliveries stay open until `answer()`. The delivery of
   * the message 'stuck' stays open until `answerAll()`.
   */
  function slowIngest() {
    const open: Array<() => void> = [];
    const stuck: Array<() => void> = [];
    const events: CronitorEvent[] = [];
    Cronitor.init({
      ingestKey: INGEST_KEY,
      transport: (request) =>
        new Promise((resolve) => {
          events.push(request.event);
          (request.event.message === 'stuck' ? stuck : open).push(() => resolve({ status: 200 }));
        }),
    });
    const answer = () => open.splice(0).forEach((resolve) => resolve());
    return {
      events,
      answer,
      answerAll: () => {
        answer();
        stuck.splice(0).forEach((resolve) => resolve());
      },
    };
  }

  const elapsed = async (work: () => Promise<unknown>): Promise<number> => {
    const started = Date.now();
    await work();
    return Date.now() - started;
  };

  it('onRequestError does not wait for the delivery on the Node.js runtime', async () => {
    const ingest = slowIngest();
    try {
      const ms = await elapsed(() => Cronitor.onRequestError(new Error('boom'), REQUEST, CONTEXT));
      assert.ok(ms < 200, `the hook took ${ms} ms`);
      assert.equal(ingest.events.length, 1, 'the delivery has started');
    } finally {
      ingest.answer();
    }
  });

  it("hands every delivery to the platform's waitUntil and does not wait itself", async () => {
    const held: Array<Promise<unknown>> = [];
    const requestContext = { waitUntil: (promise: Promise<unknown>) => void held.push(promise) };
    globals[NEXT_REQUEST_CONTEXT] = { get: () => requestContext };
    const ingest = slowIngest();
    try {
      const ms = await elapsed(() => Cronitor.onRequestError(new Error('boom'), REQUEST, CONTEXT));
      assert.ok(ms < 200, `the hook took ${ms} ms`);
      Cronitor.captureMessage('manual');
      assert.equal(held.length, 2, 'one waitUntil call per event');

      let settled = false;
      void Promise.all(held).then(() => (settled = true));
      await sleep(20);
      assert.equal(settled, false, 'the promises are open while the ingest has not answered');
      ingest.answer();
      await Promise.all(held);
    } finally {
      ingest.answer();
    }
  });

  it('on the Edge runtime without waitUntil, onRequestError waits for its own delivery, for 2 s at most', async () => {
    const edge = globalThis as { EdgeRuntime?: string };
    edge.EdgeRuntime = 'edge-runtime';
    const ingest = slowIngest();
    try {
      // An older delivery that does not complete must not hold the next one back.
      Cronitor.captureMessage('stuck');
      setTimeout(() => ingest.answer(), 100);
      const answered = await elapsed(() => Cronitor.onRequestError(new Error('first'), REQUEST, CONTEXT));
      assert.ok(answered >= 90 && answered < 1000, `the hook took ${answered} ms for a delivery of 100 ms`);

      const hanging = await elapsed(() => Cronitor.onRequestError(new Error('second'), REQUEST, CONTEXT));
      assert.ok(hanging >= 1900 && hanging < 3000, `the hook took ${hanging} ms for a delivery that hangs`);
    } finally {
      ingest.answerAll();
      delete edge.EdgeRuntime;
    }
  });
});

suite('Next.js server entry: uncaught exceptions on the Node.js runtime', () => {
  const EXPECTED = { value: 'timer boom', mechanism: { type: 'auto.node.onuncaughtexception', handled: false } };

  it('reports an exception thrown in a timer and leaves the exit of the process as it is', () => {
    const without = runChild('off');
    const withCapture = runChild('on');
    assert.deepEqual(without.events, []);
    assert.deepEqual(withCapture.events, [EXPECTED]);
    // Node.js ends a process with an uncaught exception with code 1 and
    // prints the error. Both with and without the SDK's listener.
    assert.equal(without.status, 1);
    assert.equal(withCapture.status, 1);
    assert.match(without.stderr, /Error: timer boom/);
    assert.match(withCapture.stderr, /Error: timer boom/);
  });

  it("does not take the application's own uncaughtException handler away", () => {
    const result = runChild('listener');
    assert.deepEqual(result.events, [EXPECTED]);
    assert.match(result.stdout, /APPLICATION HANDLER/);
    assert.match(result.stdout, /STILL RUNNING/);
    assert.equal(result.status, 0);
  });

  it('does not report the error again when onRequestError gets the same object', async () => {
    const events = start();
    const error = new Error('boom');
    process.emit('uncaughtExceptionMonitor', error, 'uncaughtException');
    await Cronitor.onRequestError(error, REQUEST, CONTEXT);
    await Cronitor.flush();
    assert.equal(events.length, 1);
    assert.equal(events[0].exception?.values?.[0].mechanism?.type, 'auto.node.onuncaughtexception');
  });

  it('removes its listener on close()', async () => {
    const before = process.listenerCount('uncaughtExceptionMonitor');
    start();
    assert.equal(process.listenerCount('uncaughtExceptionMonitor'), before + 1);
    start(); // a second init() does not add a second listener
    assert.equal(process.listenerCount('uncaughtExceptionMonitor'), before + 1);
    await Cronitor.close();
    assert.equal(process.listenerCount('uncaughtExceptionMonitor'), before);
  });
});

suite('Next.js server entry: query values (sendDefaultPii)', () => {
  const request = {
    path: '/orders/7?email=QVALUE1%40example.com&page=2&access_token=QSECRET&flag',
    method: 'get',
    headers: {
      host: 'shop.example',
      'x-forwarded-proto': 'https',
      referer: 'https://shop.example/search?q=QVALUE2&session=QSECRET#results?x=1',
      'x-original-url': '/orders/7?email=QVALUE1%40example.com',
      'next-router-state-tree': '%5B%22%22%2C%7B%22children%22%3A%5B%22__PAGE__%3F%7B%5C%22q%5C%22%3A%5C%22QVALUE3%5C%22%7D%22%5D%7D%5D',
      'user-agent': 'test-agent',
    },
  };
  const context = { routerKind: 'App Router', routePath: '/orders/[id]', routeType: 'render' };

  it('sends no query value of the request by default', async () => {
    for (const options of [{}, { sendDefaultPii: false }, { sendDefaultPii: 'true' as unknown as boolean }]) {
      const events = start(options);
      await Cronitor.onRequestError(new Error('boom'), request, context);
      await Cronitor.flush();
      const [event] = events;
      const query = 'email=[Filtered]&page=[Filtered]&access_token=[Filtered]&flag';
      assert.equal(event.request?.url, `https://shop.example/orders/7?${query}`);
      assert.equal(event.request?.query_string, query);
      assert.equal(event.contexts?.nextjs?.request_path, `/orders/7?${query}`);
      assert.equal(event.request?.headers?.referer, 'https://shop.example/search?q=[Filtered]&session=[Filtered]#results?x=[Filtered]');
      assert.equal(event.request?.headers?.['x-original-url'], '/orders/7?email=[Filtered]');
      assert.equal(event.request?.headers?.['next-router-state-tree'], '[Filtered]');
      assert.equal(event.request?.headers?.['user-agent'], 'test-agent');
      assert.equal(event.transaction, 'GET /orders/[id]');
      assert.doesNotMatch(JSON.stringify(event), /QVALUE|QSECRET/);
      await Cronitor.close();
    }
  });

  it('keeps query values with sendDefaultPii, except those of sensitive names', async () => {
    const events = start({ sendDefaultPii: true });
    await Cronitor.onRequestError(new Error('boom'), request, context);
    await Cronitor.flush();
    const [event] = events;
    const query = 'email=QVALUE1%40example.com&page=2&access_token=[Filtered]&flag';
    assert.equal(event.request?.url, `https://shop.example/orders/7?${query}`);
    assert.equal(event.request?.query_string, query);
    assert.equal(event.contexts?.nextjs?.request_path, `/orders/7?${query}`);
    assert.equal(event.request?.headers?.referer, 'https://shop.example/search?q=QVALUE2&session=[Filtered]#results?x=1');
    assert.equal(event.request?.headers?.['x-original-url'], '/orders/7?email=QVALUE1%40example.com');
    assert.equal(event.request?.headers?.['next-router-state-tree'], request.headers['next-router-state-tree']);
    assert.doesNotMatch(JSON.stringify(event), /QSECRET/);
  });

  it('a transaction name taken from the path carries no query', async () => {
    const events = start();
    await Cronitor.onRequestError(new Error('boom'), request, { routerKind: 'App Router', routePath: '', routeType: 'render' });
    await Cronitor.flush();
    assert.equal(events[0].transaction, 'GET /orders/7');
  });
});
