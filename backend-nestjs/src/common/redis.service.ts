import { Global, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'crypto';
import Redis, { RedisOptions } from 'ioredis';
import type { RateLimitStore } from './rate-limiter';

/**
 * Optional Redis for running more than one backend instance.
 *
 * REDIS_URL (redis:// or rediss:// for TLS; password in the URL or
 * REDIS_PASSWORD). Without it — or while Redis is down — every method
 * degrades to single-instance behaviour instead of failing calls: locks run
 * the task locally, single-use checks fall back to the in-process set, and
 * pub/sub delivers only locally. Commands time out after 1 s and are not
 * queued while disconnected, so a Redis outage never stalls a phone call.
 *
 * Only coordination data lives here (locks, counters, nonces, events);
 * business records stay in SQL Server.
 */
@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  private subscriber: Redis | null = null;
  private ready = false;
  private readonly handlers = new Map<string, Set<(message: string) => void>>();
  /** Fallback for setOnce when Redis is unavailable. */
  private readonly localOnce = new Map<string, number>();
  readonly instanceId = randomUUID();

  get configured(): boolean {
    return Boolean((process.env.REDIS_URL || '').trim());
  }

  get available(): boolean {
    return this.ready;
  }

  onModuleInit(): void {
    if (!this.configured) {
      this.logger.log('REDIS_URL not set: running as a single instance (in-process coordination).');
      return;
    }
    const url = (process.env.REDIS_URL || '').trim();
    const options: RedisOptions = {
      password: process.env.REDIS_PASSWORD || undefined,
      // TLS for rediss:// comes from the URL; certificate checks stay on.
      lazyConnect: false,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: 1000,
      connectTimeout: 5000,
      retryStrategy: (attempt) => Math.min(200 * 2 ** attempt, 5000),
    };
    this.client = new Redis(url, options);
    this.subscriber = new Redis(url, { ...options, enableOfflineQueue: true, commandTimeout: undefined });
    this.client.on('ready', () => {
      if (!this.ready) this.logger.log('Redis connected.');
      this.ready = true;
    });
    this.client.on('end', () => (this.ready = false));
    this.client.on('close', () => {
      if (this.ready) this.logger.warn('Redis connection lost; using in-process fallbacks until it is back.');
      this.ready = false;
    });
    this.client.on('error', (error) => this.logger.warn(`Redis: ${error.message}`));
    this.subscriber.on('error', (error) => this.logger.warn(`Redis subscriber: ${error.message}`));
    this.subscriber.on('message', (channel, message) => {
      for (const handler of this.handlers.get(channel) ?? []) {
        try {
          handler(message);
        } catch (error) {
          this.logger.warn(`Handler for ${channel} failed: ${String(error)}`);
        }
      }
    });
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([this.client?.quit().catch(() => undefined), this.subscriber?.quit().catch(() => undefined)]);
  }

  /**
   * Run `task` only if this instance holds the lock `name`. Returns false
   * when another instance holds it. Without Redis the task always runs.
   */
  async withLock(name: string, ttlMs: number, task: () => Promise<void>): Promise<boolean> {
    if (!this.client || !this.ready) {
      await task();
      return true;
    }
    const key = `ivr:lock:${name}`;
    const token = `${this.instanceId}:${randomUUID()}`;
    let acquired = false;
    try {
      acquired = (await this.client.set(key, token, 'PX', ttlMs, 'NX')) === 'OK';
    } catch (error) {
      this.logger.warn(`Lock ${name} unavailable (${String(error)}); running locally.`);
      await task();
      return true;
    }
    if (!acquired) return false;
    try {
      await task();
    } finally {
      // Release only our own lock.
      await this.client
        .eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, key, token)
        .catch(() => undefined);
    }
    return true;
  }

  /** True the first time `key` is seen within `ttlMs` (across instances when Redis is up). */
  async setOnce(key: string, ttlMs: number): Promise<boolean> {
    if (this.client && this.ready) {
      try {
        return (await this.client.set(`ivr:once:${key}`, '1', 'PX', ttlMs, 'NX')) === 'OK';
      } catch {
        // fall through to local
      }
    }
    const now = Date.now();
    if (this.localOnce.size > 10_000) for (const [k, expiry] of this.localOnce) if (expiry <= now) this.localOnce.delete(k);
    const expiry = this.localOnce.get(key);
    if (expiry && expiry > now) return false;
    this.localOnce.set(key, now + ttlMs);
    return true;
  }

  async publish(channel: string, message: string): Promise<boolean> {
    if (!this.client || !this.ready) return false;
    try {
      await this.client.publish(`ivr:${channel}`, message);
      return true;
    } catch {
      return false;
    }
  }

  subscribe(channel: string, handler: (message: string) => void): void {
    const full = `ivr:${channel}`;
    if (!this.handlers.has(full)) {
      this.handlers.set(full, new Set());
      void this.subscriber?.subscribe(full).catch((error) => this.logger.warn(`Subscribe ${channel} failed: ${String(error)}`));
    }
    this.handlers.get(full)!.add(handler);
  }

  /** Shared fixed-window counters for the rate limiter. */
  rateLimitStore(): RateLimitStore {
    return {
      increment: async (key: string, windowMs: number) => {
        if (!this.client || !this.ready) throw new Error('redis unavailable');
        const full = `ivr:rl:${key}`;
        // Atomic and compatible with Redis < 7 (no PEXPIRE NX).
        const [count, ttl] = (await this.client.eval(
          "local c = redis.call('INCR', KEYS[1]); if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end; return {c, redis.call('PTTL', KEYS[1])}",
          1,
          full,
          String(windowMs),
        )) as [number, number];
        return { count: Number(count), resetAt: Date.now() + (Number(ttl) > 0 ? Number(ttl) : windowMs) };
      },
      reset: async (key: string) => {
        if (this.client && this.ready) await this.client.del(`ivr:rl:${key}`);
      },
    };
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
    if (!this.configured) return { ok: true, latencyMs: 0, detail: 'not configured (single instance)' };
    const started = Date.now();
    try {
      if (!this.client || !this.ready) throw new Error('not connected');
      await this.client.ping();
      return { ok: true, latencyMs: Date.now() - started };
    } catch (error) {
      return { ok: false, latencyMs: Date.now() - started, detail: String((error as Error)?.message || error) };
    }
  }
}

@Global()
@Module({ providers: [RedisService], exports: [RedisService] })
export class RedisModule {}
