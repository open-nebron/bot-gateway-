import { env } from './config/env.js';
import { connectMongo, closeMongo, getDb } from './plugins/mongo.js';
import { getRedisClient, closeRedis } from './plugins/redis.js';
import { jwksService } from './plugins/jwt.js';
import { BotTokenBucketLimiter } from './plugins/rate-limit.js';
import { buildApp } from './app.js';

async function bootstrap() {
  console.log('[BotGateway] Starting Nebron Bot Gateway...');

  try {
    console.log(`[BotGateway] Connecting to MongoDB at ${env.MONGO_URL}...`);
    await connectMongo();
    console.log('[BotGateway] Connected to MongoDB (nebron_bots)');
  } catch (err: any) {
    console.error('[BotGateway] Failed to connect to MongoDB:', err?.message);
    process.exit(1);
  }

  let redis: ReturnType<typeof getRedisClient> | null = null;
  try {
    console.log(`[BotGateway] Connecting to Redis at ${env.REDIS_URL}...`);
    redis = getRedisClient();
    await redis.ping();
    console.log('[BotGateway] Connected to Redis');
  } catch (err: any) {
    console.warn('[BotGateway] Redis connection warning (degraded mode):', err?.message);
  }

  try {
    console.log(`[BotGateway] Initializing JWKS cache from ${env.AUTH_JWKS_URL}...`);
    await jwksService.init();
    console.log('[BotGateway] JWKS cache initialized');
  } catch (err: any) {
    console.warn('[BotGateway] JWKS initial load warning (will retry):', err?.message);
  }

  const rateLimiter = new BotTokenBucketLimiter({
    capacity: env.BOT_REST_RATE_LIMIT,
    windowMs: 1000,
    redis,
  });

  const app = await buildApp({ db: getDb(), rateLimiter });

  try {
    await app.listen({ port: env.PORT, host: '0.0.0.0' });
    console.log(`[BotGateway] Listening on http://0.0.0.0:${env.PORT}`);
    console.log(`[BotGateway] OpenAPI Documentation available at http://0.0.0.0:${env.PORT}/docs`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  for (const signal of signals) {
    process.on(signal, async () => {
      console.log(`[BotGateway] Received ${signal}, shutting down gracefully...`);
      try {
        await app.close();
        jwksService.stopBackgroundRefresh();
        await closeMongo();
        await closeRedis();
        process.exit(0);
      } catch (err) {
        console.error('[BotGateway] Shutdown error:', err);
        process.exit(1);
      }
    });
  }
}

bootstrap().catch((err) => {
  console.error('Fatal bootstrap error:', err);
  process.exit(1);
});
