import { useEffect } from 'react';

// Pages Router page. The SDK is initialised by `instrumentation-client.ts`,
// which Next.js loads for both routers.
export default function Page() {
  useEffect(() => {
    document.documentElement.dataset.hydrated = 'true';
  }, []);
  return (
    <button
      id="trigger"
      onClick={() => {
        const id = new URLSearchParams(window.location.search).get('case');
        throw new Error(`pages handler boom ${id}`);
      }}
    >
      throw in event handler
    </button>
  );
}
