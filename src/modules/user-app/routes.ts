import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { ObjectId, type Db } from 'mongodb';
import { z } from 'zod';
import { authenticateJwt, verifyUserAppToken } from '../../plugins/jwt.js';
import {
  getBotInstallsCollection,
  getBotsCollection,
  getDb,
} from '../../plugins/mongo.js';
import { getRedisClient } from '../../plugins/redis.js';
import { generateOAuthCode, sha256Hex } from '../../utils/crypto.js';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../../utils/errors.js';
import { recordBotAuditLog } from '../audit/logger.js';
import { defaultPlatformBridge, type PlatformBridge } from '../bridges/platform-bridge.js';

export interface UserAppRouteDeps {
  db?: Db;
  bridge?: PlatformBridge;
}

const createPostSchema = z.object({
  body: z.string().trim().min(1).max(500),
  imageKey: z.string().nullable().optional(),
});

const createCommentSchema = z.object({
  postId: z.string().min(1),
  body: z.string().trim().min(1).max(300),
  parentCommentId: z.string().nullable().optional(),
});

const sendMessageSchema = z.object({
  channelId: z.string().min(1).optional(),
  conversationId: z.string().min(1).optional(),
  content: z.string().max(4000).optional().default(''),
  cards: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  panels: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  replyToId: z.string().min(1).optional(),
});

function hasAnyScope(granted: string[], required: string[]): boolean {
  return required.some((r) => granted.includes(r));
}

export function createUserAppRoutes(deps: UserAppRouteDeps = {}): FastifyPluginAsync {
  const resolveDb = () => deps.db ?? getDb();
  const bridge = deps.bridge ?? defaultPlatformBridge;

  return async (app: FastifyInstance) => {
    // End-user management routes (authenticated by User JWT)
    app.register(async (userRoutes) => {
      userRoutes.addHook('preHandler', authenticateJwt);

      userRoutes.get(
        '/user-app/installs',
        {
          schema: {
            description: 'List User Apps authorized by the current user (Settings -> Connected Apps)',
            tags: ['UserApp'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const userId = request.user!.userId;
          const db = resolveDb();
          const installs = await getBotInstallsCollection(db)
            .find({ targetId: userId, targetType: 'user' })
            .toArray();

          const botObjectIds = installs
            .map((i) => i.botId)
            .filter((id) => ObjectId.isValid(id))
            .map((id) => new ObjectId(id));

          const botDocs =
            botObjectIds.length > 0
              ? await getBotsCollection(db)
                  .find({ _id: { $in: botObjectIds } })
                  .toArray()
              : [];
          const botMap = new Map(botDocs.map((b) => [b._id!.toString(), b]));

          return {
            apps: installs.map((inst) => {
              const bot = botMap.get(inst.botId);
              return {
                botId: inst.botId,
                name: bot?.name ?? 'Unknown App',
                description: bot?.description ?? '',
                avatarUrl: bot?.avatarUrl ?? null,
                isVerified: Boolean(bot?.isVerified),
                scopes:
                  Array.isArray(inst.user_app_scopes) && inst.user_app_scopes.length > 0
                    ? inst.user_app_scopes
                    : (bot?.user_app_scopes ?? []),
                installedAt:
                  inst.createdAt instanceof Date
                    ? inst.createdAt.toISOString()
                    : String(inst.createdAt),
              };
            }),
          };
        }
      );

      userRoutes.post(
        '/user-app/authorize',
        {
          schema: {
            description: 'Install/authorize a User App onto the current user account and issue delegated access_token',
            tags: ['UserApp'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const body = z
            .object({
              botId: z.string().min(1),
              scopes: z.array(z.string().min(1)).max(20).optional(),
            })
            .parse(request.body ?? {});
          const userId = request.user!.userId;
          const db = resolveDb();

          if (!ObjectId.isValid(body.botId)) {
            throw new NotFoundError('Bot application not found', 'bot_not_found');
          }
          const bot = await getBotsCollection(db).findOne({ _id: new ObjectId(body.botId) });
          if (!bot) {
            throw new NotFoundError('Bot application not found', 'bot_not_found');
          }

          const scopes =
            body.scopes && body.scopes.length > 0
              ? body.scopes
              : Array.isArray(bot.user_app_scopes) && bot.user_app_scopes.length > 0
                ? bot.user_app_scopes
                : ['feed.write', 'chat.read', 'notifications.read'];

          const now = new Date();
          const install = await getBotInstallsCollection(db).findOneAndUpdate(
            { botId: body.botId, targetId: userId },
            {
              $set: {
                targetType: 'user',
                permissions: '0',
                user_app_scopes: scopes,
                installedBy: userId,
              },
              $setOnInsert: {
                botId: body.botId,
                targetId: userId,
                createdAt: now,
              },
            },
            { upsert: true, returnDocument: 'after' }
          );

          try {
            await getRedisClient().del(`revoked:userapp:${userId}:${body.botId}`);
          } catch {
            // Optional Redis
          }

          const accessToken = await bridge.mintUserAppAccessToken({
            userId,
            botId: body.botId,
            scopes,
          });
          const code = generateOAuthCode();

          await recordBotAuditLog({
            db,
            botId: body.botId,
            actorId: userId,
            actionType: 'USER_APP_AUTHORIZE',
            targetId: userId,
            metadata: { scopes },
          });

          return reply.status(201).send({
            install,
            code,
            access_token: accessToken,
            token_type: 'Bearer',
            scopes,
          });
        }
      );

      userRoutes.delete(
        '/user-app/installs/:botId',
        {
          schema: {
            description: 'Revoke a User App installation and invalidate all delegated tokens for this user',
            tags: ['UserApp'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const { botId } = request.params as { botId: string };
          const userId = request.user!.userId;
          const db = resolveDb();

          const installsCol = getBotInstallsCollection(db);
          const existing = await installsCol.findOne({
            botId,
            targetId: userId,
            targetType: 'user',
          });

          if (!existing) {
            throw new NotFoundError('User App installation not found', 'install_not_found');
          }

          await installsCol.deleteOne({
            botId,
            targetId: userId,
            targetType: 'user',
          });

          try {
            await getRedisClient().set(`revoked:userapp:${userId}:${botId}`, '1', 'EX', 86400 * 7);
          } catch {
            // Optional Redis
          }

          await recordBotAuditLog({
            db,
            botId,
            actorId: userId,
            actionType: 'USER_APP_REVOKE',
            targetId: userId,
          });

          return reply.status(200).send({ revoked: true, botId });
        }
      );
    });

    // Delegated User App proxy routes (authenticated by Bearer delegated access_token)
    app.register(async (delegatedRoutes) => {
      delegatedRoutes.addHook('preHandler', async (request) => {
        const authHeader = request.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
          throw new UnauthorizedError('Missing or invalid User App Authorization header');
        }
        const token = authHeader.slice('Bearer '.length).trim();
        const ctx = await verifyUserAppToken(token);
        const db = resolveDb();

        try {
          const isRevoked = await getRedisClient().get(
            `revoked:userapp:${ctx.userId}:${ctx.botId}`
          );
          if (isRevoked) {
            throw new UnauthorizedError('User App access has been revoked');
          }
        } catch (err: any) {
          if (err instanceof UnauthorizedError) throw err;
        }

        const install = await getBotInstallsCollection(db).findOne({
          botId: ctx.botId,
          targetId: ctx.userId,
          targetType: 'user',
        });
        if (!install) {
          throw new UnauthorizedError('User App access has been revoked or uninstalled');
        }

        request.userApp = ctx;
      });

      delegatedRoutes.post(
        '/user-app/posts',
        {
          schema: {
            description: 'Publish a feed post on behalf of the authorizing user (viaBotId attached)',
            tags: ['UserApp'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const ctx = request.userApp!;
          if (!hasAnyScope(ctx.scopes, ['feed.write', 'posts.write'])) {
            throw new ForbiddenError('Missing feed.write scope', 'insufficient_scope');
          }
          const body = createPostSchema.parse(request.body ?? {});
          const db = resolveDb();
          const botDoc = ObjectId.isValid(ctx.botId)
            ? await getBotsCollection(db).findOne({ _id: new ObjectId(ctx.botId) })
            : null;

          const post = await bridge.createUserAppPost({
            authorId: ctx.userId,
            body: body.body,
            imageKey: body.imageKey ?? null,
            viaBotId: ctx.botId,
            viaBotName: botDoc?.name ?? 'Nebron App',
          });

          await recordBotAuditLog({
            db,
            botId: ctx.botId,
            actorId: ctx.userId,
            actionType: 'POST_CREATE',
            targetId: String((post as any).id ?? ctx.userId),
            metadata: { viaUserApp: true },
          });

          return reply.status(201).send(post);
        }
      );

      delegatedRoutes.post(
        '/user-app/comments',
        {
          schema: {
            description: 'Comment on a post on behalf of the authorizing user (viaBotId attached)',
            tags: ['UserApp'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const ctx = request.userApp!;
          if (!hasAnyScope(ctx.scopes, ['feed.write', 'comments.write'])) {
            throw new ForbiddenError('Missing feed.write scope', 'insufficient_scope');
          }
          const body = createCommentSchema.parse(request.body ?? {});
          const db = resolveDb();
          const botDoc = ObjectId.isValid(ctx.botId)
            ? await getBotsCollection(db).findOne({ _id: new ObjectId(ctx.botId) })
            : null;

          const comment = await bridge.createUserAppComment({
            authorId: ctx.userId,
            postId: body.postId,
            body: body.body,
            parentCommentId: body.parentCommentId ?? null,
            viaBotId: ctx.botId,
            viaBotName: botDoc?.name ?? 'Nebron App',
          });

          await recordBotAuditLog({
            db,
            botId: ctx.botId,
            actorId: ctx.userId,
            actionType: 'COMMENT_CREATE',
            targetId: String((comment as any).id ?? body.postId),
            metadata: { postId: body.postId, viaUserApp: true },
          });

          return reply.status(201).send(comment);
        }
      );

      delegatedRoutes.get(
        '/user-app/notifications',
        {
          schema: {
            description: "Fetch the authorizing user's unread notifications via User App",
            tags: ['UserApp'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request) => {
          const ctx = request.userApp!;
          if (!hasAnyScope(ctx.scopes, ['notifications.read'])) {
            throw new ForbiddenError('Missing notifications.read scope', 'insufficient_scope');
          }
          const q = z
            .object({
              limit: z.coerce.number().int().min(1).max(50).optional().default(20),
              before: z.string().optional(),
            })
            .parse(request.query ?? {});

          const data = await bridge.getUserUnreadNotifications({
            userId: ctx.userId,
            limit: q.limit,
            before: q.before,
          });

          await recordBotAuditLog({
            db: resolveDb(),
            botId: ctx.botId,
            actorId: ctx.userId,
            actionType: 'NOTIFICATIONS_READ',
            targetId: ctx.userId,
            metadata: { viaUserApp: true },
          });

          return data;
        }
      );

      delegatedRoutes.post(
        '/user-app/messages',
        {
          schema: {
            description: 'Send a message on behalf of the user (strictly blocked on E2E encrypted channels)',
            tags: ['UserApp'],
            security: [{ bearerAuth: [] }],
          },
        },
        async (request, reply) => {
          const ctx = request.userApp!;
          if (!hasAnyScope(ctx.scopes, ['chat.write', 'messages.write'])) {
            throw new ForbiddenError('Missing chat.write scope', 'insufficient_scope');
          }

          const body = sendMessageSchema.parse(request.body ?? {});
          const convId = body.conversationId ?? body.channelId;
          if (!convId) {
            throw new BadRequestError('conversationId or channelId is required', 'missing_channel');
          }

          if (
            !body.content.trim() &&
            !(body.cards && body.cards.length > 0) &&
            !(body.panels && body.panels.length > 0)
          ) {
            throw new BadRequestError('Message must contain content, cards, or panels', 'empty_message');
          }

          const conv = await bridge.getConversationMeta(convId);
          if (!conv) {
            throw new NotFoundError('Conversation not found', 'channel_not_found');
          }

          // CRITICAL E2E RULE: User Apps cannot read or send messages in E2E encrypted chats
          if (conv.encryptionLocked) {
            throw new ForbiddenError(
              'E2E encryption is enabled on this chat; User Apps cannot send messages here',
              'channel_encrypted'
            );
          }

          const db = resolveDb();
          const botDoc = ObjectId.isValid(ctx.botId)
            ? await getBotsCollection(db).findOne({ _id: new ObjectId(ctx.botId) })
            : null;

          const message = await bridge.sendUserAppMessage(convId, {
            senderId: ctx.userId,
            viaBotId: ctx.botId,
            viaBotName: botDoc?.name ?? 'Nebron App',
            content: body.content,
            cards: body.cards,
            panels: body.panels,
            ...(body.replyToId ? { replyToId: body.replyToId } : {}),
          });

          await recordBotAuditLog({
            db,
            botId: ctx.botId,
            actorId: ctx.userId,
            actionType: 'MESSAGE_CREATE',
            targetId: convId,
            metadata: { viaUserApp: true, messageId: (message as any).id ?? null },
          });

          return reply.status(201).send({ data: message });
        }
      );
    });
  };
}
