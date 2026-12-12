import type {
  Breadcrumb,
  BreadcrumbHint,
  CaptureContext,
  MonitorioBrowserOptions,
  EventHint,
  SeverityLevel,
  User,
} from './types.js';
import {
  MonitorioClient,
  getActiveClient,
  getCapturedEventId,
  markCaptured,
  setActiveClient,
  wasCaptured,
} from './client.js';
import type { Scope } from './scope.js';

export function init(options: MonitorioBrowserOptions = {}): MonitorioClient {
  const prev = getActiveClient();
  if (prev) {
    prev.teardown();
  }
  const client = new MonitorioClient(options);
  setActiveClient(client);
  return client;
}

export function captureException(error: unknown, hint?: EventHint): string | null {
  return getActiveClient()?.captureException(error, hint) ?? null;
}

export function captureMessage(
  message: string,
  levelOrContext?: SeverityLevel | CaptureContext,
  hint?: EventHint,
): string | null {
  return getActiveClient()?.captureMessage(message, levelOrContext, hint) ?? null;
}

export function setUser(user: User | null): void {
  getActiveClient()?.currentScope().setUser(user);
}

export function setTag(key: string, value: string): void {
  getActiveClient()?.currentScope().setTag(key, value);
}

export function setTags(tags: Record<string, string>): void {
  getActiveClient()?.currentScope().setTags(tags);
}

export function setContext(name: string, context: Record<string, unknown> | null): void {
  getActiveClient()?.currentScope().setContext(name, context);
}

export function setExtra(key: string, value: unknown): void {
  getActiveClient()?.currentScope().setExtra(key, value);
}

export function setExtras(extras: Record<string, unknown>): void {
  getActiveClient()?.currentScope().setExtras(extras);
}

export function addBreadcrumb(breadcrumb: Breadcrumb, hint?: BreadcrumbHint): void {
  getActiveClient()?.addBreadcrumb(breadcrumb, hint);
}

export function withScope<T>(callback: (scope: Scope) => T): T {
  const client = getActiveClient();
  if (!client) {
    // Provide a detached scope when SDK is uninitialized so caller code never crashes.
    const { Scope: ScopeCtor } = { Scope: class NoopScope {} };
    void ScopeCtor;
    return callback({
      user: null,
      tags: {},
      contexts: {},
      extra: {},
      breadcrumbs: [],
      fingerprint: undefined,
      transaction: undefined,
      clone() { return this; },
      setUser() {},
      setTag() {},
      setTags() {},
      setContext() {},
      setExtra() {},
      setExtras() {},
      setFingerprint() {},
      setTransaction() {},
      addBreadcrumb() {},
      applyContext() {},
    } as unknown as Scope);
  }
  return client.withScope(callback);
}

export function flush(timeoutMs?: number): Promise<boolean> {
  const client = getActiveClient();
  return client ? client.flush(timeoutMs) : Promise.resolve(true);
}

export function close(timeoutMs?: number): Promise<boolean> {
  const client = getActiveClient();
  return client ? client.close(timeoutMs) : Promise.resolve(true);
}

export function lastEventId(): string | null {
  return getActiveClient()?.lastEventId() ?? null;
}

// Internal helpers shared with sibling subpath entrypoints (react, nextjs).
export {
  getActiveClient as _getActiveClient,
  getCapturedEventId as _getCapturedEventId,
  markCaptured as _markCaptured,
  wasCaptured as _wasCaptured,
};
export { parseStack } from './stack.js';
export { Scope } from './scope.js';
export { MonitorioClient } from './client.js';
export type {
  Breadcrumb,
  BreadcrumbHint,
  CaptureContext,
  MonitorioBrowserOptions,
  MonitorioEvent,
  DebugImage,
  EventHint,
  ExceptionValue,
  Mechanism,
  RequestInfo,
  SdkInfo,
  SeverityLevel,
  StackFrame,
  TransportFn,
  TransportRequest,
  TransportResponse,
  User,
} from './types.js';
