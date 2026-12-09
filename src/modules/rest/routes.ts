import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { PermissionBits } from '@nebron/permissions';
import { getDb } from '../../plugins/mongo.js';
import { BotTokenBucketLimiter } from '../../plugins/rate-limit.js';
import { BadRequestError } from '../../utils/errors.js';
import { BotsService, defaultBotsService } from '../bots/service.js';
import { defaultPlatformBridge, type PlatformBridge } from '../bridges/platform-bridge.js';
import { assertChannelPermission, assertSpacePermission } from '../permissions/guard.js';

const sendMessageBodySchema = z.object({
  content: z.string().max(4000).optional().default(''),
  cards: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  panels: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  embeds: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  components: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
});

const editMessageBodySchema = z.object({
  content: z.string().max(4000).optional(),
  cards: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  panels: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  embeds: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  components: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
});

export interface BotRestRouteDeps {
  db?: Db;
  botsService?: BotsService;
  bridge?: PlatformBridge;
  rateLimiter?: BotTokenBucketLimiter;
}

export function createBotRestRoutes(deps: BotRestRouteDeps = {}): FastifyPluginAsync {
  const botsService = deps.botsService ?? (deps.db ? new BotsService(deps.db) : defaultBotsService);
  const bridge = deps.bridge ?? defaultPlatformBridge;
  const rateLimiter = deps.rateLimiter ?? new BotTokenBucketLimiter();
  const resolveDb = () => deps.db ?? getDb();

  return async (app: FastifyInstance) => {
    app.addHook('preHandler', async (request, reply) => {
      const bot = await botsService.authenticateBotToken(request.headers.authorization);
      request.bot = bot;

      const limitResult = await rateLimiter.consume(bot.botId);
      rateLimiter.applyHeadersAndAssert(reply, limitResult);
      await botsService.incrementStats(bot.botId, { apiCalls: 1 });
    });

    app.post(
      '/channels/:id/messages',
      {
        schema: {
          description: 'Send a bot message with optional embeds and interactive components',
          tags: ['REST'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const body = sendMessageBodySchema.parse(request.body ?? {});
        const cards = body.cards ?? body.embeds;
        const panels = body.panels ?? body.components;
        if (
          !body.content.trim() &&
          !(cards && cards.length > 0) &&
          !(panels && panels.length > 0)
        ) {
          throw new BadRequestError(
            'Message must contain content, cards, or panels',
            'empty_message'
          );
        }

        const bot = request.bot!;
        await assertChannelPermission({
          db: resolveDb(),
          bridge,
          botId: bot.botId,
          channelId: id,
          requiredBit: PermissionBits.SEND_MESSAGES,
        });

        const message = await bridge.sendBotMessage(id, {
          senderId: bot.botId,
          content: body.content,
          cards,
          panels,
          botName: bot.name,
          botAvatarUrl: bot.avatarUrl,
        });
        await botsService.incrementStats(bot.botId, { messageCount: 1 });

        return reply.status(201).send({ data: message });
      }
    );

    app.patch(
      '/channels/:id/messages/:msgId',
      {
        schema: {
          description: 'Edit a bot message in a channel',
          tags: ['REST'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const { id, msgId } = request.params as { id: string; msgId: string };
        const body = editMessageBodySchema.parse(request.body ?? {});
        const bot = request.bot!;

        await assertChannelPermission({
          db: resolveDb(),
          bridge,
          botId: bot.botId,
          channelId: id,
          requiredBit: PermissionBits.SEND_MESSAGES,
        });

        const updated = await bridge.editBotMessage(id, msgId, {
          senderId: bot.botId,
          content: body.content,
          cards: body.cards ?? body.embeds,
          panels: body.panels ?? body.components,
        });

        return { data: updated };
      }
    );

    app.delete(
      '/channels/:id/messages/:msgId',
      {
        schema: {
          description: 'Delete a message in a channel (requires MANAGE_MESSAGES)',
          tags: ['REST'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        const { id, msgId } = request.params as { id: string; msgId: string };
        const bot = request.bot!;

        await assertChannelPermission({
          db: resolveDb(),
          bridge,
          botId: bot.botId,
          channelId: id,
          requiredBit: PermissionBits.MANAGE_MESSAGES,
        });

        await bridge.deleteMessage(id, msgId);
        return reply.status(204).send();
      }
    );

    app.put(
      '/spaces/:id/members/:userId/roles/:roleId',
      {
        schema: {
          description: 'Assign a role to a Space member (requires MANAGE_ROLES)',
          tags: ['REST'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const { id, userId, roleId } = request.params as {
          id: string;
          userId: string;
          roleId: string;
        };
        const bot = request.bot!;

        await assertSpacePermission({
          db: resolveDb(),
          botId: bot.botId,
          spaceId: id,
          requiredBit: PermissionBits.MANAGE_ROLES,
        });

        const member = await bridge.addMemberRole(id, userId, roleId, bot.botId);
        return { member };
      }
    );

    app.post(
      '/channels/:id/typing',
      {
        schema: {
          description: 'Trigger a typing indicator in a channel',
          tags: ['REST'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const bot = request.bot!;

        await assertChannelPermission({
          db: resolveDb(),
          bridge,
          botId: bot.botId,
          channelId: id,
          requiredBit: PermissionBits.SEND_MESSAGES,
        });

        await bridge.triggerTyping(id, bot.botId);
        return reply.status(204).send();
      }
    );
  };
}
