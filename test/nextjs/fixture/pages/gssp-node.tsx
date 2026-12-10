import type { GetServerSideProps } from 'next';

export const getServerSideProps: GetServerSideProps = async (context) => {
  throw new Error(`getServerSideProps boom ${String(context.query.case)}`);
};

export default function Page() {
  return <p>never rendered</p>;
}
