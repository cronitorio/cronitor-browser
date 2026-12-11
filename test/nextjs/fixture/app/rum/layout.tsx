import type { ReactNode } from 'react';
import { Rum } from '../../components/rum';

export default function RumLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <Rum />
      {children}
    </>
  );
}
