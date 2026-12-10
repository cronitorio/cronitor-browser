import { redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';

// `redirect()` throws a control-flow error inside Next.js. It is not an
// application error and must not become an event.
export default function Page() {
  redirect('/');
}
