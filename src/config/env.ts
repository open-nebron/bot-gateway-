import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z
  .object({
    PORT: z.coerce.number().int().positive().default(4009),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    MONGO_URL: z.string().min(1).default('mongodb://localhost:27017/nebron_bots'),
    REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
    AUTH_JWKS_URL: z.string().url().default('http://localhost:4001/.well-known/jwks.json'),
    JWT_ISSUER: z.string().min(1).default('nebron-auth'),
    JWT_AUDIENCE: z.string().min(1).default('bots'),
    INTERNAL_TOKEN: z.string().min(1).default('dev-internal-token-change-me'),
    AUTH_URL: z.string().url().default('http://localhost:4001'),
    CHAT_URL: z.string().url().default('http://localhost:4003'),
    SPACES_URL: z.string().url().default('http://localhost:4005'),
    CORE_URL: z.string().url().default('http://localhost:4002'),
    VOICE_URL: z.string().url().default('http://localhost:4004'),
    NOTIFICATIONS_URL: z.string().url().default('http://localhost:4008'),
    EVENTS_STREAM: z.string().min(1).default('nebron.events'),
    CONSUMER_GROUP: z.string().min(1).default('bot-gateway'),
    ALLOWED_ORIGINS: z
      .string()
      .default('http://localhost:3000,http://localhost:3001,http://localhost:8081'),
    WEB_PUBLIC_URL: z.string().url().default('http://localhost:3000'),
    BOT_DASHBOARD_URL: z.string().url().default('http://localhost:3001'),
    ACTIVITIES_PUBLIC_URL: z.string().url().default('https://activities.nebron.live'),
    BOT_REST_RATE_LIMIT: z.coerce.number().int().positive().default(50),
    BOT_WS_EVENTS_PER_MINUTE: z.coerce.number().int().positive().default(120),
    LIVEKIT_PUBLIC_URL: z.string().min(1).default('ws://localhost:7880'),
    LIVEKIT_API_KEY: z.string().min(1).default('devkey'),
    LIVEKIT_API_SECRET: z.string().min(1).default('secret'),
    LIVEKIT_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  })
  .refine(
    (data) => {
      if (data.NODE_ENV === 'production') {
        return !!data.INTERNAL_TOKEN && data.INTERNAL_TOKEN !== 'dev-internal-token-change-me';
      }
      return true;
    },
    {
      message: 'INTERNAL_TOKEN must be explicitly configured in production',
    }
  );

export type EnvConfig = z.infer<typeof envSchema>;

export function parseEnv(raw: NodeJS.ProcessEnv = process.env): EnvConfig {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    console.error(
      '[Config] Invalid environment variables:',
      JSON.stringify(result.error.format(), null, 2)
    );
    throw new Error('Invalid bot-gateway environment variables');
  }
  return result.data;
}

export const env: EnvConfig = parseEnv();

export function getAllowedOrigins(): string[] {
  return env.ALLOWED_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}
