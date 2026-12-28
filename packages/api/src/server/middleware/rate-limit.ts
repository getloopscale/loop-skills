import { type Context, type MiddlewareHandler, type Next } from 'hono';

import { type AppEnv } from '../principal-context.js';

import { type RequestCounter } from './request-counter.js';

/** Cost class of a request: reads and writes have separate budgets. */
export type RateClass = 'read' | 'write';

export interface RateLimitConfig {
  /** Requests per window, per principal, for each class. */
  readonly read: number;
  readonly write: number;
  readonly windowMs: number;
}

export interface RateLimitDeps {
  readonly config: RateLimitConfig;
  readonly counter: RequestCounter;
  /** Classifies the request. By default, methods that change state are `write`. */
  readonly classify?: (c: Context<AppEnv>) => RateClass;
}

const defaultClassify = (c: Context<AppEnv>): RateClass =>
  c.req.method === 'GET' || c.req.method === 'HEAD' ? 'read' : 'write';

/**
 * Rate limiting per principal, in a fixed window.
 *
 *  - Per principal and not per IP: the IP belongs to the customer's gateway, so a limit on it
 *    would punish every user of that customer for the excess of one.
 *  - Separate budgets, because a read is one query while a publish validates a zip, scans it
 *    for secrets and enqueues work. A single limit would be loose for writes or tight for reads.
 *
 * A 429 always carries `Retry-After`. Without it a well-behaved client does not know when to
 * come back, retries at once, and the limit amplifies the load it should contain.
 */
export function createRateLimiter(deps: RateLimitDeps): MiddlewareHandler<AppEnv> {
  const classify = deps.classify ?? defaultClassify;

  return async (c: Context<AppEnv>, next: Next) => {
    const principal = c.get('principal');
    const cls = classify(c);
    const limit = cls === 'read' ? deps.config.read : deps.config.write;
    const { count, resetsInMs } = await deps.counter.hit(
      `rate:${principal.workspaceId}:${principal.userId ?? '-'}:${cls}`,
      limit,
      deps.config.windowMs,
    );

    c.header('X-RateLimit-Limit', String(limit));
    c.header('X-RateLimit-Remaining', String(Math.max(0, limit - count)));

    if (count > limit) {
      const retryAfterSec = Math.max(1, Math.ceil(resetsInMs / 1000));
      c.header('Retry-After', String(retryAfterSec));
      return c.json({ error: 'rate_limited', retry_after_seconds: retryAfterSec }, 429);
    }
    return next();
  };
}
