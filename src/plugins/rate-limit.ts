import type { FastifyReply } from 'fastify';
import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { TooManyRequestsError } from '../utils/errors.js';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetEpochSeconds: number;
  retryAfterSeconds: number;
}

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refillPerMs = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])

local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local lastTs = tonumber(data[2])

if tokens == nil or lastTs == nil then
  tokens = capacity
  lastTs = nowMs
else
  local elapsed = math.max(0, nowMs - lastTs)
  tokens = math.min(capacity, tokens + (elapsed * refillPerMs))
  lastTs = nowMs
end

local allowed = 0
local retryAfterMs = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retryAfterMs = math.ceil((1 - tokens) / refillPerMs)
end

redis.call('HSET', key, 'tokens', string.format('%.6f', tokens), 'ts', tostring(lastTs))
redis.call('PEXPIRE', key, math.max(2000, math.ceil(capacity / refillPerMs) * 2))

local remaining = math.max(0, math.floor(tokens))
local timeToFullMs = math.ceil((capacity - tokens) / refillPerMs)
return { allowed, remaining, timeToFullMs, retryAfterMs }
`;

export class BotTokenBucketLimiter {
  private readonly capacity: number;
  private readonly windowMs: number;
  private readonly redis?: Redis | null;
  private readonly localBuckets = new Map<string, BucketState>();
  private readonly keyPrefix: string;

  constructor(options: {
    capacity?: number;
    windowMs?: number;
    redis?: Redis | null;
    keyPrefix?: string;
  } = {}) {
    this.capacity = options.capacity ?? env.BOT_REST_RATE_LIMIT;
    this.windowMs = options.windowMs ?? 1000;
    this.redis = options.redis;
    this.keyPrefix = options.keyPrefix ?? 'ratelimit:bot:rest:';
  }

  public async consume(botId: string, nowMs: number = Date.now()): Promise<RateLimitResult> {
    const refillPerMs = this.capacity / this.windowMs;

    if (this.redis) {
      try {
        const res = (await this.redis.eval(
          TOKEN_BUCKET_LUA,
          1,
          `${this.keyPrefix}${botId}`,
          String(this.capacity),
          String(refillPerMs),
          String(nowMs)
        )) as [number, number, number, number];

        const allowed = Number(res[0]) === 1;
        const remaining = Math.max(0, Number(res[1]));
        const timeToFullMs = Math.max(1000, Number(res[2]));
        const retryAfterMs = Math.max(0, Number(res[3]));

        return {
          allowed,
          limit: this.capacity,
          remaining,
          resetEpochSeconds: Math.ceil((nowMs + timeToFullMs) / 1000),
          retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(retryAfterMs / 1000)),
        };
      } catch {
        // Fallback to local bucket if Redis temporarily unreachable
      }
    }

    const current = this.localBuckets.get(botId);
    let tokens: number;
    if (!current) {
      tokens = this.capacity;
    } else {
      const elapsed = Math.max(0, nowMs - current.lastRefillMs);
      tokens = Math.min(this.capacity, current.tokens + elapsed * refillPerMs);
    }

    let allowed = false;
    let retryAfterMs = 0;
    if (tokens >= 1) {
      tokens -= 1;
      allowed = true;
    } else {
      retryAfterMs = Math.ceil((1 - tokens) / refillPerMs);
    }

    this.localBuckets.set(botId, { tokens, lastRefillMs: nowMs });
    const remaining = Math.max(0, Math.floor(tokens));
    const timeToFullMs = Math.max(1000, Math.ceil((this.capacity - tokens) / refillPerMs));

    return {
      allowed,
      limit: this.capacity,
      remaining,
      resetEpochSeconds: Math.ceil((nowMs + timeToFullMs) / 1000),
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(retryAfterMs / 1000)),
    };
  }

  public applyHeadersAndAssert(reply: FastifyReply, result: RateLimitResult): void {
    reply.header('X-RateLimit-Limit', String(result.limit));
    reply.header('X-RateLimit-Remaining', String(result.remaining));
    reply.header('X-RateLimit-Reset', String(result.resetEpochSeconds));
    if (!result.allowed) {
      throw new TooManyRequestsError(result.retryAfterSeconds);
    }
  }
}
