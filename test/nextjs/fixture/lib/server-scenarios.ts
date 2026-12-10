// Request handlers shared by the Node.js and the Edge variant of each route.
// The route files only re-export them and pick the runtime.
import * as Cronitor from 'cronitor-browser/nextjs/server';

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
    eventId = Cronitor.captureException(err);
  }
  return Response.json({ ok: true, eventId });
}

export async function messageRoute(request: Request): Promise<Response> {
  const id = caseOf(request);
  const eventId = Cronitor.withScope((scope) => {
    scope.setTag('feature', 'checkout');
    Cronitor.addBreadcrumb({ category: 'app', message: `crumb ${id}`, level: 'info' });
    return Cronitor.captureMessage(`server message ${id}`, 'warning');
  });
  return Response.json({ ok: true, eventId });
}
