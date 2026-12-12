// Request handlers shared by the Node.js and the Edge variant of each route.
// The route files only re-export them and pick the runtime.
import * as Monitorio from '@monitorio/browser/nextjs/server';

export function caseOf(request: Request): string {
  return new URL(request.url).searchParams.get('case') ?? 'no-case';
}

function failingOperation(id: string): never {
  throw new TypeError(`caught boom ${id}`);
}

export async function throwingRoute(request: Request): Promise<Response> {
  throw new Error(`route boom ${caseOf(request)}`);
}

export async function caughtRoute(request: Request): Promise<Response> {
  const id = caseOf(request);
  let eventId: string | null = null;
  try {
    failingOperation(id);
  } catch (err) {
    eventId = Monitorio.captureException(err);
  }
  return Response.json({ ok: true, eventId });
}

// Reports the error itself, then lets it go on to Next.js, which hands the
// same error object to `onRequestError`.
export async function caughtAndRethrownRoute(request: Request): Promise<Response> {
  try {
    failingOperation(caseOf(request));
  } catch (err) {
    Monitorio.captureException(err);
    throw err;
  }
}

export async function messageRoute(request: Request): Promise<Response> {
  const id = caseOf(request);
  const eventId = Monitorio.withScope((scope) => {
    scope.setTag('feature', 'checkout');
    Monitorio.addBreadcrumb({ category: 'app', message: `crumb ${id}`, level: 'info' });
    return Monitorio.captureMessage(`server message ${id}`, 'warning');
  });
  return Response.json({ ok: true, eventId });
}

// ---- scope per request ---------------------------------------------------------

type Meeting = { arrived: number; open: Promise<void>; release: () => void };
const meetings: Map<string, Meeting> = ((globalThis as { __scopeMeetings?: Map<string, Meeting> }).__scopeMeetings ??=
  new Map());

/** Resolves once two requests with the same key have called it: the two overlap on purpose. */
export function meet(key: string): Promise<void> {
  let meeting = meetings.get(key);
  if (!meeting) {
    let release!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    meeting = { arrived: 0, open, release };
    meetings.set(key, meeting);
  }
  meeting.arrived += 1;
  if (meeting.arrived >= 2) meeting.release();
  return meeting.open;
}

/** Sets the user and a tag in a helper, after an await: the way an application reads a session. */
export async function identify(who: string): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
  Monitorio.setUser({ id: who });
  Monitorio.setTag('who', who);
}

// A request with `who` sets its own user, tag and breadcrumb, waits until the
// other request with the same case id has done the same, then captures a
// message and (with `fail`) throws. A request without `who` sets nothing.
export async function scopeRoute(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const id = caseOf(request);
  const who = url.searchParams.get('who');
  if (who) {
    await identify(who);
    Monitorio.addBreadcrumb({ category: 'app', message: `crumb ${id} ${who}` });
    await meet(id);
  }
  Monitorio.captureMessage(`scope message ${id} ${who ?? 'anonymous'}`);
  if (url.searchParams.get('fail')) throw new Error(`scope boom ${id} ${who}`);
  return Response.json({ ok: true });
}

// The same with an explicit scope: what the README tells an application to do
// where the SDK cannot tell requests apart on its own.
export function wrappedScopeRoute(request: Request): Promise<Response> {
  return Monitorio.withScope(async (scope) => {
    const id = caseOf(request);
    const who = new URL(request.url).searchParams.get('who') ?? 'nobody';
    scope.setTag('who', who);
    Monitorio.setUser({ id: who });
    Monitorio.addBreadcrumb({ category: 'app', message: `crumb ${id} ${who}` });
    await meet(`wrapped ${id}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    Monitorio.captureMessage(`wrapped scope message ${id} ${who}`);
    return Response.json({ ok: true });
  });
}

// ---- errors outside the request --------------------------------------------------

// Answers 200 and leaves work behind that fails after the response: a timer
// that throws, or a promise that rejects with nothing awaiting it. Next.js
// does not pass either to `onRequestError`.
export async function detachedRoute(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const id = caseOf(request);
  if (url.searchParams.get('kind') === 'rejection') {
    setTimeout(() => {
      void Promise.reject(new Error(`detached rejection boom ${id}`));
    }, 10);
  } else {
    setTimeout(() => {
      throw new Error(`detached timer boom ${id}`);
    }, 10);
  }
  return Response.json({ ok: true });
}
