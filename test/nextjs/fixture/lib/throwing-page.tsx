// Server component that throws during render. Shared by the Node.js and the
// Edge page.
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
