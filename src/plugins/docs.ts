import type { FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';

export async function registerDocs(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Nebron Bot Gateway API',
        description:
          'Discord-parity Bot Platform REST API, OAuth2, WebSocket Gateway, and Interactive Components for Nebron',
        version: '1.0.0',
      },
      servers: [
        {
          url: '/',
          description: 'Current environment',
        },
      ],
      components: {
        securitySchemes: {
          botToken: {
            type: 'apiKey',
            in: 'header',
            name: 'Authorization',
            description: 'Bot token header: Bot <token> or Bearer <token>',
          },
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description: 'RS256 user JWT issued by auth-service',
          },
        },
      },
      tags: [
        { name: 'Health', description: 'Service health and readiness' },
        { name: 'OAuth2', description: 'Bot OAuth2 authorization and token exchange' },
        { name: 'Bots', description: 'Bot management, installs, and commands' },
        { name: 'REST', description: 'Bot messaging, typing, and space moderation REST API' },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
    staticCSP: true,
  });
}
