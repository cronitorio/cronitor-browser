import type { NextRequest } from 'next/server';

export const config = { runtime: 'edge' };

export default function handler(req: NextRequest) {
  throw new Error(`pages api boom ${req.nextUrl.searchParams.get('case')}`);
}
