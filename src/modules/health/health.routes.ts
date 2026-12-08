import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { isMongoHealthy } from '../../plugins/mongo.js';
import { isRedisHealthy } from '../../plugins/redis.js';
import { jwksService } from '../../plugins/jwt.js';

export interface HealthRouteDeps {
  checkMongo?: () => Promise<boolean>;
  checkRedis?: () => Promise<boolean>;
  checkJwks?: () => boolean;
}

export function createHealthRoutes(deps: HealthRouteDeps = {}): FastifyPluginAsync {
  const checkMongo = deps.checkMongo ?? isMongoHealthy;
  const checkRedis = deps.checkRedis ?? isRedisHealthy;
  const checkJwks = deps.checkJwks ?? (() => jwksService.isHealthy());

  return async (app: FastifyInstance) => {
    app.get(
      '/health',
      {
        schema: {
          description: 'Service health and dependency readiness',
          tags: ['Health'],
        },
      },
      async (_request, reply) => {
        const [mongoOk, redisOk] = await Promise.all([checkMongo(), checkRedis()]);
        const jwksOk = checkJwks();
        const isFullyOk = mongoOk && redisOk && jwksOk;
        const statusCode = mongoOk ? 200 : 503;

        return reply.status(statusCode).send({
          status: isFullyOk ? 'ok' : 'degraded',
          mongo: mongoOk ? 'ok' : 'down',
          redis: redisOk ? 'ok' : 'down',
          jwks: jwksOk ? 'ok' : 'stale',
          version: '1.0.0',
        });
      }
    );
  };
}
