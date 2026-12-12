declare const __CRONITOR_SDK_VERSION__: string | undefined;

export const SDK_NAME = 'monitorio-browser';
export const SDK_PACKAGE = '@monitorio/browser';
export const SDK_VERSION =
  typeof __CRONITOR_SDK_VERSION__ === 'string' ? __CRONITOR_SDK_VERSION__ : '1.0.0';
