import { RumLink } from '../../components/rum';

export default function Page() {
  return (
    <>
      <h1 id="rum-home">RUM home</h1>
      <RumLink id="rum-link" to="/rum/target" />
    </>
  );
}
