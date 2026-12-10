// Server component that throws during render. Shared by the Node.js and the
// Edge page.
import { identify, meet } from './server-scenarios';

type SearchParams = Record<string, string | string[] | undefined>;

export async function ThrowingServerComponent({
  searchParams,
}: {
  // A promise from Next.js 15 on. Next.js 14 passes a plain object, which
  // `await` returns unchanged.
  searchParams: Promise<SearchParams>;
}): Promise<never> {
  const params = await searchParams;
  throw new Error(`server component boom ${String(params.case)}`);
}

// Server component that sets the user of its request, waits until the other
// request with the same case id has set its own, then throws during render.
export async function ScopedThrowingServerComponent({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}): Promise<never> {
  const params = await searchParams;
  const who = String(params.who);
  await identify(who);
  await meet(`render ${String(params.case)}`);
  throw new Error(`scope render boom ${String(params.case)} ${who}`);
}
