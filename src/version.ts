declare const __CRONITOR_SDK_VERSION__: string | undefined;

export const SDK_NAME = 'cronitor-browser';
export const SDK_VERSION =
  typeof __CRONITOR_SDK_VERSION__ === 'string' ? __CRONITOR_SDK_VERSION__ : '0.2.0';
