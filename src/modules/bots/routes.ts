import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { authenticateJwt } from '../../plugins/jwt.js';
import { ForbiddenError } from '../../utils/errors.js';
import { defaultPlatformBridge, type PlatformBridge } from '../bridges/platform-bridge.js';
import type { BotGatewayHub } from '../gateway/hub.js';
import { BotFlags, GatewayIntentBits, GatewayOpcode } from '../gateway/protocol.js';
import { BotsService, defaultBotsService } from './service.js';

const createBotBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).optional(),
  avatarUrl: z.string().url().nullable().optional(),
  flags: z.coerce.number().int().min(0).default(0),
  user_app_scopes: z.array(z.string().trim().min(1)).max(20).optional(),
  isPublic: z.boolean().optional(),
  featured: z.boolean().optional(),
  category: z.string().trim().min(1).max(40).optional(),
});

const installBotBodySchema = z.object({
  targetId: z.string().min(1),
  targetType: z.enum(['space', 'user']).default('space'),
  permissions: z.union([z.string(), z.number().int().nonnegative()]).default('0'),
  user_app_scopes: z.array(z.string().trim().min(1)).max(20).optional(),
});

const commandOptionChoiceSchema = z.object({
  name: z.string().trim().min(1).max(100),
  value: z.union([z.string().max(100), z.number()]),
});

const commandOptionSchema = z.object({
  name: z.string().trim().min(1).max(32),
  description: z.string().trim().min(1).max(100),
  type: z
    .enum([
      'USER',
      'CHANNEL',
      'ROLE',
      'STRING',
      'INTEGER',
      'NUMBER',
      'BOOLEAN',
      'user',
      'channel',
      'role',
      'string',
      'integer',
      'number',
      'boolean',
    ])
    .transform((v) => v.toUpperCase() as 'USER' | 'CHANNEL' | 'ROLE' | 'STRING' | 'INTEGER' | 'NUMBER' | 'BOOLEAN'),
  required: z.boolean().optional().default(false),
  autocomplete: z.boolean().optional().default(false),
  choices: z.array(commandOptionChoiceSchema).max(25).optional(),
});

const upsertCommandSchema = z.object({
  name: z.string().trim().min(1).max(32),
  description: z.string().trim().min(1).max(100),
  type: z.enum(['slash', 'message_context', 'user_context']).optional().default('slash'),
  options: z.array(commandOptionSchema).max(25).optional().default([]),
  defaultMemberPermissions: z.union([z.string(), z.number().int().nonnegative()]).optional().default('0'),
});

const webhookBodySchema = z.object({
  url: z.string().url().nullable(),
  secret: z.string().min(8).max(128).nullable().optional(),
});

const updateBotBodySchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(400).optional(),
  avatarUrl: z.string().url().nullable().optional(),
  flags: z.coerce.number().int().min(0).optional(),
  user_app_scopes: z.array(z.string().trim().min(1)).max(20).optional(),
  isPublic: z.boolean().optional(),
  featured: z.boolean().optional(),
  category: z.string().trim().min(1).max(40).optional(),
});

const teamMemberBodySchema = z.object({
  userId: z.string().trim().min(1).optional(),
  username: z.string().trim().min(1).optional(),
});

export function createBotsRoutes(
  service: BotsService = defaultBotsService,
  gatewayHub?: BotGatewayHub,
  bridge: PlatformBridge = defaultPlatformBridge
): FastifyPluginAsync {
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
          type: body.type,
          options: body.options,
          defaultMemberPermissions: String(body.defaultMemberPermissions),
        });
        return { command };
      }
    );

    app.get(
      '/gateway/bot',
      {
        schema: {
          description: 'Get recommended WebSocket gateway URL and shard count for this bot',
          tags: ['Gateway'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const bot = await service.authenticateBotToken(request.headers.authorization);
        const activeSpaces = await service.countSpaceInstalls(bot.botId);
        const shards = Math.max(1, Math.min(16, activeSpaces));
        return {
          url: '/gateway',
          shards,
          activeSpaces,
          sessionStartLimit: {
            total: 1000,
            remaining: 1000,
            resetAfter: 86_400_000,
          },
        };
      }
    );

    app.get(
      '/bots/presence',
      {
        schema: {
          description: 'Get live custom presence and status for one or more bots',
          tags: ['Bots'],
        },
      },
      async (request) => {
        const query = (request.query as { botIds?: string }) || {};
        const ids = (query.botIds ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 100);
        const presences = gatewayHub ? gatewayHub.getPresences(ids) : {};
        return { presences };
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
        const presence = gatewayHub ? gatewayHub.getBotPresence(id) : null;
        return { bot, presence };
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
            user_app_scopes: body.user_app_scopes,
            isPublic: body.isPublic,
            featured: body.featured,
            category: body.category,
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
          const botProfile = await service.getBotById(id);

          let spaceEncryptionEnabled = false;
          if (body.targetType === 'space') {
            const verified =
              Boolean(botProfile.isVerified) ||
              (botProfile.flags & BotFlags.VERIFIED) === BotFlags.VERIFIED;
            if (!verified) {
              const alreadyInstalled = await service.hasSpaceInstall(id, body.targetId);
              if (!alreadyInstalled) {
                const spaceCount = await service.countSpaceInstalls(id);
                if (spaceCount >= 100) {
                  throw new ForbiddenError(
                    'Unverified bots cannot be installed in more than 100 Spaces',
                    'verification_required'
                  );
                }
              }
            }

            const spRes = await bridge.installBotInSpace({
              spaceId: body.targetId,
              botId: id,
              name: botProfile.name,
              avatarUrl: botProfile.avatarUrl,
              permissions: String(body.permissions),
              addedBy: request.user!.userId,
            });
            spaceEncryptionEnabled = Boolean(spRes?.encryptionEnabled);
          }

          const install = await service.installBot({
            botId: id,
            targetId: body.targetId,
            targetType: body.targetType,
            permissions: body.permissions,
            installedBy: request.user!.userId,
            user_app_scopes: body.user_app_scopes,
          });
          return reply.status(201).send({ install, spaceEncryptionEnabled });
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
            type: body.type,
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

      authedApp.get(
        '/bots/:id/manage',
        {
          schema: {
            description: 'Get full bot details including webhook and team for authorized managers',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const { id } = request.params as { id: string };
          const bot = await service.getManageableBot(id, request.user!.userId);
          return { bot };
        }
      );

      authedApp.patch(
        '/bots/:id',
        {
          schema: {
            description: 'Update bot profile metadata and gateway intents',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const { id } = request.params as { id: string };
          const body = updateBotBodySchema.parse(request.body ?? {});
          const bot = await service.updateBot({
            botId: id,
            actorUserId: request.user!.userId,
            ...body,
          });
          return { bot };
        }
      );

      authedApp.post(
        '/bots/:id/token/regenerate',
        {
          schema: {
            description: 'Regenerate a bot token, store only its SHA-256 hash, and return plaintext once',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const { id } = request.params as { id: string };
          return service.regenerateToken(id, request.user!.userId);
        }
      );

      authedApp.delete(
        '/bots/:id/commands/:name',
        {
          schema: {
            description: 'Delete a registered slash command by name',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const { id, name } = request.params as { id: string; name: string };
          await service.deleteCommand(id, request.user!.userId, name);
          return reply.status(204).send();
        }
      );

      authedApp.post(
        '/bots/:id/team',
        {
          schema: {
            description: 'Add a Nebron developer to the bot management team',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const { id } = request.params as { id: string };
          const body = teamMemberBodySchema.parse(request.body ?? {});
          let targetUserId = body.userId;

          if (!targetUserId && body.username) {
            const cleanUsername = body.username.replace(/^@/, '');
            const res = await fetch(
              `${env.CORE_URL.replace(/\/+$/, '')}/users/username/${encodeURIComponent(cleanUsername)}`,
              { signal: AbortSignal.timeout(3000) }
            ).catch(() => null);
            if (res && res.ok) {
              const json = (await res.json()) as { userId?: string; id?: string; user?: { userId?: string; id?: string } };
              targetUserId = json?.userId ?? json?.id ?? json?.user?.userId ?? json?.user?.id;
            }
          }

          if (!targetUserId) {
            throw new Error('Must provide a valid userId or resolvable username');
          }

          const bot = await service.addTeamMember(id, request.user!.userId, targetUserId);
          return { bot };
        }
      );

      authedApp.delete(
        '/bots/:id/team/:memberId',
        {
          schema: {
            description: 'Remove a developer from the bot management team',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const { id, memberId } = request.params as { id: string; memberId: string };
          const bot = await service.removeTeamMember(id, request.user!.userId, memberId);
          return { bot };
        }
      );

      authedApp.get(
        '/bots/:id/analytics',
        {
          schema: {
            description: 'Get bot message count, API calls, and WebSocket uptime metrics',
            tags: ['Bots'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const { id } = request.params as { id: string };
          const bot = await service.getManageableBot(id, request.user!.userId);
          const wsStats = gatewayHub?.getBotMetrics(id) ?? {
            isOnline: false,
            activeConnections: 0,
            wsUptimeSeconds: 0,
          };
          return {
            botId: id,
            messageCount: bot.messageCount,
            apiCalls: bot.apiCalls,
            isOnline: wsStats.isOnline,
            activeConnections: wsStats.activeConnections,
            wsUptimeSeconds: wsStats.wsUptimeSeconds,
          };
        }
      );
    });
  };
}
