import { Injectable } from '@nestjs/common';

export type RateLimitResult = { allowed: boolean; remaining: number; retryAfterMs: number };

/**
 * Fixed-window counters keyed by e.g. `login:ip:1.2.3.4`.
 *
 * In-process by default. When Redis is configured (Phase 8) the store is
 * swapped for a shared one via `useStore`, so limits hold across instances.
 */
export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<{ count: number; resetAt: number }>;
  reset(key: string): Promise<void>;
}

export class MemoryRateLimitStore implements RateLimitStore {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  private sweeps = 0;

  async increment(key: string, windowMs: number): Promise<{ count: number; resetAt: number }> {
    const now = Date.now();
    if (++this.sweeps % 500 === 0) this.sweep(now);
    const current = this.windows.get(key);
    if (!current || current.resetAt <= now) {
      const fresh = { count: 1, resetAt: now + windowMs };
      this.windows.set(key, fresh);
      return fresh;
    }
    current.count += 1;
    return current;
  }

  async reset(key: string): Promise<void> {
    this.windows.delete(key);
  }

  private sweep(now: number): void {
    for (const [key, value] of this.windows) {
      if (value.resetAt <= now) this.windows.delete(key);
    }
  }
}

@Injectable()
export class RateLimiterService {
  private readonly memory = new MemoryRateLimitStore();
  private store: RateLimitStore = this.memory;

  /** Shared store (Redis) for multi-instance limits; the in-process store stays as fallback. */
  useStore(store: RateLimitStore): void {
    this.store = store;
  }

  async hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    let counted: { count: number; resetAt: number };
    try {
      counted = await this.store.increment(key, windowMs);
    } catch {
      // Shared store down: keep limiting per instance rather than not at all.
      counted = await this.memory.increment(key, windowMs);
    }
    const { count, resetAt } = counted;
    return {
      allowed: count <= limit,
      remaining: Math.max(0, limit - count),
      retryAfterMs: count <= limit ? 0 : Math.max(0, resetAt - Date.now()),
    };
  }

  async reset(key: string): Promise<void> {
    await this.store.reset(key).catch(() => undefined);
    await this.memory.reset(key);
  }
}
