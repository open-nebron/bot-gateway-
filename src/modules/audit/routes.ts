import crypto from 'node:crypto';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { z } from 'zod';
import { authenticateJwt } from '../../plugins/jwt.js';
import {
  getBotAuditLogsCollection,
  getBotIncomingWebhooksCollection,
  getBotsCollection,
  getDb,
  type BotAuditLogDocument,
} from '../../plugins/mongo.js';
import { sha256Hex, timingSafeEqualHex } from '../../utils/crypto.js';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../../utils/errors.js';
import { BotsService, defaultBotsService } from '../bots/service.js';
import { defaultPlatformBridge, type PlatformBridge } from '../bridges/platform-bridge.js';
import { recordBotAuditLog } from './logger.js';

export interface AuditWebhookRouteDeps {
  db?: Db;
  botsService?: BotsService;
  bridge?: PlatformBridge;
}

const createWebhookSchema = z.object({
  channelId: z.string().trim().min(1),
  name: z.string().trim().min(1).max(80).optional().default('Incoming Webhook'),
});

const executeWebhookSchema = z.object({
  content: z.string().max(4000).optional().default(''),
  cards: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  panels: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  embeds: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  components: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
});

async function assertTeamAccess(db: Db, botId: string, actorUserId: string): Promise<void> {
  if (!ObjectId.isValid(botId)) {
    throw new NotFoundError('Bot not found', 'bot_not_found');
  }
  const bot = await getBotsCollection(db).findOne({ _id: new ObjectId(botId) });
  if (!bot) {
    throw new NotFoundError('Bot not found', 'bot_not_found');
  }
  const allowed = bot.ownerId === actorUserId || (bot.teamMemberIds ?? []).includes(actorUserId);
  if (!allowed) {
    throw new ForbiddenError('Only bot team members can access management logs or webhooks');
  }
}

export function createAuditAndWebhookRoutes(
  deps: AuditWebhookRouteDeps = {}
): FastifyPluginAsync {
  const resolveDb = () => deps.db ?? getDb();
  const botsService =
    deps.botsService ?? (deps.db ? new BotsService(deps.db) : defaultBotsService);
  const bridge = deps.bridge ?? defaultPlatformBridge;

  return async (app: FastifyInstance) => {
    // Public incoming webhook trigger endpoint (authenticates by :webhookId + :token)
    app.post(
      '/webhooks/:webhookId/:token',
      {
        schema: {
          description: 'Execute a no-code incoming webhook to publish a bot message cleanly to a channel',
          tags: ['Webhooks'],
        },
      },
      async (request, reply) => {
        const { webhookId, token } = request.params as { webhookId: string; token: string };
        const db = resolveDb();

        const webhook = await getBotIncomingWebhooksCollection(db).findOne({ webhookId });
        if (!webhook) {
          throw new NotFoundError('Webhook not found', 'webhook_not_found');
        }

        const candidateHash = sha256Hex(token);
        if (!timingSafeEqualHex(candidateHash, webhook.tokenHash)) {
          throw new UnauthorizedError('Invalid webhook token');
        }

        const body = executeWebhookSchema.parse(request.body ?? {});
        const cards = body.cards ?? body.embeds;
        const panels = body.panels ?? body.components;
        if (
          !body.content.trim() &&
          !(cards && cards.length > 0) &&
          !(panels && panels.length > 0)
        ) {
          throw new BadRequestError(
            'Webhook payload must include content or cards',
            'empty_message'
          );
        }

        const conv = await bridge.getConversationMeta(webhook.channelId);
        if (!conv) {
          throw new NotFoundError('Target channel not found', 'channel_not_found');
        }
        if (conv.encryptionLocked) {
          throw new ForbiddenError(
            'E2E encryption is enabled on this channel; incoming webhooks are blocked',
            'channel_encrypted'
          );
        }

        const botDoc = ObjectId.isValid(webhook.botId)
          ? await getBotsCollection(db).findOne({ _id: new ObjectId(webhook.botId) })
          : null;

        const message = await bridge.sendBotMessage(webhook.channelId, {
          senderId: webhook.botId,
          content: body.content,
          cards,
          panels,
          botName: webhook.name || botDoc?.name || 'Webhook',
          botAvatarUrl: botDoc?.avatarUrl ?? null,
        });

        await botsService.incrementStats(webhook.botId, { apiCalls: 1, messageCount: 1 });
        await recordBotAuditLog({
          db,
          botId: webhook.botId,
          actorId: `webhook:${webhook.webhookId}`,
          actionType: 'WEBHOOK_EXECUTE',
          targetId: webhook.channelId,
          metadata: {
            webhookId: webhook.webhookId,
            webhookName: webhook.name,
            messageId: (message as any).id ?? (message as any).messageId ?? null,
          },
        });

        return reply.status(201).send({ data: message });
      }
    );

    // Developer dashboard routes (authenticated by User JWT + bot team membership)
    app.register(async (authed) => {
      authed.addHook('preHandler', authenticateJwt);

      authed.get(
        '/bots/:id/audit-logs',
        {
          schema: {
            description: 'Query structured bot & User App audit logs with Action Type, Date, and Target filters',
            tags: ['Audit'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const { id } = request.params as { id: string };
          const db = resolveDb();
          await assertTeamAccess(db, id, request.user!.userId);

          const q = z
            .object({
              actionType: z.string().trim().optional(),
              targetId: z.string().trim().optional(),
              from: z.string().trim().optional(),
              to: z.string().trim().optional(),
              limit: z.coerce.number().int().min(1).max(200).optional().default(50),
            })
            .parse(request.query ?? {});

          const filter: Record<string, any> = { botId: id };
          if (q.actionType) {
            filter.actionType = q.actionType.toUpperCase();
          }
          if (q.targetId) {
            filter.targetId = q.targetId;
          }
          if (q.from || q.to) {
            const range: Record<string, Date> = {};
            if (q.from) {
              const d = new Date(q.from);
              if (!Number.isNaN(d.getTime())) range.$gte = d;
            }
            if (q.to) {
              const d = new Date(q.to);
              if (!Number.isNaN(d.getTime())) range.$lte = d;
            }
            if (Object.keys(range).length > 0) {
              filter.createdAt = range;
            }
          }

          const docs: BotAuditLogDocument[] = await getBotAuditLogsCollection(db)
            .find(filter)
            .sort({ createdAt: -1 })
            .limit(q.limit)
            .toArray();

          return {
            logs: docs.map((d) => ({
              id: d._id ? d._id.toString() : '',
              botId: d.botId,
              actorId: d.actorId,
              actionType: d.actionType,
              targetId: d.targetId,
              metadata: d.metadata ?? {},
              createdAt:
                d.createdAt instanceof Date ? d.createdAt.toISOString() : String(d.createdAt),
            })),
          };
        }
      );

      authed.get(
        '/bots/:id/incoming-webhooks',
        {
          schema: {
            description: 'List configured incoming webhooks for a bot',
            tags: ['Webhooks'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const { id } = request.params as { id: string };
          const db = resolveDb();
          await assertTeamAccess(db, id, request.user!.userId);

          const docs = await getBotIncomingWebhooksCollection(db)
            .find({ botId: id })
            .sort({ createdAt: -1 })
            .toArray();

          return {
            webhooks: docs.map((w) => ({
              webhookId: w.webhookId,
              botId: w.botId,
              channelId: w.channelId,
              name: w.name,
              createdBy: w.createdBy,
              path: `/webhooks/${w.webhookId}/<secret-token>`,
              createdAt:
                w.createdAt instanceof Date ? w.createdAt.toISOString() : String(w.createdAt),
            })),
          };
        }
      );

      authed.post(
        '/bots/:id/incoming-webhooks',
        {
          schema: {
            description: 'Create an incoming webhook URL bound to a specific channel',
            tags: ['Webhooks'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const { id } = request.params as { id: string };
          const db = resolveDb();
          await assertTeamAccess(db, id, request.user!.userId);

          const body = createWebhookSchema.parse(request.body ?? {});
          const webhookId = crypto.randomUUID().replace(/-/g, '').slice(0, 18);
          const rawToken = crypto.randomBytes(24).toString('hex');
          const now = new Date();

          await getBotIncomingWebhooksCollection(db).insertOne({
            webhookId,
            botId: id,
            channelId: body.channelId,
            name: body.name,
            tokenHash: sha256Hex(rawToken),
            createdBy: request.user!.userId,
            createdAt: now,
          });

          const proto = request.protocol || 'http';
          const host = request.headers.host || 'localhost:4009';
          const path = `/webhooks/${webhookId}/${rawToken}`;

          return reply.status(201).send({
            webhook: {
              webhookId,
              botId: id,
              channelId: body.channelId,
              name: body.name,
              token: rawToken,
              path,
              url: `${proto}://${host}${path}`,
              createdAt: now.toISOString(),
            },
          });
        }
      );

      authed.delete(
        '/bots/:id/incoming-webhooks/:webhookId',
        {
          schema: {
            description: 'Delete an incoming webhook',
            tags: ['Webhooks'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const { id, webhookId } = request.params as { id: string; webhookId: string };
          const db = resolveDb();
          await assertTeamAccess(db, id, request.user!.userId);

          const existing = await getBotIncomingWebhooksCollection(db).findOne({
            botId: id,
            webhookId,
          });
          if (!existing) {
            throw new NotFoundError('Webhook not found', 'webhook_not_found');
          }

          await getBotIncomingWebhooksCollection(db).deleteOne({ botId: id, webhookId });
          return reply.status(204).send();
        }
      );
    });
  };
}
