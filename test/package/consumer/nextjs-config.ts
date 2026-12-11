// A strict TypeScript consumer of `cronitor-browser/nextjs/config`, as in next.config.ts.
import { withCronitorConfig } from 'cronitor-browser/nextjs/config';
import type { CronitorConfigOptions, NextConfigObjectLike } from 'cronitor-browser/nextjs/config';

const options: CronitorConfigOptions = {
  appKey: 'app_0123456789abcdef',
  release: 'web@1.0.0',
  deleteSourceMapsAfterUpload: true,
};

const baseConfig: NextConfigObjectLike = {
  poweredByHeader: false,
  basePath: '/docs',
};

export const objectConfig: NextConfigObjectLike = withCronitorConfig(baseConfig, options);

export const syncFnConfig = withCronitorConfig(
  (_phase: string, { defaultConfig }: { defaultConfig: NextConfigObjectLike }) => ({
    ...defaultConfig,
    poweredByHeader: false,
  }),
  options,
);

export const asyncFnConfig = withCronitorConfig(
  async (_phase: string, { defaultConfig }: { defaultConfig: NextConfigObjectLike }) => ({
    ...defaultConfig,
    poweredByHeader: false,
  }),
  options,
);

// @ts-expect-error timeoutMs must be a number
withCronitorConfig(baseConfig, { timeoutMs: '30s' });
