// A route handler that imports a capture function from the client entry
// (`cronitor-browser/nextjs`, the one the README uses in app/error.js)
// instead of `cronitor-browser/nextjs/server`.
import { captureMessage } from 'cronitor-browser/nextjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const id = new URL(request.url).searchParams.get('case');
  const eventId = captureMessage(`client entry message ${id}`);
  return Response.json({ ok: true, eventId });
}
