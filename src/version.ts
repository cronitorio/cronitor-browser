declare const __MONITORIO_SDK_VERSION__: string | undefined;

export const SDK_NAME = 'monitorio-browser';
export const SDK_PACKAGE = '@monitorio/browser';
export const SDK_VERSION =
  typeof __MONITORIO_SDK_VERSION__ === 'string' ? __MONITORIO_SDK_VERSION__ : '0.3.0';
