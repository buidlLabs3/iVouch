import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import type { RateLimitPort } from "../ports-rate-limit.js";

const incrementScript = [
  "local limit = tonumber(ARGV[1])",
  "local window = tonumber(ARGV[2])",
  "for i, key in ipairs(KEYS) do",
  "  if tonumber(redis.call('GET', key) or '0') >= limit then return 0 end",
  "end",
  "for i, key in ipairs(KEYS) do",
  "  local count = redis.call('INCR', key)",
  "  if count == 1 then redis.call('EXPIRE', key, window) end",
  "end",
  "return 1"
].join("\n");

export class RedisRateLimiter implements RateLimitPort {
  private readonly redis: Redis;
  private readonly maxRequests: number;
  private readonly windowSeconds: number;

  public constructor(redis: Redis, maxRequests: number, windowSeconds = 60) {
    this.redis = redis;
    this.maxRequests = maxRequests;
    this.windowSeconds = windowSeconds;
  }

  public async consume(ip: string, telegramId?: string | null): Promise<boolean> {
    const keys = ["vouch:rate:ip:" + digest(ip)];
    if (telegramId) keys.push("vouch:rate:telegram:" + digest(telegramId));
    const result = await this.redis.eval(incrementScript, keys.length, ...keys, this.maxRequests, this.windowSeconds);
    return result === 1;
  }
}

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
