import { NextResponse, type NextRequest } from 'next/server';

// Middleware on the Edge runtime. Next.js 16 calls this file `proxy.ts` and
// runs it on the Node.js runtime; `middleware.ts` still works there
// (deprecated) and is kept because Next.js does not call `onRequestError`
// when a `proxy.ts` throws (see ../matrix.mjs).
export function middleware(request: NextRequest) {
  if (request.nextUrl.pathname === '/mw/throw') {
    throw new Error(`middleware boom ${request.nextUrl.searchParams.get('case')}`);
  }
  return NextResponse.next();
}

export const config = { matcher: ['/mw/:path*'] };
