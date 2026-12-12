// Rendered on the server for every request. The client components below import
// `@monitorio/browser/nextjs`, so this proves that the client entry can be
// loaded during server-side rendering.
import { CaptureMessage, ThrowInRenderWithBoundary } from '../../components/client-scenarios';

export const dynamic = 'force-dynamic';

export default async function Page({
  searchParams,
}: {
  // A promise from Next.js 15 on. Next.js 14 passes a plain object, which
  // `await` returns unchanged.
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  return (
    <>
      <h1 id="ssr">server rendered {String(params.case)}</h1>
      <CaptureMessage />
      <ThrowInRenderWithBoundary />
    </>
  );
}
