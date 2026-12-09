import fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import type { Db } from 'mongodb';
import { getAllowedOrigins } from './config/env.js';
import { buildLoggerOptions } from './plugins/logging.js';
import { registerDocs } from './plugins/docs.js';
import { fastifyErrorHandler } from './utils/errors.js';
import type { BotTokenBucketLimiter } from './plugins/rate-limit.js';
import { createHealthRoutes, type HealthRouteDeps } from './modules/health/health.routes.js';
import { createBotsRoutes } from './modules/bots/routes.js';
import { createOAuth2Routes } from './modules/oauth2/routes.js';
import { createBotRestRoutes } from './modules/rest/routes.js';
import { createInteractionsRoutes } from './modules/interactions/routes.js';
import { createUserAppRoutes } from './modules/user-app/routes.js';
import { createAuditAndWebhookRoutes } from './modules/audit/routes.js';
import { createDirectoryRoutes } from './modules/directory/routes.js';
import { BotsService, defaultBotsService } from './modules/bots/service.js';
import { defaultPlatformBridge, type PlatformBridge } from './modules/bridges/platform-bridge.js';
import { BotGatewayHub } from './modules/gateway/hub.js';
import { BotEventDispatcher } from './modules/gateway/dispatcher.js';

declare module 'fastify' {
  interface FastifyInstance {
    gatewayHub: BotGatewayHub;
    eventDispatcher: BotEventDispatcher;
  }
}

export interface BuildAppOptions {
  db?: Db;
  healthDeps?: HealthRouteDeps;
  botsService?: BotsService;
  bridge?: PlatformBridge;
  rateLimiter?: BotTokenBucketLimiter;
  gatewayHub?: BotGatewayHub;
  eventDispatcher?: BotEventDispatcher;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = fastify({
    logger: buildLoggerOptions(),
    bodyLimit: 65536,
    trustProxy: true,
  });

  await app.register(helmet, {
    contentSecurityPolicy: false,
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true);
        return;
      }
      const allowedOrigins = getAllowedOrigins();
      if (allowedOrigins.includes(origin) || allowedOrigins.includes('*')) {
        cb(null, true);
        return;
      }
      cb(new Error('Not allowed by CORS'), false);
    },
    credentials: true,
  });

  await registerDocs(app);

  app.setErrorHandler(fastifyErrorHandler);
  app.setNotFoundHandler((_request, reply) => {
    reply.status(404).send({
      error: {
        code: 'not_found',
        message: 'Route not found',
      },
    });
  });

  const botsService =
    options.botsService ?? (options.db ? new BotsService(options.db) : defaultBotsService);
  const bridge = options.bridge ?? defaultPlatformBridge;
  const gatewayHub =
    options.gatewayHub ??
    new BotGatewayHub({
      db: options.db,
      botsService,
      bridge,
    });
  const eventDispatcher =
    options.eventDispatcher ??
    new BotEventDispatcher({
      db: options.db,
      hub: gatewayHub,
      bridge: options.bridge,
    });

  app.decorate('gatewayHub', gatewayHub);
  app.decorate('eventDispatcher', eventDispatcher);

  gatewayHub.attachToServer(app.server);
  app.addHook('onClose', async () => {
    await gatewayHub.close();
  });

  await app.register(createHealthRoutes(options.healthDeps));
  await app.register(createBotsRoutes(botsService, gatewayHub, options.bridge));
  await app.register(createOAuth2Routes({ db: options.db, bridge: options.bridge }));
  await app.register(createUserAppRoutes({ db: options.db, bridge: options.bridge }));
  await app.register(createDirectoryRoutes({ db: options.db }));
  await app.register(
    createAuditAndWebhookRoutes({
      db: options.db,
      botsService,
      bridge: options.bridge,
    })
  );
  await app.register(
    createBotRestRoutes({
      db: options.db,
      botsService,
      bridge: options.bridge,
      rateLimiter: options.rateLimiter,
    })
  );
  await app.register(
    createInteractionsRoutes({
      db: options.db,
      botsService,
      bridge: options.bridge,
      eventDispatcher,
    })
  );

  return app;
}
