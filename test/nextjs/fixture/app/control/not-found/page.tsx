import { notFound } from 'next/navigation';

export const dynamic = 'force-dynamic';

// `notFound()` throws a control-flow error inside Next.js. It is not an
// application error and must not become an event.
export default function Page() {
  notFound();
}
