import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { HttpError } from "./errors.ts";

// Sliding window in one atomic step, so two servers can't both let the sixth message in.
const SCRIPT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - ARGV[1])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then
  local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return tonumber(first[2]) + ARGV[1] - now
end
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[1])
return 0`;

export class Limiter {
  private readonly hits = new Map<string, number[]>();
  private readonly sweeper = setInterval(() => this.sweep(), 60_000).unref();

  constructor(private readonly redis: Redis | null) {}

  /** Counts one use, or throws a 429 when there have been `max` in the last `windowMs`. */
  async take(key: string, max: number, windowMs: number, message: string): Promise<void> {
    const wait = await this.waitFor(key, max, windowMs);
    if (wait > 0) throw new HttpError(429, "rate_limited", message, wait);
  }

  private async waitFor(key: string, max: number, windowMs: number): Promise<number> {
    if (this.redis) {
      try {
        return (await this.redis.eval(SCRIPT, 1, `krikbuzz:limit:${key}`, windowMs, max, randomUUID())) as number;
      } catch (err) {
        console.error("[limiter] Redis failed, counting on this server only:", (err as Error).message);
      }
    }
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => t > now - windowMs);
    const wait = recent.length >= max ? recent[0]! + windowMs - now : 0;
    if (!wait) recent.push(now);
    this.hits.set(key, recent);
    return wait;
  }

  private sweep(): void {
    const old = Date.now() - 15 * 60_000;
    for (const [key, times] of this.hits) if ((times.at(-1) ?? 0) < old) this.hits.delete(key);
  }

  close(): void {
    clearInterval(this.sweeper);
  }
}
