// `@monitorio/browser/nextjs/rum`: RUM for a Next.js application. It takes the place of
// `@cronitorio/cronitor-rum-nextjs`.
//
// The hook follows the History API, which both routers of Next.js use for a client
// navigation. It needs nothing from `next/navigation`, so the component that calls it needs
// no `Suspense` boundary, and it works in the App Router and in the Pages Router.
import { useEffect } from 'react';
import * as Cronitor from './rum.js';
import type { CronitorRUMConfig } from './rum.js';

/**
 * Starts RUM once and sends a Pageview for the page load and for each client navigation.
 * Call it in a client component that every page renders, for example in the root layout.
 * Returns the functions of `@monitorio/browser/rum` (`track`, `config`, ...).
 */
export function useMonitorio(clientKey: string, config: CronitorRUMConfig = {}): typeof Cronitor {
  useEffect(() => {
    Cronitor.load(clientKey, { ...config, trackMode: config.trackMode ?? 'history' });
    // Once per mount, as in the package it replaces: a new config object on each render
    // must not start RUM again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return Cronitor;
}

/** Alias for `useMonitorio` for migration from `cronitor-browser`. */
export const useCronitor = useMonitorio;

export type { CronitorRUMConfig, CronitorRUMEvent } from './rum.js';
export type { CronitorRUMConfig as MonitorioRUMConfig, CronitorRUMEvent as MonitorioRUMEvent } from './rum.js';
