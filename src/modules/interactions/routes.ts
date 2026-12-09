import crypto from 'node:crypto';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { z } from 'zod';
import { authenticateJwt } from '../../plugins/jwt.js';
import {
  getBotCommandsCollection,
  getBotInstallsCollection,
  getBotsCollection,
  getDb,
} from '../../plugins/mongo.js';
import { timingSafeEqualHex, sha256Hex } from '../../utils/crypto.js';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../../utils/errors.js';
import { BotsService, defaultBotsService } from '../bots/service.js';
import {
  defaultPlatformBridge,
  type PlatformBridge,
} from '../bridges/platform-bridge.js';
import type { BotEventDispatcher } from '../gateway/dispatcher.js';

export interface StoredInteraction {
  interactionId: string;
  tokenHash: string;
  botId: string;
  botName: string;
  botAvatarUrl: string | null;
  userId: string;
  conversationId: string;
  spaceId: string | null;
  type:
    | 'clickable'
    | 'dropdown'
    | 'trigger'
    | 'form_submit'
    | 'context_message'
    | 'context_user'
    | 'message_context'
    | 'user_context'
    | 'button'
    | 'select'
    | 'command'
    | 'modal_submit';
  expiresAt: number;
}

const createInteractionBodySchema = z.object({
  type: z.union([
    z.enum([
      'clickable',
      'dropdown',
      'trigger',
      'form_submit',
      'context_message',
      'context_user',
      'message_context',
      'user_context',
      'button',
      'select',
      'command',
      'modal_submit',
    ]),
    z.literal(2),
    z.literal(3),
    z.literal(5),
  ]),
  botId: z.string().min(1),
  conversationId: z.string().min(1),
  spaceId: z.string().nullable().optional(),
  messageId: z.string().optional(),
  targetMessageId: z.string().optional(),
  targetUserId: z.string().optional(),
  id: z.string().max(128).optional(),
  customId: z.string().max(128).optional(),
  values: z.array(z.string().max(200)).max(25).optional(),
  triggerName: z.string().max(64).optional(),
  commandName: z.string().max(64).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
  parentInteractionId: z.string().optional(),
});

const interactionCallbackDataSchema = z.object({
  content: z.string().max(4000).optional(),
  cards: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  panels: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  embeds: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  components: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  ephemeral: z.boolean().optional(),
  title: z.string().max(100).optional(),
  id: z.string().max(128).optional(),
  customId: z.string().max(128).optional(),
  fields: z.array(z.record(z.string(), z.unknown())).max(5).optional(),
});

const interactionCallbackBodySchema = interactionCallbackDataSchema.extend({
  type: z.union([z.enum(['message', 'form', 'modal']), z.literal(4), z.literal(9)]).default('message'),
  data: interactionCallbackDataSchema.optional(),
});

function normalizeInteractionType(
  raw:
    | 'clickable'
    | 'dropdown'
    | 'trigger'
    | 'form_submit'
    | 'context_message'
    | 'context_user'
    | 'message_context'
    | 'user_context'
    | 'button'
    | 'select'
    | 'command'
    | 'modal_submit'
    | 2
    | 3
    | 5
): StoredInteraction['type'] {
  if (raw === 2) return 'trigger';
  if (raw === 3) return 'clickable';
  if (raw === 5) return 'form_submit';
  return raw;
}

export interface InteractionRouteDeps {
  db?: Db;
  botsService?: BotsService;
  bridge?: PlatformBridge;
  eventDispatcher: BotEventDispatcher;
}

export function createInteractionsRoutes(deps: InteractionRouteDeps): FastifyPluginAsync {
  const botsService =
    deps.botsService ?? (deps.db ? new BotsService(deps.db) : defaultBotsService);
  const bridge = deps.bridge ?? defaultPlatformBridge;
  const resolveDb = () => deps.db ?? getDb();
  const pendingInteractions = new Map<string, StoredInteraction>();

  function pruneExpired(): void {
    const now = Date.now();
    for (const [id, item] of pendingInteractions.entries()) {
      if (item.expiresAt <= now) {
        pendingInteractions.delete(id);
      }
    }
  }

  async function processInteractionReply(params: {
    ctx: StoredInteraction;
    body: z.infer<typeof interactionCallbackBodySchema>;
  }): Promise<{ statusCode: number; payload: Record<string, unknown> }> {
    const { ctx, body } = params;
    const isForm = body.type === 'form' || body.type === 'modal' || body.type === 9;
    const inner = body.data ?? {};

    if (isForm) {
      const title = inner.title ?? body.title ?? 'Bot Input';
      const formId =
        inner.id ?? inner.customId ?? body.id ?? body.customId ?? `form_${ctx.interactionId}`;
      const fields = inner.fields ?? body.fields ?? [];
      if (fields.length === 0) {
        throw new BadRequestError('Form must include at least one input field', 'empty_modal');
      }
      const formPayload = { id: formId, title, fields };
      await bridge.openBotModal({
        targetUserId: ctx.userId,
        interactionId: ctx.interactionId,
        botId: ctx.botId,
        botName: ctx.botName,
        conversationId: ctx.conversationId,
        id: formId,
        customId: formId,
        title,
        fields,
        form: formPayload,
      });
      return {
        statusCode: 202,
        payload: {
          ok: true,
          deliveredTo: 'form',
          form: formPayload,
          interactionId: ctx.interactionId,
        },
      };
    }

    const content = inner.content ?? body.content ?? '';
    const cards = inner.cards ?? body.cards ?? inner.embeds ?? body.embeds;
    const panels = inner.panels ?? body.panels ?? inner.components ?? body.components;
    const ephemeral = Boolean(inner.ephemeral ?? body.ephemeral);

    const message = await bridge.sendBotMessage(ctx.conversationId, {
      senderId: ctx.botId,
      content,
      cards,
      panels,
      botName: ctx.botName,
      botAvatarUrl: ctx.botAvatarUrl,
      interactionId: ctx.interactionId,
      ephemeral,
      targetUserId: ephemeral ? ctx.userId : undefined,
    });

    return {
      statusCode: 201,
      payload: {
        data: message,
        ephemeral,
        interactionId: ctx.interactionId,
      },
    };
  }

  return async (app: FastifyInstance) => {
    const handleCreateInteraction = async (request: any, reply: any) => {
      pruneExpired();
      const body = createInteractionBodySchema.parse(request.body ?? {});
      const userId = request.user!.userId;
      const db = resolveDb();

      if (!ObjectId.isValid(body.botId)) {
        throw new NotFoundError('Bot not found', 'bot_not_found');
      }
      const botDoc = await getBotsCollection(db).findOne({ _id: new ObjectId(body.botId) });
      if (!botDoc) {
        throw new NotFoundError('Bot not found', 'bot_not_found');
      }

      const conv = await bridge.getConversationMeta(body.conversationId);
      if (!conv) {
        throw new NotFoundError('Channel not found', 'channel_not_found');
      }

      if (conv.encryptionLocked) {
        throw new ForbiddenError(
          'Bots cannot process interactions inside E2E encrypted channels',
          'channel_encrypted'
        );
      }

      const installs = getBotInstallsCollection(db);
      let install = null;
      if (conv.spaceId && (conv.kind === 'channel' || conv.kind === 'thread')) {
        install = await installs.findOne({
          botId: body.botId,
          targetId: conv.spaceId,
          targetType: 'space',
        });
      } else {
        const candidates = Array.from(new Set([...(conv.memberIds ?? []), body.conversationId, userId]));
        install = await installs.findOne({
          botId: body.botId,
          targetId: { $in: candidates },
          targetType: 'user',
        });
      }

      if (!install) {
        throw new ForbiddenError('Bot is not installed in this channel or DM', 'bot_not_installed');
      }

      const interactionId = `int_${crypto.randomBytes(12).toString('hex')}`;
      const token = `nb_int_${crypto.randomBytes(24).toString('hex')}`;
      const normalizedType = normalizeInteractionType(body.type);

      const stored: StoredInteraction = {
        interactionId,
        tokenHash: sha256Hex(token),
        botId: body.botId,
        botName: botDoc.name,
        botAvatarUrl: botDoc.avatarUrl ?? null,
        userId,
        conversationId: body.conversationId,
        spaceId: body.spaceId ?? conv.spaceId ?? null,
        type: normalizedType,
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
      pendingInteractions.set(interactionId, stored);

      const targetId = body.id ?? body.customId ?? null;
      const triggerName = body.triggerName ?? body.commandName ?? null;
      const targetMessageId = body.targetMessageId ?? body.messageId ?? null;
      const targetUserId = body.targetUserId ?? null;

      await deps.eventDispatcher.handlePlatformEvent('bot.interaction.created', {
        interactionId,
        token,
        botId: body.botId,
        spaceId: stored.spaceId,
        channelId: body.conversationId,
        conversationId: body.conversationId,
        messageId: targetMessageId,
        targetMessageId,
        targetUserId,
        userId,
        type: normalizedType,
        data: {
          id: targetId,
          customId: targetId,
          values: body.values ?? [],
          triggerName,
          commandName: triggerName,
          targetMessageId,
          targetUserId,
          options: body.options ?? {},
          fields: body.fields ?? {},
          parentInteractionId: body.parentInteractionId ?? null,
        },
      });

      return reply.status(201).send({
        interactionId,
        token,
        dispatched: true,
      });
    };

    // Mount both /interactions and /bot-gateway/interactions for clean compatibility
    app.post(
      '/interactions',
      {
        preHandler: authenticateJwt,
        schema: {
          description: 'Trigger a bot interaction (button click, select menu, slash command, or modal submit)',
          tags: ['Interactions'],
          security: [{ bearerAuth: [] }],
        },
      },
      handleCreateInteraction
    );

    app.post(
      '/bot-gateway/interactions',
      {
        preHandler: authenticateJwt,
        schema: {
          description: 'Route a user component click, slash command, or modal submission to the owning bot',
          tags: ['Interactions'],
          security: [{ bearerAuth: [] }],
        },
      },
      handleCreateInteraction
    );

    app.get(
      '/channels/:id/commands',
      {
        preHandler: authenticateJwt,
        schema: {
          description: 'List installed bot slash commands available in a conversation or space channel',
          tags: ['Interactions'],
          security: [{ bearerAuth: [] }],
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const conv = await bridge.getConversationMeta(id);
        if (!conv || conv.encryptionLocked) {
          return { commands: [] };
        }

        const db = resolveDb();
        const installs = getBotInstallsCollection(db);
        const installDocs =
          conv.spaceId && (conv.kind === 'channel' || conv.kind === 'thread')
            ? await installs.find({ targetId: conv.spaceId, targetType: 'space' }).toArray()
            : await installs
                .find({
                  targetId: { $in: Array.from(new Set([...(conv.memberIds ?? []), id])) },
                  targetType: 'user',
                })
                .toArray();

        const botIds = Array.from(new Set(installDocs.map((i) => i.botId)));
        if (botIds.length === 0) {
          return { commands: [] };
        }

        const botObjectIds = botIds.filter((b) => ObjectId.isValid(b)).map((b) => new ObjectId(b));
        const botDocs = await getBotsCollection(db)
          .find({ _id: { $in: botObjectIds } })
          .toArray();
        const botMap = new Map(botDocs.map((b) => [b._id!.toString(), b]));

        const commandDocs = await getBotCommandsCollection(db)
          .find({ botId: { $in: botIds } })
          .toArray();

        const commands = commandDocs.map((c) => {
          const bot = botMap.get(c.botId);
          return {
            id: c._id?.toString() ?? `${c.botId}:${c.name}`,
            botId: c.botId,
            botName: bot?.name ?? 'Bot',
            botAvatarUrl: bot?.avatarUrl ?? null,
            name: c.name,
            description: c.description,
            type: c.type ?? 'slash',
            options: c.options ?? [],
          };
        });

        return { commands };
      }
    );

    app.post(
      '/interactions/:id/:token/callback',
      {
        schema: {
          description: 'Fulfill a pending interaction with a public/ephemeral message or modal prompt',
          tags: ['Interactions'],
        },
      },
      async (request, reply) => {
        pruneExpired();
        const { id, token } = request.params as { id: string; token: string };
        const ctx = pendingInteractions.get(id);
        if (!ctx) {
          throw new NotFoundError('Interaction expired or not found', 'interaction_not_found');
        }
        if (!timingSafeEqualHex(ctx.tokenHash, sha256Hex(token))) {
          throw new UnauthorizedError('Invalid interaction token');
        }
        const body = interactionCallbackBodySchema.parse(request.body ?? {});
        const result = await processInteractionReply({ ctx, body });
        return reply.status(result.statusCode).send(result.payload);
      }
    );

    app.post(
      '/interactions/:id/reply',
      {
        schema: {
          description: 'Fulfill a pending interaction authenticated with Bot token',
          tags: ['Interactions'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        pruneExpired();
        const bot = await botsService.authenticateBotToken(request.headers.authorization);
        const { id } = request.params as { id: string };
        const ctx = pendingInteractions.get(id);
        if (!ctx) {
          throw new NotFoundError('Interaction expired or not found', 'interaction_not_found');
        }
        if (ctx.botId !== bot.botId) {
          throw new ForbiddenError('Interaction does not belong to this bot');
        }
        const body = interactionCallbackBodySchema.parse(request.body ?? {});
        const result = await processInteractionReply({ ctx, body });
        return reply.status(result.statusCode).send(result.payload);
      }
    );
  };
}
