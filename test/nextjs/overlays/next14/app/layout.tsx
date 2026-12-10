import type { ReactNode } from 'react';
import { CronitorInit } from '../components/cronitor-init';
import { Hydrated } from '../components/hydrated';
import { LayoutBomb } from '../components/layout-bomb';

export const metadata = { title: 'cronitor-browser Next.js fixture' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <CronitorInit />
        <Hydrated />
        <LayoutBomb />
        {children}
      </body>
    </html>
  );
}
