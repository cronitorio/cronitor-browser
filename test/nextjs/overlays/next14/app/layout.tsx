import type { ReactNode } from 'react';
import { MonitorioInit } from '../components/monitorio-init';
import { Hydrated } from '../components/hydrated';
import { LayoutBomb } from '../components/layout-bomb';

export const metadata = { title: '@monitorio/browser Next.js fixture' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <MonitorioInit />
        <Hydrated />
        <LayoutBomb />
        {children}
      </body>
    </html>
  );
}
