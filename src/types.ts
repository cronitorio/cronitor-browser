export type SeverityLevel = 'fatal' | 'error' | 'warning' | 'info' | 'debug';

export interface StackFrame {
  filename: string;
  function: string;
  lineno?: number;
  colno?: number;
  in_app: boolean;
  abs_path?: string;
  module?: string;
}

export interface Mechanism {
  type: string;
  handled: boolean;
  synthetic?: boolean;
  data?: Record<string, unknown>;
  exception_id?: number;
  parent_id?: number;
  source?: string;
  is_exception_group?: boolean;
}

export interface ExceptionValue {
  type?: string;
  value?: string;
  module?: string;
  mechanism?: Mechanism;
  stacktrace?: { frames: StackFrame[] };
}

export interface Breadcrumb {
  type?: string;
  category?: string;
  message?: string;
  level?: SeverityLevel | 'log';
  data?: Record<string, unknown>;
  timestamp?: number;
}

export interface BreadcrumbHint {
  event?: unknown;
  input?: unknown[];
  response?: unknown;
  xhr?: unknown;
}

export interface User {
  id?: string | number;
  email?: string;
  username?: string;
  ip_address?: string;
  [key: string]: unknown;
}

export interface RequestInfo {
  url?: string;
  method?: string;
  query_string?: string;
  headers?: Record<string, string>;
}

export interface DebugImage {
  type: 'sourcemap';
  code_file: string;
  debug_id: string;
}

export interface SdkInfo {
  name: string;
  version: string;
  integrations?: string[];
  packages?: Array<{ name: string; version: string }>;
}

export interface MonitorioEvent {
  event_id: string;
  timestamp: number;
  level: SeverityLevel;
  platform: string;
  logger?: string;
  release?: string;
  environment?: string;
  transaction?: string;
  message?: string;
  sdk?: SdkInfo;
  request?: RequestInfo;
  exception?: { values: ExceptionValue[] };
  breadcrumbs?: Breadcrumb[];
  user?: User;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  contexts?: Record<string, Record<string, unknown>>;
  fingerprint?: string[];
  debug_meta?: { images: DebugImage[] };
}

export interface EventHint {
  originalException?: unknown;
  syntheticException?: Error;
  mechanism?: Mechanism;
  captureContext?: CaptureContext;
  extra?: Record<string, unknown>;
  tags?: Record<string, string>;
  contexts?: Record<string, Record<string, unknown>>;
  level?: SeverityLevel;
  logger?: string;
  request?: RequestInfo;
  componentStack?: string;
}

export interface CaptureContext {
  level?: SeverityLevel;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  contexts?: Record<string, Record<string, unknown>>;
  user?: User | null;
  fingerprint?: string[];
  transaction?: string;
}

export interface TransportRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
  event: MonitorioEvent;
}

export interface TransportResponse {
  status: number;
  headers?: Record<string, string> | { get(name: string): string | null };
}

export type TransportFn = (request: TransportRequest) => Promise<TransportResponse | void> | TransportResponse | void;

export interface MonitorioBrowserOptions {
  ingestKey?: string;
  ingestUrl?: string;
  dsn?: string;
  release?: string;
  environment?: string;
  sampleRate?: number;
  beforeSend?: (event: MonitorioEvent, hint: EventHint) => MonitorioEvent | null | Promise<MonitorioEvent | null>;
  beforeBreadcrumb?: (breadcrumb: Breadcrumb, hint?: BreadcrumbHint) => Breadcrumb | null;
  ignoreErrors?: Array<string | RegExp>;
  ignoreErrorsDefaults?: boolean;
  denyUrls?: Array<string | RegExp>;
  allowUrls?: Array<string | RegExp>;
  maxBreadcrumbs?: number;
  dedupe?: boolean;
  enabled?: boolean;
  debug?: boolean;
  captureConsoleErrors?: boolean;
  httpClientErrors?: boolean;
  /**
   * Send query-string values. Default: false. Without it, every query
   * parameter in a URL the SDK sends (the page URL, the `Referer` header,
   * navigation and `fetch`/XHR breadcrumbs, and on the server the request URL
   * and `query_string`) keeps its name and its value becomes `[Filtered]`.
   * With `true` the values are sent, except those of sensitive names such as
   * `token`, `password` or `session`. In this version the option controls
   * query values only. Only the value `true` turns it on.
   */
  sendDefaultPii?: boolean;
  transport?: TransportFn;
}
