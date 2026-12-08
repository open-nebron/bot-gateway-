import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticateJwt } from '../../plugins/jwt.js';
import { GatewayIntentBits, GatewayOpcode } from '../gateway/protocol.js';
import { BotsService, defaultBotsService } from './service.js';

const createBotBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).optional(),
  avatarUrl: z.string().url().nullable().optional(),
  flags: z.coerce.number().int().min(0).default(0),
});

const installBotBodySchema = z.object({
  targetId: z.string().min(1),
  targetType: z.enum(['space', 'user']).default('space'),
  permissions: z.union([z.string(), z.number().int().nonnegative()]).default('0'),
});

const commandOptionSchema = z.object({
  name: z.string().trim().min(1).max(32),
  description: z.string().trim().min(1).max(100),
  type: z.enum(['string', 'integer', 'boolean', 'user', 'channel']),
  required: z.boolean().optional().default(false),
});

const upsertCommandSchema = z.object({
  name: z.string().trim().min(1).max(32),
  description: z.string().trim().min(1).max(100),
  options: z.array(commandOptionSchema).max(5).optional().default([]),
  defaultMemberPermissions: z.union([z.string(), z.number().int().nonnegative()]).optional().default('0'),
});

const webhookBodySchema = z.object({
  url: z.string().url().nullable(),
  secret: z.string().min(8).max(128).nullable().optional(),
});

export function createBotsRoutes(service: BotsService = defaultBotsService): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    app.get(
      '/gateway/info',
      {
        schema: {
          description: 'Gateway connection endpoint, sharding, opcodes, and intent constants',
          tags: ['Gateway'],
        },
      },
      async () => ({
        url: '/gateway',
        shards: 1,
        heartbeat_interval: 30000,
        heartbeat_timeout: 45000,
        opcodes: GatewayOpcode,
        intents: GatewayIntentBits,
      })
    );

    app.put(
      '/gateway/webhook',
      {
        schema: {
          description: 'Register or clear webhook fallback URL using Bot token authentication',
          tags: ['Gateway'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const bot = await service.authenticateBotToken(request.headers.authorization);
        const body = webhookBodySchema.parse(request.body ?? {});
        const updated = await service.updateWebhook({
          botId: bot.botId,
          url: body.url,
          secret: body.secret,
          skipOwnerCheck: true,
        });
        return { bot: updated };
      }
    );

    app.put(
      '/gateway/commands',
      {
        schema: {
          description: 'Register or update a slash command using Bot token authentication',
          tags: ['Gateway'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const bot = await service.authenticateBotToken(request.headers.authorization);
        const body = upsertCommandSchema.parse(request.body ?? {});
        const command = await service.upsertCommand({
          botId: bot.botId,
          actorUserId: bot.ownerId,
          name: body.name,
          description: body.description,
          options: body.options,
          defaultMemberPermissions: String(body.defaultMemberPermissions),
        });
        return { command };
      }
    );

    app.get(
      '/bots/:id',
      {
        schema: {
          description: 'Get public bot profile metadata (isBot: true)',
          tags: ['Bots'],
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const bot = await service.getBotById(id);
        return { bot };
      }
    );

    app.get(
      '/bots/:id/commands',
      {
        schema: {
          description: 'List registered slash commands for a bot',
          tags: ['Bots'],
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const commands = await service.listCommands(id);
        return { commands };
      }
    );

    app.register(async (authedApp) => {
      authedApp.addHook('preHandler', authenticateJwt);

      authedApp.post(
        '/bots',
        {
          schema: {
            description: 'Create a new Nebron bot application',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const body = createBotBodySchema.parse(request.body ?? {});
          const created = await service.createBot({
            ownerId: request.user!.userId,
            name: body.name,
            description: body.description,
            avatarUrl: body.avatarUrl,
            flags: body.flags,
          });
          return reply.status(201).send(created);
        }
      );

      authedApp.get(
        '/bots',
        {
          schema: {
            description: 'List bots owned or managed by the authenticated user',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const bots = await service.listOwnedBots(request.user!.userId);
          return { bots };
        }
      );

      authedApp.post(
        '/bots/:id/install',
        {
          schema: {
            description: 'Install a bot into a Space or User DM with a BigInt permission bitfield',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const { id } = request.params as { id: string };
          const body = installBotBodySchema.parse(request.body ?? {});
          const install = await service.installBot({
            botId: id,
            targetId: body.targetId,
            targetType: body.targetType,
            permissions: body.permissions,
            installedBy: request.user!.userId,
          });
          return reply.status(201).send({ install });
        }
      );

      authedApp.put(
        '/bots/:id/commands',
        {
          schema: {
            description: 'Register or update a slash command for a bot',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const { id } = request.params as { id: string };
          const body = upsertCommandSchema.parse(request.body ?? {});
          const command = await service.upsertCommand({
            botId: id,
            actorUserId: request.user!.userId,
            name: body.name,
            description: body.description,
            options: body.options,
            defaultMemberPermissions: String(body.defaultMemberPermissions),
          });
          return { command };
        }
      );

      authedApp.put(
        '/bots/:id/webhook',
        {
          schema: {
            description: 'Register or clear webhook fallback URL when bot WS is offline',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const { id } = request.params as { id: string };
          const body = webhookBodySchema.parse(request.body ?? {});
          const bot = await service.updateWebhook({
            botId: id,
            actorUserId: request.user!.userId,
            url: body.url,
            secret: body.secret,
          });
          return { bot };
        }
      );
    });
  };
}
