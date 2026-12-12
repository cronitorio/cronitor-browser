import type { ReactNode } from 'react';
import { Hydrated } from '../components/hydrated';
import { LayoutBomb } from '../components/layout-bomb';

export const metadata = { title: '@monitorio/browser Next.js fixture' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Hydrated />
        <LayoutBomb />
        {children}
      </body>
    </html>
  );
}
