import { useEffect } from 'react';
import { Rum, RumLink } from '../components/rum';

// Pages Router page with RUM. There is no `_app`, so each page calls the hook.
export default function Page() {
  useEffect(() => {
    document.documentElement.dataset.hydrated = 'true';
  }, []);
  return (
    <>
      <Rum />
      <h1 id="rum-home">RUM home (Pages Router)</h1>
      <RumLink id="rum-link" to="/rum-pages-target" />
    </>
  );
}
