import type { Breadcrumb, CaptureContext, User } from './types.js';
import { nowSeconds } from './serialize.js';

export const MAX_BREADCRUMBS = 100;

export class Scope {
  public user: User | null = null;
  public tags: Record<string, string> = {};
  public contexts: Record<string, Record<string, unknown>> = {};
  public extra: Record<string, unknown> = {};
  public breadcrumbs: Breadcrumb[] = [];
  public fingerprint: string[] | undefined;
  public transaction: string | undefined;

  public clone(): Scope {
    const next = new Scope();
    next.user = this.user ? { ...this.user } : null;
    next.tags = { ...this.tags };
    next.contexts = {};
    for (const key of Object.keys(this.contexts)) {
      next.contexts[key] = { ...this.contexts[key] };
    }
    next.extra = { ...this.extra };
    next.breadcrumbs = this.breadcrumbs.slice();
    next.fingerprint = this.fingerprint ? this.fingerprint.slice() : undefined;
    next.transaction = this.transaction;
    return next;
  }

  public setUser(user: User | null): void {
    this.user = user ? { ...user } : null;
  }

  public setTag(key: string, value: string): void {
    // A tag without a value is removed. It is not stored as the text "undefined".
    if (value === undefined || value === null) delete this.tags[key];
    else this.tags[key] = String(value);
  }

  public setTags(tags: Record<string, string>): void {
    for (const key of Object.keys(tags)) {
      this.setTag(key, tags[key]);
    }
  }

  public setContext(name: string, context: Record<string, unknown> | null): void {
    if (context === null) {
      delete this.contexts[name];
    } else {
      this.contexts[name] = { ...context };
    }
  }

  public setExtra(key: string, value: unknown): void {
    this.extra[key] = value;
  }

  public setExtras(extras: Record<string, unknown>): void {
    for (const key of Object.keys(extras)) {
      this.extra[key] = extras[key];
    }
  }

  public setFingerprint(fingerprint: string[] | undefined): void {
    this.fingerprint = fingerprint ? fingerprint.slice() : undefined;
  }

  public setTransaction(transaction: string | undefined): void {
    this.transaction = transaction;
  }

  public addBreadcrumb(crumb: Breadcrumb, maxBreadcrumbs: number): void {
    const cap = Math.min(maxBreadcrumbs, MAX_BREADCRUMBS);
    if (cap <= 0) return;
    const entry: Breadcrumb = {
      ...crumb,
      timestamp: crumb.timestamp ?? nowSeconds(),
    };
    this.breadcrumbs.push(entry);
    if (this.breadcrumbs.length > cap) {
      this.breadcrumbs.splice(0, this.breadcrumbs.length - cap);
    }
  }

  public applyContext(ctx?: CaptureContext): void {
    if (!ctx) return;
    if (ctx.user !== undefined) this.setUser(ctx.user);
    if (ctx.tags) this.setTags(ctx.tags);
    if (ctx.extra) this.setExtras(ctx.extra);
    if (ctx.contexts) {
      for (const k of Object.keys(ctx.contexts)) {
        this.setContext(k, ctx.contexts[k]);
      }
    }
    if (ctx.fingerprint) this.setFingerprint(ctx.fingerprint);
    if (ctx.transaction !== undefined) this.setTransaction(ctx.transaction);
  }
}
