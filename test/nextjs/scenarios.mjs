// The scenarios that scripts/test-nextjs.mjs runs against the fixture
// application, and what each of them asserts about the events in the sink.
//
// A scenario gets `{ sid, t, baseUrl, sink, httpRequest, serverLog, browser, major, features }`:
// `sid` is a unique id that the runner sends as `?case=<sid>` and that the
// fixture puts into the error message, so the events of one scenario can be
// told from all others. `t` collects failures (lib/checks.mjs). `requires`
// lists the features of matrix.mjs a scenario needs.

import { FEATURES } from './matrix.mjs';

export const INGEST_KEY = '0'.repeat(32); // fake key: nothing leaves 127.0.0.1
export const RELEASE = 'fixture@1.2.3';

// Sent with every server request. None of the values may reach an event
// (decision for all SDKs: no cookies, no client IP, no forwarding/IP headers,
// no credentials unless the application opts in).
const SECRETS = {
  cookie: 'cookie-secret-5d1f',
  auth: 'auth-secret-5d1f',
  apiKey: 'apikey-secret-5d1f',
  queryToken: 'query-secret-5d1f',
  ipPrefix: '203.0.113.',
  ipv6Prefix: '2001:db8:',
};
const SENSITIVE_HEADERS = {
  Cookie: `session=${SECRETS.cookie}; theme=dark`,
  Authorization: `Bearer ${SECRETS.auth}`,
  'X-Api-Key': SECRETS.apiKey,
  'X-Forwarded-For': '203.0.113.7, 10.0.0.1',
  'X-Real-IP': '203.0.113.8',
  Forwarded: 'for=203.0.113.9;proto=https',
  'CF-Connecting-IP': '203.0.113.10',
  'True-Client-IP': '203.0.113.11',
  // Proxies and CDNs each have their own header for the client address.
  'X-Original-Forwarded-For': '203.0.113.12',
  'X-Envoy-External-Address': '203.0.113.13',
  'X-Azure-ClientIP': '203.0.113.14',
  'X-Appengine-User-IP': '203.0.113.15',
  'CF-Connecting-IPv6': '2001:db8::16',
  Via: '1.1 203.0.113.17',
  // The page the request came from, with the same secret in its query string.
  Referer: `https://app.example/checkout?step=2&token=${SECRETS.queryToken}`,
  'User-Agent': 'monitorio-nextjs-fixture/1.0',
};
const IP_HEADER_NAMES = [
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'cf-connecting-ip',
  'true-client-ip',
  'x-original-forwarded-for',
  'x-envoy-external-address',
  'x-azure-clientip',
  'x-appengine-user-ip',
  'cf-connecting-ipv6',
  'via',
  // Next.js adds these three to every request. They describe the proxy chain.
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-proto',
];

const RUNTIMES = {
  node: { tag: 'nodejs', contextName: 'node', platform: 'node', label: 'Node.js runtime' },
  edge: { tag: 'edge', contextName: 'vercel-edge', platform: 'javascript', label: 'Edge runtime' },
};

// ---- shared checks ---------------------------------------------------------

function primaryException(event) {
  const values = event.exception?.values;
  return values && values.length > 0 ? values[values.length - 1] : undefined;
}

/** The transport: one well-formed envelope, authenticated the way the ingest expects. */
function checkEnvelope(t, record) {
  t.equal(record.method, 'POST', 'sink request method');
  t.equal(record.path, '/e', 'sink request path');
  t.equal(record.query.sentry_key, INGEST_KEY, 'sentry_key');
  t.equal(record.query.sentry_version, '7', 'sentry_version');
  t.match(record.query.sentry_client, /^monitorio-browser\/\d+\.\d+\.\d+/, 'sentry_client');
  t.equal(record.parseError, null, 'envelope parses');
  if (!record.envelope) return;
  t.equal(record.envelope.items.length, 1, 'items in the envelope');
  const item = record.envelope.items[0];
  t.equal(item.header.type, 'event', 'item type');
  t.equal(item.header.length, Buffer.byteLength(item.rawPayload), 'item length header');
  t.equal(record.envelope.header.event_id, record.event?.event_id, 'envelope header event_id');
  t.match(record.event?.event_id, /^[0-9a-f]{32}$/, 'event_id');
}

/** What every event carries, whatever produced it. */
function checkCommon(t, ctx, event) {
  t.equal(event.environment, 'production', 'environment');
  t.equal(event.release, RELEASE, 'release');
  t.equal(event.sdk?.name, 'monitorio-browser', 'sdk.name');
  t.equal(event.sdk?.version, ctx.installed.sdk, 'sdk.version');
  t.ok(
    typeof event.timestamp === 'number' && Math.abs(event.timestamp - Date.now() / 1000) < 120,
    `timestamp: expected epoch seconds close to now, got ${event.timestamp}`,
  );
}

function checkServerRuntime(t, event, runtime) {
  const rt = RUNTIMES[runtime];
  t.equal(event.tags?.runtime, rt.tag, 'tags.runtime');
  // Set once in register(), right after init(): on every event of the process.
  t.equal(event.tags?.deployment, 'fixture', 'tags.deployment');
  t.equal(event.contexts?.runtime?.name, rt.contextName, 'contexts.runtime.name');
  t.equal(event.platform, rt.platform, 'platform');
  t.ok(event.sdk?.integrations?.includes('NextjsServer'), 'sdk.integrations contains NextjsServer');
}

/** None of the sensitive request data may be anywhere in the envelope. */
function checkNoPii(t, record) {
  for (const [name, secret] of Object.entries(SECRETS)) {
    t.ok(!record.raw.includes(secret), `the envelope contains the ${name} value sent with the request`);
  }
  const event = record.event ?? {};
  t.equal(event.user, undefined, 'event.user');
  const headerNames = Object.keys(event.request?.headers ?? {}).map((h) => h.toLowerCase());
  for (const name of IP_HEADER_NAMES) {
    t.ok(!headerNames.includes(name), `request.headers contains ${name}`);
  }
}

/** At least one in-app frame must point into the application's server bundle. */
function checkServerFrames(t, event) {
  const frames = primaryException(event)?.stacktrace?.frames ?? [];
  t.ok(frames.length > 0, 'the exception has stack frames');
  const inBundle = frames.filter((f) => f.in_app && /^app:\/\/\/_next\/server\//.test(f.filename ?? ''));
  t.ok(
    inBundle.length > 0,
    `no in-app frame points into the server bundle (app:///_next/server/...): ${JSON.stringify(frames.map((f) => f.filename))}`,
  );
}

function checkNoException(t, event) {
  t.equal(event.exception, undefined, 'event.exception (a message has none)');
  t.equal(event.stacktrace, undefined, 'event.stacktrace (a message has none by default)');
  t.equal(event.threads, undefined, 'event.threads');
}

/** GET (or POST) to the application with the sensitive headers attached. */
async function request(ctx, pathname, { method = 'GET', sid = ctx.sid } = {}) {
  const url = `${ctx.baseUrl}${pathname}?case=${sid}&token=${SECRETS.queryToken}`;
  return ctx.httpRequest(url, { method, headers: SENSITIVE_HEADERS });
}

/**
 * An event that the `onRequestError` hook produced: unhandled, with the
 * request and the route that Next.js reported.
 *
 * `expected.hookRuntime` is the runtime the hook ran on, which is what the
 * event says. It is not always the runtime of the failing code: see
 * `edgeHandlerQuirk` below. `expected.fromBrowser` marks a request that
 * Chromium sent; the others come from `request()` with SENSITIVE_HEADERS.
 */
function checkRequestError(t, ctx, record, expected) {
  const event = record.event;
  const method = expected.method ?? 'GET';
  // Without sendDefaultPii every query value becomes [Filtered]; the names stay.
  const query = expected.fromBrowser ? 'case=[Filtered]' : 'case=[Filtered]&token=[Filtered]';
  checkEnvelope(t, record);
  checkCommon(t, ctx, event);
  checkServerRuntime(t, event, expected.hookRuntime);
  checkNoPii(t, record);

  const exc = primaryException(event);
  t.equal(event.level, 'error', 'level');
  t.equal(event.message, undefined, 'event.message (an exception event has none)');
  t.equal(event.exception?.values?.length, 1, 'number of exceptions');
  t.equal(exc?.type, 'Error', 'exception type');
  t.equal(exc?.value, `${expected.message} ${ctx.sid}`, 'exception value');
  t.equal(exc?.mechanism, { type: 'auto.function.nextjs.on_request_error', handled: false }, 'mechanism');
  checkServerFrames(t, event);

  t.equal(event.transaction, `${method} ${expected.routePath}`, 'transaction');
  t.equal(
    {
      router_kind: event.contexts?.nextjs?.router_kind,
      router_path: event.contexts?.nextjs?.router_path,
      route_type: event.contexts?.nextjs?.route_type,
      request_path: event.contexts?.nextjs?.request_path,
    },
    {
      router_kind: expected.routerKind,
      router_path: expected.routePath,
      route_type: expected.routeType,
      request_path: `${expected.path}?${query}`,
    },
    'contexts.nextjs',
  );

  t.equal(event.request?.method, method, 'request.method');
  t.equal(event.request?.url, `${ctx.baseUrl}${expected.path}?${query}`, 'request.url');
  t.equal(event.request?.query_string, query, 'request.query_string');
  if (expected.fromBrowser) {
    t.match(event.request?.headers?.['user-agent'], /Chrome/, 'request.headers.user-agent');
  } else {
    t.equal(event.request?.headers?.['user-agent'], SENSITIVE_HEADERS['User-Agent'], 'request.headers.user-agent');
    // The referer stays, with its query string filtered like the request's own.
    t.equal(
      event.request?.headers?.referer,
      'https://app.example/checkout?step=[Filtered]&token=[Filtered]',
      'request.headers.referer',
    );
  }
  t.equal(event.breadcrumbs, undefined, 'event.breadcrumbs');
}

// `next start` runs an Edge API route or route handler in a sandbox inside the
// Node.js server. When such a handler throws, Next.js (15 and 16) reports the
// error through the Node.js copy of the instrumentation hook, says
// routerKind 'Pages Router' even for an App Router handler, and names the
// build entry ('/api/edge/throw/route') instead of the route. The SDK takes
// the runtime from where the hook runs, so the event says `nodejs`.
// Server components, server actions, getServerSideProps and middleware on the
// Edge runtime are reported from inside the sandbox and say `edge`.
const edgeHandlerQuirk = (runtime) => runtime === 'edge';

// ---- server scenarios --------------------------------------------------------

function serverScenarios(runtime) {
  const rt = RUNTIMES[runtime];
  const on = `(${rt.label})`;
  return [
    {
      id: `app-route-throw-${runtime}`,
      title: `App Router route handler throws ${on}`,
      requires: ['onRequestError'],
      async run(ctx) {
        const { t, sink, sid } = ctx;
        t.expectedEvents = 1;
        const res = await request(ctx, `/api/${runtime}/throw`);
        t.equal(res.status, 500, 'response status');
        const [record] = await sink.waitFor(sid);
        const quirk = edgeHandlerQuirk(runtime);
        checkRequestError(t, ctx, record, {
          hookRuntime: quirk ? 'node' : runtime,
          message: 'route boom',
          path: `/api/${runtime}/throw`,
          routerKind: quirk ? 'Pages Router' : 'App Router',
          routePath: quirk ? `/api/${runtime}/throw/route` : `/api/${runtime}/throw`,
          routeType: 'route',
        });
      },
    },
    {
      id: `app-rsc-throw-${runtime}`,
      title: `server component throws during render ${on}`,
      requires: ['onRequestError'],
      async run(ctx) {
        const { t, sink, sid } = ctx;
        t.expectedEvents = 1;
        const res = await request(ctx, `/rsc/${runtime}/throw`);
        t.equal(res.status, 500, 'response status');
        const [record] = await sink.waitFor(sid);
        checkRequestError(t, ctx, record, {
          hookRuntime: runtime,
          message: 'server component boom',
          path: `/rsc/${runtime}/throw`,
          routerKind: 'App Router',
          routePath: `/rsc/${runtime}/throw`,
          routeType: 'render',
        });
        t.equal(record.event.contexts?.nextjs?.render_source, 'react-server-components', 'contexts.nextjs.render_source');
      },
    },
    {
      id: `server-action-throw-${runtime}`,
      title: `server action throws ${on}`,
      requires: ['onRequestError'],
      async run(ctx) {
        const { t, sink, sid } = ctx;
        // The page catches the rejected action call, so the browser reports
        // nothing: the one event is the server's.
        t.expectedEvents = 1;
        await withPage(ctx, `/actions/${runtime}`, async (page) => {
          await page.click('#trigger');
          await page.waitForSelector('#action-result:text("rejected")');
          const [record] = await sink.waitFor(sid);
          checkRequestError(t, ctx, record, {
            hookRuntime: runtime,
            method: 'POST',
            message: 'server action boom',
            path: `/actions/${runtime}`,
            fromBrowser: true,
            routerKind: 'App Router',
            routePath: `/actions/${runtime}`,
            routeType: 'action',
          });
        });
      },
    },
    {
      id: `pages-api-throw-${runtime}`,
      title: `Pages Router API route throws ${on}`,
      requires: ['onRequestError'],
      async run(ctx) {
        const { t, sink, sid } = ctx;
        t.expectedEvents = 1;
        const res = await request(ctx, `/api/pages-${runtime}/throw`);
        t.equal(res.status, 500, 'response status');
        const [record] = await sink.waitFor(sid);
        checkRequestError(t, ctx, record, {
          hookRuntime: edgeHandlerQuirk(runtime) ? 'node' : runtime,
          message: 'pages api boom',
          path: `/api/pages-${runtime}/throw`,
          routerKind: 'Pages Router',
          routePath: `/api/pages-${runtime}/throw`,
          routeType: 'route',
        });
      },
    },
    {
      id: `pages-gssp-throw-${runtime}`,
      title: `getServerSideProps throws ${on}`,
      requires: ['onRequestError'],
      async run(ctx) {
        const { t, sink, sid } = ctx;
        t.expectedEvents = 1;
        const res = await request(ctx, `/gssp-${runtime}`);
        // Not asserted: Next.js answers 500 on the Node.js runtime and 200
        // with the error page on the Edge runtime.
        t.note(`HTTP status of the page: ${res.status}`);
        const [record] = await sink.waitFor(sid);
        checkRequestError(t, ctx, record, {
          hookRuntime: runtime,
          message: 'getServerSideProps boom',
          path: `/gssp-${runtime}`,
          routerKind: 'Pages Router',
          routePath: `/gssp-${runtime}`,
          routeType: 'render',
        });
      },
    },
    {
      id: `app-route-caught-${runtime}`,
      title: `route handler reports a caught error with captureException and answers 200 ${on}`,
      async run(ctx) {
        const { t, sink, sid } = ctx;
        t.expectedEvents = 1;
        const res = await request(ctx, `/api/${runtime}/caught`);
        t.equal(res.status, 200, 'response status');
        const body = JSON.parse(res.body);
        // The response has ended here. The event must arrive all the same.
        const [record] = await sink.waitFor(sid);
        const event = record.event;
        checkEnvelope(t, record);
        checkCommon(t, ctx, event);
        checkServerRuntime(t, event, runtime);
        checkNoPii(t, record);
        t.equal(body.eventId, event.event_id, 'event id returned by captureException');
        const exc = primaryException(event);
        t.equal(event.level, 'error', 'level');
        t.equal(event.exception?.values?.length, 1, 'number of exceptions');
        t.equal(exc?.type, 'TypeError', 'exception type');
        t.equal(exc?.value, `caught boom ${sid}`, 'exception value');
        t.equal(exc?.mechanism, { type: 'generic', handled: true }, 'mechanism');
        checkServerFrames(t, event);
        // Nothing tells the SDK which request it is in: a manual capture has
        // no request data, no route and no Next.js context.
        t.equal(event.request, undefined, 'event.request');
        t.equal(event.transaction, undefined, 'event.transaction');
        t.equal(event.contexts?.nextjs, undefined, 'contexts.nextjs');
      },
    },
    {
      id: `app-route-caught-rethrown-${runtime}`,
      title: `route handler reports an error with captureException and throws it again: one event ${on}`,
      requires: ['onRequestError'],
      async run(ctx) {
        const { t, sink, sid } = ctx;
        // The handler's own report is sent. `onRequestError` gets the same
        // error object afterwards and must not send it a second time. On the
        // Edge runtime the hook runs in the Node.js copy of the SDK (see
        // edgeHandlerQuirk): the mark on the error object tells it too.
        t.expectedEvents = 1;
        const res = await request(ctx, `/api/${runtime}/caught-rethrown`);
        t.equal(res.status, 500, 'response status');
        const [record] = await sink.waitFor(sid);
        const exc = primaryException(record.event);
        checkServerRuntime(t, record.event, runtime);
        t.equal(exc?.value, `caught boom ${sid}`, 'exception value');
        t.equal(exc?.mechanism, { type: 'generic', handled: true }, 'mechanism');
      },
    },
    {
      id: `app-route-message-${runtime}`,
      title: `route handler sends captureMessage with level, tag and breadcrumb and answers 200 ${on}`,
      async run(ctx) {
        const { t, sink, sid } = ctx;
        t.expectedEvents = 1;
        const res = await request(ctx, `/api/${runtime}/message`);
        t.equal(res.status, 200, 'response status');
        const body = JSON.parse(res.body);
        const [record] = await sink.waitFor(sid);
        const event = record.event;
        checkEnvelope(t, record);
        checkCommon(t, ctx, event);
        checkServerRuntime(t, event, runtime);
        checkNoPii(t, record);
        checkNoException(t, event);
        t.equal(body.eventId, event.event_id, 'event id returned by captureMessage');
        t.equal(event.message, `server message ${sid}`, 'message');
        t.equal(event.level, 'warning', 'level');
        t.equal(event.tags, { runtime: rt.tag, deployment: 'fixture', feature: 'checkout' }, 'tags');
        t.equal(event.breadcrumbs?.length, 1, 'number of breadcrumbs');
        const crumb = event.breadcrumbs?.[0] ?? {};
        t.equal(
          { category: crumb.category, message: crumb.message, level: crumb.level },
          { category: 'app', message: `crumb ${sid}`, level: 'info' },
          'breadcrumb',
        );
        t.ok(typeof crumb.timestamp === 'number', 'breadcrumb.timestamp is a number');
      },
    },
  ];
}

// ---- scope per request -----------------------------------------------------------
//
// Two requests overlap on purpose (the fixture makes each wait for the other)
// and set a different user, tag and breadcrumb. Every event must carry the
// data of its own request and nothing of the other one.

/** The user, tag and breadcrumb that the request of `who` set, and the process-wide tag. */
function checkOwnScope(t, record, sid, who, label) {
  const event = record.event;
  t.equal(event.user, { id: who }, `${label}: user`);
  t.equal(event.tags?.who, who, `${label}: tags.who`);
  t.equal(event.tags?.deployment, 'fixture', `${label}: tags.deployment`);
  t.equal((event.breadcrumbs ?? []).map((c) => c.message), [`crumb ${sid} ${who}`], `${label}: breadcrumbs`);
}

/** Nothing that a request set: only the process-wide tag. */
function checkNoRequestScope(t, record, label) {
  const event = record.event;
  t.equal(event.user, undefined, `${label}: user`);
  t.equal(event.tags?.who, undefined, `${label}: tags.who`);
  t.equal(event.tags?.deployment, 'fixture', `${label}: tags.deployment`);
  t.equal(event.breadcrumbs, undefined, `${label}: breadcrumbs`);
}

const eventWith = (records, text) => records.find((r) => r.raw.includes(text));

function scopeScenarios(runtime) {
  const rt = RUNTIMES[runtime];
  const on = `(${rt.label})`;
  return [
    {
      id: `scope-isolation-${runtime}`,
      title: `two overlapping requests keep their own user, tag and breadcrumb ${on}`,
      async run(ctx) {
        const { t, sink, sid } = ctx;
        // On the Node.js runtime the SDK gives every incoming HTTP request its
        // own scope. On the Edge runtime it goes by the request context that
        // Next.js publishes (15.0 and later).
        const isolated = runtime === 'node' || ctx.features.edgeRequestContext;
        const failing = ctx.features.onRequestError;
        t.expectedEvents = failing ? 5 : 3;
        const url = (who) => `${ctx.baseUrl}/api/${runtime}/scope?case=${sid}&who=${who}${failing ? '&fail=1' : ''}`;
        const responses = await Promise.all([ctx.httpRequest(url('alice')), ctx.httpRequest(url('bob'))]);
        const status = failing ? 500 : 200;
        t.equal(responses.map((r) => r.status), [status, status], 'response statuses');
        const records = await sink.waitFor(sid, failing ? 4 : 2);

        for (const who of ['alice', 'bob']) {
          const message = eventWith(records, `scope message ${sid} ${who}`);
          if (!t.ok(message, `no captureMessage event for the request of ${who}`)) continue;
          if (isolated) {
            checkOwnScope(t, message, sid, who, `captureMessage of ${who}`);
          } else {
            // Fail safe: the SDK cannot tell the two requests apart, so it
            // keeps what they set off every event (and warns, see below).
            checkNoRequestScope(t, message, `captureMessage of ${who}`);
          }
          if (!failing) continue;
          const error = eventWith(records, `scope boom ${sid} ${who}`);
          if (!t.ok(error, `no onRequestError event for the request of ${who}`)) continue;
          t.equal(primaryException(error.event)?.mechanism?.type, 'auto.function.nextjs.on_request_error', 'mechanism.type');
          if (runtime === 'node') {
            checkOwnScope(t, error, sid, who, `onRequestError event of ${who}`);
          } else {
            // `next start` reports the error of an Edge route handler through
            // the Node.js copy of the hook (see edgeHandlerQuirk). That copy
            // does not see what the handler set in the Edge sandbox, and must
            // not put anything else in its place.
            checkNoRequestScope(t, error, `onRequestError event of ${who}`);
          }
        }
        if (!isolated) {
          t.includes(ctx.serverLog(), 'cannot tell which request is running', 'server log');
        }

        // A later request that sets nothing must not inherit anything.
        const res = await ctx.httpRequest(`${ctx.baseUrl}/api/${runtime}/scope?case=${sid}`);
        t.equal(res.status, 200, 'response status of the later request');
        const [later] = await sink.waitFor(`scope message ${sid} anonymous`);
        checkNoRequestScope(t, later, 'event of a later request that set nothing');
      },
    },
    {
      id: `scope-isolation-rsc-${runtime}`,
      title: `two overlapping server component renders: each onRequestError event has its own user ${on}`,
      requires: runtime === 'edge' ? ['onRequestError', 'edgeRequestContext'] : ['onRequestError'],
      async run(ctx) {
        const { t, sink, sid } = ctx;
        t.expectedEvents = 2;
        const url = (who) => `${ctx.baseUrl}/rsc/${runtime}/scope?case=${sid}&who=${who}`;
        await Promise.all([ctx.httpRequest(url('alice')), ctx.httpRequest(url('bob'))]);
        const records = await sink.waitFor(sid, 2);
        for (const who of ['alice', 'bob']) {
          const error = eventWith(records, `scope render boom ${sid} ${who}`);
          if (!t.ok(error, `no onRequestError event for the request of ${who}`)) continue;
          checkServerRuntime(t, error.event, runtime);
          t.equal(primaryException(error.event)?.mechanism?.type, 'auto.function.nextjs.on_request_error', 'mechanism.type');
          t.equal(error.event.user, { id: who }, `onRequestError event of ${who}: user`);
          t.equal(error.event.tags?.who, who, `onRequestError event of ${who}: tags.who`);
        }
      },
    },
    {
      id: `scope-with-scope-${runtime}`,
      title: `withScope around a handler keeps its data across await, apart from an overlapping request ${on}`,
      async run(ctx) {
        const { t, sink, sid } = ctx;
        t.expectedEvents = 2;
        const url = (who) => `${ctx.baseUrl}/api/${runtime}/scope-wrapped?case=${sid}&who=${who}`;
        const responses = await Promise.all([ctx.httpRequest(url('alice')), ctx.httpRequest(url('bob'))]);
        t.equal(responses.map((r) => r.status), [200, 200], 'response statuses');
        const records = await sink.waitFor(sid, 2);
        for (const who of ['alice', 'bob']) {
          const message = eventWith(records, `wrapped scope message ${sid} ${who}`);
          if (!t.ok(message, `no captureMessage event for the request of ${who}`)) continue;
          checkServerRuntime(t, message.event, runtime);
          checkOwnScope(t, message, sid, who, `captureMessage of ${who}`);
        }
      },
    },
  ];
}

const repeatedScenarios = [
  {
    id: 'server-repeated-error',
    title: 'three requests that fail with the same error produce three events',
    requires: ['onRequestError'],
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 3;
      for (let i = 0; i < 3; i++) {
        const res = await ctx.httpRequest(`${ctx.baseUrl}/api/node/throw?case=${sid}`);
        t.equal(res.status, 500, `response status of request ${i + 1}`);
      }
      const records = await sink.waitFor(sid, 3, 5_000);
      t.equal(new Set(records.map((r) => r.event.event_id)).size, 3, 'distinct event ids');
    },
  },
  {
    id: 'server-repeated-message',
    title: 'three requests that send the same captureMessage produce three events',
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 3;
      for (let i = 0; i < 3; i++) {
        const res = await ctx.httpRequest(`${ctx.baseUrl}/api/node/message?case=${sid}`);
        t.equal(res.status, 200, `response status of request ${i + 1}`);
      }
      await sink.waitFor(sid, 3, 5_000);
    },
  },
];

// ---- slow ingest -------------------------------------------------------------------
//
// Next.js awaits `onRequestError` before it answers a failing route handler,
// API route or Pages Router page. The hook must not wait for the ingest, and
// the event must arrive all the same.

const SLOW_INGEST_MS = 1_500;
// Far below the delay of the sink, far above what a response takes (some 20 ms).
const PROMPT_RESPONSE_MS = 750;

async function timedRequest(ctx, pathname, sid) {
  const started = Date.now();
  const res = await request(ctx, pathname, { sid });
  return { res, ms: Date.now() - started };
}

function slowIngestScenario(runtime, cases) {
  const rt = RUNTIMES[runtime];
  return {
    id: `server-slow-ingest-${runtime}`,
    title: `a slow ingest does not hold failing responses back, and the events are delivered (${rt.label})`,
    requires: runtime === 'edge' ? ['onRequestError', 'edgeRequestContext'] : ['onRequestError'],
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = cases.length;
      sink.setResponseDelay(SLOW_INGEST_MS);
      try {
        for (const { name, path } of cases) {
          const { res, ms } = await timedRequest(ctx, path, `${sid}-${name}`);
          t.ok(res.status >= 200, `${name}: no response`);
          t.ok(ms < PROMPT_RESPONSE_MS, `${name}: the response took ${ms} ms while the ingest needs ${SLOW_INGEST_MS} ms to answer`);
        }
        // Every delivery completes: the sink answered and the SDK was still
        // there to read the answer.
        const records = await sink.waitForAnswered(sid, cases.length, SLOW_INGEST_MS + 8_000);
        for (const { name, hookRuntime } of cases) {
          const record = eventWith(records, `${sid}-${name}`);
          if (!t.ok(record, `${name}: no event`)) continue;
          t.equal(primaryException(record.event)?.mechanism?.type, 'auto.function.nextjs.on_request_error', `${name}: mechanism.type`);
          t.equal(record.event.tags?.runtime, RUNTIMES[hookRuntime].tag, `${name}: tags.runtime`);
        }
      } finally {
        sink.setResponseDelay(0);
      }
    },
  };
}

const slowIngestScenarios = [
  slowIngestScenario('node', [
    { name: 'route', path: '/api/node/throw', hookRuntime: 'node' },
    { name: 'pages-api', path: '/api/pages-node/throw', hookRuntime: 'node' },
    { name: 'gssp', path: '/gssp-node', hookRuntime: 'node' },
  ]),
  // On the Edge runtime the hook hands the delivery to the `waitUntil` of the
  // request (Next.js 15 and later) instead of waiting for it.
  slowIngestScenario('edge', [
    { name: 'gssp', path: '/gssp-edge', hookRuntime: 'edge' },
    { name: 'middleware', path: '/mw/throw', hookRuntime: 'edge' },
    { name: 'rsc', path: '/rsc/edge/throw', hookRuntime: 'edge' },
  ]),
];

const wrongEntryScenarios = [
  {
    id: 'server-capture-via-client-entry',
    title: 'captureMessage imported from @monitorio/browser/nextjs in a route handler sends nothing and says so once',
    async run(ctx) {
      const { t } = ctx;
      // The client entry reports from the browser only. Used in server code
      // it returns null; it must not do that silently.
      t.expectedEvents = 0;
      // The Edge route exists only where the build accepts it (matrix.mjs,
      // `clientEntryOnEdge`): the webpack build of Next.js 14 and 15 fails on it.
      const runtimes = ctx.features.clientEntryOnEdge ? ['node', 'edge'] : ['node'];
      if (runtimes.length === 1) t.note('Edge runtime not checked: ' + FEATURES.clientEntryOnEdge);
      for (const runtime of runtimes) {
        for (let i = 0; i < 2; i++) {
          const res = await ctx.httpRequest(`${ctx.baseUrl}/api/${runtime}/client-entry?case=${ctx.sid}`);
          t.equal(res.status, 200, `response status (${runtime})`);
          t.equal(JSON.parse(res.body).eventId, null, `event id returned by captureMessage (${runtime})`);
        }
      }
      const warnings = ctx
        .serverLog()
        .split('\n')
        .filter((line) => line.includes('[monitorio-browser/nextjs] captureMessage() was called on the server'));
      // One per runtime: the Node.js server and the Edge sandbox each load their own copy.
      t.equal(warnings.length, runtimes.length, 'warnings in the server log');
      for (const line of warnings) {
        t.includes(line, "'@monitorio/browser/nextjs/server'", 'the warning names the server entry');
      }
    },
  },
];

// ---- errors outside the request ----------------------------------------------------

const waitForLog = async (ctx, text, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!ctx.serverLog().includes(text) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return ctx.serverLog().includes(text);
};

const detachedScenarios = [
  {
    id: 'server-uncaught-timer',
    title: 'a timer that throws after the response is reported, and Next.js goes on as before (Node.js runtime)',
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 1;
      const res = await ctx.httpRequest(`${ctx.baseUrl}/api/node/detached?case=${sid}&kind=timer`);
      t.equal(res.status, 200, 'response status');
      const [record] = await sink.waitFor(sid);
      const event = record.event;
      checkEnvelope(t, record);
      checkCommon(t, ctx, event);
      checkServerRuntime(t, event, 'node');
      const exc = primaryException(event);
      t.equal(exc?.type, 'Error', 'exception type');
      t.equal(exc?.value, `detached timer boom ${sid}`, 'exception value');
      t.equal(exc?.mechanism, { type: 'auto.node.onuncaughtexception', handled: false }, 'mechanism');
      checkServerFrames(t, event);
      // The SDK only observes. Next.js still logs the error itself and the
      // server still answers.
      t.ok(await waitForLog(ctx, `detached timer boom ${sid}`), 'Next.js did not log the uncaught exception');
      const after = await ctx.httpRequest(`${ctx.baseUrl}/`);
      t.equal(after.status, 200, 'response status of a request after the uncaught exception');
    },
  },
  {
    id: 'server-unhandled-rejection',
    title: 'an unhandled rejection after the response is left to Next.js: no event (Node.js runtime)',
    async run(ctx) {
      const { t, sid } = ctx;
      // Next.js logs unhandled rejections and goes on. Node.js has no way to
      // observe them without taking part in that decision, so the SDK stays out.
      t.expectedEvents = 0;
      const res = await ctx.httpRequest(`${ctx.baseUrl}/api/node/detached?case=${sid}&kind=rejection`);
      t.equal(res.status, 200, 'response status');
      t.ok(await waitForLog(ctx, `detached rejection boom ${sid}`), 'Next.js did not log the unhandled rejection');
      const after = await ctx.httpRequest(`${ctx.baseUrl}/`);
      t.equal(after.status, 200, 'response status of a request after the unhandled rejection');
    },
  },
];

const controlFlowScenarios = [
  {
    id: 'app-not-found',
    title: 'notFound() in a server component is not reported',
    async run(ctx) {
      const { t } = ctx;
      t.expectedEvents = 0;
      const res = await request(ctx, '/control/not-found');
      t.equal(res.status, 404, 'response status');
    },
  },
  {
    id: 'app-redirect',
    title: 'redirect() in a server component is not reported',
    async run(ctx) {
      const { t } = ctx;
      t.expectedEvents = 0;
      const res = await request(ctx, '/control/redirect');
      t.equal(res.status, 307, 'response status');
      t.equal(res.headers.location, '/', 'Location header');
    },
  },
];

const middlewareScenarios = [
  {
    id: 'middleware-throw-edge',
    title: 'middleware.ts throws (Edge runtime)',
    requires: ['onRequestError'],
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 1;
      const res = await request(ctx, '/mw/throw');
      t.equal(res.status, 500, 'response status');
      const [record] = await sink.waitFor(sid);
      // What Next.js reports for middleware: not the requested path, and
      // 'Pages Router' whichever router the application uses. Next.js 16
      // renamed middleware to proxy and reports it under the new name.
      const name = ctx.major >= 16 ? 'proxy' : 'middleware';
      checkRequestError(t, ctx, record, {
        hookRuntime: 'edge',
        message: 'middleware boom',
        path: '/mw/throw',
        routerKind: 'Pages Router',
        routePath: `/${name}`,
        routeType: name,
      });
    },
  },
];

// ---- browser scenarios -------------------------------------------------------

/**
 * Opens a page of the application in a fresh browser context, waits until
 * React has hydrated it, runs `fn`, then waits for the network to go idle so
 * that a late duplicate event would still reach the sink before the page
 * closes.
 */
async function withPage(ctx, pathname, fn, { waitForHydration = true, fragment = '' } = {}) {
  const browser = await ctx.browser();
  const context = await browser.newContext();
  await context.addCookies([{ name: 'session', value: SECRETS.cookie, url: ctx.baseUrl }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const consoleLines = [];
  page.on('console', (msg) => consoleLines.push(`[${msg.type()}] ${msg.text()}`));
  page.on('pageerror', (err) => consoleLines.push(`[pageerror] ${err.message}`));
  try {
    const response = await page.goto(`${ctx.baseUrl}${pathname}?case=${ctx.sid}${fragment}`);
    if (waitForHydration) await page.waitForSelector('html[data-hydrated="true"]', { state: 'attached' });
    const result = await fn(page, response, consoleLines);
    await page.waitForLoadState('networkidle');
    return result;
  } catch (err) {
    err.message += `\nbrowser console:\n  ${consoleLines.slice(-15).join('\n  ') || '(empty)'}`;
    throw err;
  } finally {
    await context.close();
  }
}

/**
 * What every event from the browser carries. `router` says which React the
 * page runs on: the App Router uses the React build that ships inside Next.js,
 * the Pages Router uses the installed `react` package.
 */
function checkBrowserEvent(t, ctx, record, pathname, { router = 'app', fragment = '' } = {}) {
  const event = record.event;
  checkEnvelope(t, record);
  checkCommon(t, ctx, event);
  t.equal(event.platform, 'javascript', 'platform');
  t.equal(event.tags?.runtime, 'browser', 'tags.runtime');
  // Without sendDefaultPii the query keeps its names and loses its values.
  t.equal(event.request?.url, `${ctx.baseUrl}${pathname}?case=[Filtered]${fragment}`, 'request.url');
  t.match(event.request?.headers?.['User-Agent'], /Chrome/, 'request.headers.User-Agent');
  t.ok(!record.raw.includes(SECRETS.cookie), 'the envelope contains the value of the browser cookie');
  t.equal(event.user, undefined, 'event.user');
  for (const name of ['React', 'Nextjs', 'GlobalHandlers']) {
    t.ok(event.sdk?.integrations?.includes(name), `sdk.integrations contains ${name}`);
  }
  if (router === 'pages') {
    t.equal(event.contexts?.react?.version, ctx.installed.react, 'contexts.react.version');
  } else {
    const reactMajor = ctx.installed.react.split('.')[0];
    t.match(event.contexts?.react?.version, new RegExp(`^${reactMajor}\\.`), 'contexts.react.version');
  }
  t.equal(event.contexts?.browser?.name, 'HeadlessChrome', 'contexts.browser.name');
  t.equal(record.headers.origin, ctx.baseUrl, 'Origin header of the browser request');
}

/** At least one in-app frame must point into the application's client bundle. */
function checkBrowserFrames(t, ctx, event) {
  const frames = primaryException(event)?.stacktrace?.frames ?? [];
  const inBundle = frames.filter((f) => f.in_app && (f.filename ?? '').startsWith(`${ctx.baseUrl}/_next/static/`));
  t.ok(
    inBundle.length > 0,
    `no in-app frame points into the client bundle (${ctx.baseUrl}/_next/static/...): ${JSON.stringify(frames.map((f) => f.filename))}`,
  );
}

// An error thrown in a React event handler is not caught by React: it reaches
// `window.onerror`, with React 18 and with React 19.
const HANDLER_ERROR_MECHANISM = { type: 'auto.browser.global_handlers.onerror', handled: false };

const browserScenarios = [
  {
    id: 'ssr-client-entry',
    title: 'a server-rendered page whose components import the client entry renders',
    async run(ctx) {
      const { t, sid } = ctx;
      t.expectedEvents = 0;
      const res = await request(ctx, '/ssr');
      t.equal(res.status, 200, 'response status');
      t.includes(res.body, 'server rendered', 'HTML');
      t.includes(res.body, sid, 'HTML');
      t.includes(res.body, 'capture a message', 'HTML of the client component');
    },
  },
  {
    id: 'client-handler-throw',
    title: 'client component throws in an event handler',
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 1;
      await withPage(ctx, '/client/handler', async (page) => {
        await page.click('#trigger');
        const [record] = await sink.waitFor(sid);
        const event = record.event;
        checkBrowserEvent(t, ctx, record, '/client/handler');
        const exc = primaryException(event);
        t.equal(event.level, 'error', 'level');
        t.equal(exc?.type, 'Error', 'exception type');
        t.equal(exc?.value, `handler boom ${sid}`, 'exception value');
        t.equal(exc?.mechanism, HANDLER_ERROR_MECHANISM, 'mechanism');
        checkBrowserFrames(t, ctx, event);
        const debugIds = (event.debug_meta?.images ?? []).map((img) => img.debug_id).filter(Boolean);
        t.ok(debugIds.length > 0, 'event.debug_meta.images carries at least one debug_id');
        for (const id of debugIds) {
          t.ok(ctx.uploadedDebugIds.has(id.toLowerCase()), `debug_id ${id} matches an uploaded source map`);
        }
      });
    },
  },
  {
    id: 'client-render-boundary',
    title: "client component throws during render inside the SDK's ErrorBoundary",
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 1;
      await withPage(ctx, '/client/boundary', async (page) => {
        await page.click('#trigger');
        const fallback = await page.waitForSelector('#boundary-fallback');
        const [record] = await sink.waitFor(sid);
        const event = record.event;
        checkBrowserEvent(t, ctx, record, '/client/boundary');
        const exc = primaryException(event);
        t.equal(event.level, 'error', 'level');
        t.equal(exc?.type, 'Error', 'exception type');
        t.equal(exc?.value, `render boom ${sid}`, 'exception value');
        // README: handled = props.handled ?? Boolean(props.fallback); the page passes a fallback.
        t.equal(exc?.mechanism?.type, 'auto.function.react.error_boundary', 'mechanism.type');
        t.equal(exc?.mechanism?.handled, true, 'mechanism.handled');
        checkBrowserFrames(t, ctx, event);
        t.equal(await fallback.getAttribute('data-event-id'), event.event_id, 'eventId passed to the fallback');
        // The component stack travels as a second, chained exception.
        t.equal(
          event.exception?.values?.map((v) => v.type),
          ['React ErrorBoundary Error', 'Error'],
          'exception chain',
        );
      });
    },
  },
  {
    id: 'client-render-error-file',
    title: 'client component throws during render and app/error.tsx reports it',
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 1;
      await withPage(ctx, '/client/render', async (page) => {
        await page.click('#trigger');
        await page.waitForSelector('#app-error');
        const [record] = await sink.waitFor(sid);
        const event = record.event;
        checkBrowserEvent(t, ctx, record, '/client/render');
        const exc = primaryException(event);
        t.equal(event.level, 'error', 'level');
        t.equal(exc?.type, 'Error', 'exception type');
        t.equal(exc?.value, `render boom ${sid}`, 'exception value');
        // The README's error.js calls captureException(error): a manual
        // capture, so the event says handled although the page was replaced.
        t.equal(exc?.mechanism, { type: 'generic', handled: true }, 'mechanism');
        checkBrowserFrames(t, ctx, event);
      });
    },
  },
  {
    id: 'client-render-global-error',
    title: 'root layout throws during render and app/global-error.tsx reports it',
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 1;
      await withPage(ctx, '/client/message', async (page) => {
        await page.click('#layout-bomb');
        await page.waitForSelector('#global-error');
        const [record] = await sink.waitFor(sid);
        const event = record.event;
        checkBrowserEvent(t, ctx, record, '/client/message');
        const exc = primaryException(event);
        t.equal(event.level, 'error', 'level');
        t.equal(exc?.type, 'Error', 'exception type');
        t.equal(exc?.value, `layout render boom ${sid}`, 'exception value');
        t.equal(exc?.mechanism, { type: 'generic', handled: true }, 'mechanism');
        checkBrowserFrames(t, ctx, event);
      });
    },
  },
  {
    id: 'client-unhandled-rejection',
    title: 'unhandled promise rejection in the browser',
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 1;
      await withPage(ctx, '/client/rejection', async (page) => {
        await page.click('#trigger');
        const [record] = await sink.waitFor(sid);
        const event = record.event;
        checkBrowserEvent(t, ctx, record, '/client/rejection');
        const exc = primaryException(event);
        t.equal(event.level, 'error', 'level');
        t.equal(exc?.type, 'Error', 'exception type');
        t.equal(exc?.value, `rejection boom ${sid}`, 'exception value');
        t.equal(exc?.mechanism?.type, 'auto.browser.global_handlers.onunhandledrejection', 'mechanism.type');
        t.equal(exc?.mechanism?.handled, false, 'mechanism.handled');
        checkBrowserFrames(t, ctx, event);
      });
    },
  },
  {
    id: 'client-capture-message',
    title: 'captureMessage from a client component',
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 1;
      await withPage(ctx, '/client/message', async (page) => {
        await page.click('#trigger');
        const [record] = await sink.waitFor(sid);
        const event = record.event;
        checkBrowserEvent(t, ctx, record, '/client/message');
        checkNoException(t, event);
        t.equal(event.message, `client message ${sid}`, 'message');
        t.equal(event.level, 'warning', 'level');
        t.equal(event.tags?.feature, 'cart', 'tags.feature');
      });
    },
  },
  {
    id: 'client-router-transition',
    title: 'client navigation leaves one navigation breadcrumb per navigation',
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 1;
      await withPage(ctx, '/client/nav', async (page) => {
        // A link (push), then back and forward (traverse).
        await page.click('#nav-link');
        await page.waitForSelector('#nav-target');
        await page.goBack();
        await page.waitForSelector('#nav-link');
        await page.goForward();
        await page.waitForSelector('#nav-target');
        await page.click('#trigger');
        const [record] = await sink.waitFor(sid);
        const event = record.event;
        checkBrowserEvent(t, ctx, record, '/client/nav/target');
        t.equal(event.message, `client message ${sid}`, 'message');
        const nav = (event.breadcrumbs ?? []).filter((c) => c.category === 'navigation');
        // Without sendDefaultPii the query keeps its names and loses its values.
        const home = '/client/nav?case=[Filtered]';
        const target = '/client/nav/target?case=[Filtered]';
        // Where the application exports `onRouterTransitionStart`, the
        // breadcrumb comes from that hook and says what kind of navigation it
        // was. The SDK's own history instrumentation sees the same navigation
        // and must not add a second breadcrumb. Without the hook (before
        // Next.js 15.3) the history instrumentation is the only source.
        const type = (navigationType) => (ctx.features.instrumentationClient ? { navigationType } : {});
        t.equal(
          nav.map((c) => c.data),
          [
            { from: home, to: target, ...type('push') },
            { from: target, to: home, ...type('traverse') },
            { from: home, to: target, ...type('traverse') },
          ],
          'navigation breadcrumbs',
        );
      });
    },
  },
  {
    id: 'pages-client-handler-throw',
    title: 'Pages Router page throws in an event handler',
    requires: ['instrumentationClient'],
    async run(ctx) {
      const { t, sink, sid } = ctx;
      t.expectedEvents = 1;
      await withPage(ctx, '/pages-client', async (page) => {
        await page.click('#trigger');
        const [record] = await sink.waitFor(sid);
        const event = record.event;
        checkBrowserEvent(t, ctx, record, '/pages-client', { router: 'pages' });
        const exc = primaryException(event);
        t.equal(exc?.value, `pages handler boom ${sid}`, 'exception value');
        t.equal(exc?.mechanism, HANDLER_ERROR_MECHANISM, 'mechanism');
        checkBrowserFrames(t, ctx, event);
      });
    },
  },
  {
    id: 'rsc-throw-in-browser',
    title: 'server component error in a browser with app/error.tsx: one event',
    async run(ctx) {
      const { t, sink, sid } = ctx;
      // The browser gets a copy of the error from Next.js (with a `digest`;
      // production builds replace the message), shows app/error.tsx, and the
      // README's error.js passes that copy to captureException.
      t.expectedEvents = 1;
      await withPage(
        ctx,
        '/rsc/node/throw',
        async (page, response) => {
          t.equal(response.status(), 500, 'response status');
          await page.waitForSelector('#app-error');
          const [record] = await sink.waitFor(sid);
          if (ctx.features.onRequestError) {
            // The server has reported the real error: the browser entry does
            // not send the copy.
            checkRequestError(t, ctx, record, {
              hookRuntime: 'node',
              message: 'server component boom',
              path: '/rsc/node/throw',
              fromBrowser: true,
              routerKind: 'App Router',
              routePath: '/rsc/node/throw',
              routeType: 'render',
            });
            return;
          }
          // Next.js 14 has no `onRequestError`: the copy is the only report.
          checkBrowserEvent(t, ctx, record, '/rsc/node/throw', { fragment: `#${sid}` });
          const exc = primaryException(record.event);
          t.equal(exc?.type, 'Error', 'exception type');
          t.match(exc?.value, /^An error occurred in the Server Components render\./, 'exception value');
          t.equal(exc?.mechanism, { type: 'generic', handled: true }, 'mechanism');
        },
        // A production build replaces the message of the copy, and the query
        // value is not sent (sendDefaultPii is off). The fragment, which the
        // SDK sends as it is, carries the scenario id to the sink.
        { waitForHydration: false, fragment: `#${ctx.sid}` },
      );
    },
  },
  {
    id: 'server-action-unhandled-in-browser',
    title: 'server action throws and the page does not catch the rejection: one event',
    requires: ['onRequestError'],
    async run(ctx) {
      const { t, sink, sid } = ctx;
      // The rejected action call reaches `unhandledrejection` in the browser
      // with the same kind of copy. Only the server's event is sent.
      t.expectedEvents = 1;
      await withPage(ctx, '/actions/unhandled', async (page) => {
        const rejected = page.waitForEvent('pageerror');
        await page.click('#trigger');
        await rejected;
        const [record] = await sink.waitFor(sid);
        checkRequestError(t, ctx, record, {
          hookRuntime: 'node',
          method: 'POST',
          message: 'server action boom',
          path: '/actions/unhandled',
          fromBrowser: true,
          routerKind: 'App Router',
          routePath: '/actions/unhandled',
          routeType: 'action',
        });
      });
    },
  },
];

// ---- RUM scenarios -----------------------------------------------------------

/**
 * `useMonitorio` from `@monitorio/browser/nextjs/rum` follows the History API. A link (push),
 * then back and forward (traverse), must each leave exactly one Pageview, and RUM must send
 * nothing else. The RUM events reach the same sink at `/api/rum/events`.
 */
function rumNavigation(home, target) {
  return async function run(ctx) {
    const { t, sink, sid } = ctx;
    t.expectedEvents = 4;
    await withPage(ctx, home, async (page) => {
      await sink.waitFor(sid, 1);
      await page.click('#rum-link');
      await page.waitForSelector('#rum-target');
      await sink.waitFor(sid, 2);
      await page.goBack();
      await page.waitForSelector('#rum-home');
      await sink.waitFor(sid, 3);
      await page.goForward();
      await page.waitForSelector('#rum-target');
      const records = await sink.waitFor(sid, 4);

      t.equal(records.map((r) => r.path), Array(4).fill('/api/rum/events'), 'the path of each request');
      const events = records.map((r) => JSON.parse(r.raw));
      t.equal(events.map((e) => e.event_name), Array(4).fill('Pageview'), 'event names');
      t.equal(
        events.map((e) => new URL(e.url).pathname + new URL(e.url).search),
        [home, target, home, target].map((pathname) => `${pathname}?case=${sid}`),
        'one Pageview for each navigation, in order',
      );
      t.equal(events.map((e) => e.client_key), Array(4).fill('c'.repeat(32)), 'client key');
      t.ok(typeof events[0].page_load_total === 'number', 'the first Pageview has the navigation timings');
      t.ok(!('page_load_total' in events[1]), 'a client navigation has no navigation timings');
    });
  };
}

const rumScenarios = [
  {
    id: 'rum-app-router-navigation',
    title: 'useMonitorio sends one Pageview per App Router navigation',
    run: rumNavigation('/rum', '/rum/target'),
  },
  {
    id: 'rum-pages-router-navigation',
    title: 'useMonitorio sends one Pageview per Pages Router navigation',
    run: rumNavigation('/rum-pages', '/rum-pages-target'),
  },
];

export const scenarios = [
  ...serverScenarios('node'),
  ...serverScenarios('edge'),
  ...scopeScenarios('node'),
  ...scopeScenarios('edge'),
  ...repeatedScenarios,
  ...slowIngestScenarios,
  ...wrongEntryScenarios,
  ...detachedScenarios,
  ...middlewareScenarios,
  ...controlFlowScenarios,
  ...browserScenarios,
  ...rumScenarios,
];
