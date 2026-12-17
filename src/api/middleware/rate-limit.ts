import type { RequestHandler } from 'express';
import { RateLimitedError } from '../../domain/errors.js';
import { config } from '../../shared/config.js';

export interface TakeResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

/** Fixed-window counter per client key, in process memory. Correct for one API instance; several API replicas
 * would each count separately (a shared limit would need Redis). Expired windows are pruned once per window. */
export class FixedWindowLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private lastPrune = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.windows.size;
  }

  take(key: string): TakeResult {
    const now = this.now();
    this.prune(now);
    let window = this.windows.get(key);
    if (!window || now - window.start >= this.windowMs) {
      window = { start: now, count: 0 };
      this.windows.set(key, window);
    }
    if (window.count >= this.limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((window.start + this.windowMs - now) / 1000)) };
    }
    window.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private prune(now: number): void {
    if (now - this.lastPrune < this.windowMs) return;
    this.lastPrune = now;
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.windowMs) this.windows.delete(key);
    }
  }
}

/** Per-client limit on /v1. A limit of 0 turns it off. Runs before API-key auth, so it also slows key guessing. */
export function rateLimit(limitPerMin: number = config.RATE_LIMIT_PER_MIN): RequestHandler {
  if (limitPerMin <= 0) return (_request, _response, next) => next();
  const limiter = new FixedWindowLimiter(limitPerMin, 60_000);
  return (request, response, next) => {
    const result = limiter.take(request.ip ?? 'unknown');
    if (result.allowed) return next();
    response.setHeader('Retry-After', String(result.retryAfterSeconds));
    return next(new RateLimitedError());
  };
}
