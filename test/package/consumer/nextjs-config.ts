// A strict TypeScript consumer of `@monitorio/browser/nextjs/config`, as in next.config.ts.
import { withMonitorioConfig, withCronitorConfig } from '@monitorio/browser/nextjs/config';
import type { MonitorioConfigOptions, CronitorConfigOptions, NextConfigObjectLike } from '@monitorio/browser/nextjs/config';

// Structural mirror of Next.js's own NextConfig (no index signatures, webpack nullable).
interface StrictWebpackConfigContext {
  dir: string;
  dev: boolean;
  isServer: boolean;
  buildId: string;
}

type StrictNextJsWebpackConfig = (config: any, context: StrictWebpackConfigContext) => any;

interface StrictNextConfig {
  distDir?: string;
  basePath?: string;
  assetPrefix?: string;
  poweredByHeader?: boolean;
  productionBrowserSourceMaps?: boolean;
  compiler?: {
    styledComponents?: boolean;
    runAfterProductionCompile?: (metadata: { projectDir: string; distDir: string }) => Promise<void>;
  };
  webpack?: StrictNextJsWebpackConfig | null;
}

const options: MonitorioConfigOptions = {
  appKey: 'app_0123456789abcdef',
  release: 'web@1.0.0',
  deleteSourceMapsAfterUpload: true,
};
const legacyOptions: CronitorConfigOptions = options;

const baseConfig: NextConfigObjectLike = {
  poweredByHeader: false,
  basePath: '/docs',
};

export const objectConfig: NextConfigObjectLike = withMonitorioConfig(baseConfig, options);
export const legacyObjectConfig: NextConfigObjectLike = withCronitorConfig(baseConfig, legacyOptions);

const strictNextConfig: StrictNextConfig = {
  poweredByHeader: false,
  assetPrefix: 'https://cdn.example.com',
  webpack: null,
};

export const strictObjectConfig: StrictNextConfig = withMonitorioConfig(strictNextConfig, options);

export const strictSyncFnConfig: (
  phase: string,
  context: { defaultConfig: StrictNextConfig },
) => StrictNextConfig = withMonitorioConfig(
  (_phase: string, { defaultConfig }: { defaultConfig: StrictNextConfig }): StrictNextConfig => ({
    ...defaultConfig,
    poweredByHeader: false,
  }),
  options,
);

export const strictAsyncFnConfig: (
  phase: string,
  context: { defaultConfig: StrictNextConfig },
) => Promise<StrictNextConfig> = withMonitorioConfig(
  async (_phase: string, { defaultConfig }: { defaultConfig: StrictNextConfig }): Promise<StrictNextConfig> => ({
    ...defaultConfig,
    poweredByHeader: false,
  }),
  options,
);

export const syncFnConfig = withMonitorioConfig(
  (_phase: string, { defaultConfig }: { defaultConfig: NextConfigObjectLike }) => ({
    ...defaultConfig,
    poweredByHeader: false,
  }),
  options,
);

export const asyncFnConfig = withMonitorioConfig(
  async (_phase: string, { defaultConfig }: { defaultConfig: NextConfigObjectLike }) => ({
    ...defaultConfig,
    poweredByHeader: false,
  }),
  options,
);

// @ts-expect-error timeoutMs must be a number
withMonitorioConfig(baseConfig, { timeoutMs: '30s' });
