import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { hasPermission, PermissionBits } from '@nebron/permissions';
import { getBotInstallsCollection, getDb } from '../../plugins/mongo.js';
import { BotTokenBucketLimiter } from '../../plugins/rate-limit.js';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../utils/errors.js';
import { recordBotAuditLog } from '../audit/logger.js';
import { BotsService, defaultBotsService } from '../bots/service.js';
import { defaultPlatformBridge, type PlatformBridge } from '../bridges/platform-bridge.js';
import { GatewayIntentBits, hasIntent } from '../gateway/protocol.js';
import { assertChannelPermission, assertSpacePermission } from '../permissions/guard.js';
import { mintBotLiveKitToken } from '../voice/token.js';

const attachmentInputSchema = z.object({
  fileKey: z.string().min(1),
  filename: z.string().min(1),
  contentType: z.string().optional(),
  size: z.number().optional(),
});

const sendMessageBodySchema = z.object({
  content: z.string().max(4000).optional().default(''),
  cards: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  panels: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  embeds: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  components: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  attachments: z.array(attachmentInputSchema).max(10).optional(),
  message_reference: z.object({ message_id: z.string().min(1) }).optional(),
  replyToId: z.string().min(1).optional(),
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
        const attachments = body.attachments;
        if (
          !body.content.trim() &&
          !(cards && cards.length > 0) &&
          !(panels && panels.length > 0) &&
          !(attachments && attachments.length > 0)
        ) {
          throw new BadRequestError(
            'Message must contain content, cards, panels, or attachments',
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

        const replyToId = body.message_reference?.message_id ?? body.replyToId ?? null;
        const message = await bridge.sendBotMessage(id, {
          senderId: bot.botId,
          content: body.content,
          cards,
          panels,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(replyToId ? { replyToId } : {}),
          botName: bot.name,
          botAvatarUrl: bot.avatarUrl,
        });
        await botsService.incrementStats(bot.botId, { messageCount: 1 });
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'MESSAGE_CREATE',
          targetId: id,
          metadata: { messageId: (message as any).id ?? (message as any).messageId ?? null },
        });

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
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'MESSAGE_EDIT',
          targetId: id,
          metadata: { messageId: msgId },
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
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'MESSAGE_DELETE',
          targetId: id,
          metadata: { messageId: msgId },
        });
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
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'ROLE_UPDATE',
          targetId: userId,
          metadata: { spaceId: id, roleId, operation: 'add' },
        });
        return { member };
      }
    );

    app.delete(
      '/spaces/:id/members/:userId/roles/:roleId',
      {
        schema: {
          description: 'Remove a role from a Space member (requires MANAGE_ROLES)',
          tags: ['Moderation'],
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

        const member = await bridge.removeMemberRole(id, userId, roleId, bot.botId);
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'ROLE_UPDATE',
          targetId: userId,
          metadata: { spaceId: id, roleId, operation: 'remove' },
        });
        return { member };
      }
    );

    app.put(
      '/spaces/:id/bans/:userId',
      {
        schema: {
          description: 'Ban a user from a Space (requires BAN_MEMBERS)',
          tags: ['Moderation'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        const { id, userId } = request.params as { id: string; userId: string };
        const body = z
          .object({ reason: z.string().max(500).nullable().optional() })
          .parse(request.body ?? {});
        const bot = request.bot!;

        await assertSpacePermission({
          db: resolveDb(),
          botId: bot.botId,
          spaceId: id,
          requiredBit: PermissionBits.BAN_MEMBERS,
        });

        await bridge.banMember(id, userId, bot.botId, body.reason ?? null);
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'BAN_MEMBER',
          targetId: userId,
          metadata: { spaceId: id, reason: body.reason ?? null },
        });
        return reply.status(200).send({ banned: true, userId });
      }
    );

    app.delete(
      '/spaces/:id/bans/:userId',
      {
        schema: {
          description: 'Unban a user in a Space (requires BAN_MEMBERS)',
          tags: ['Moderation'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        const { id, userId } = request.params as { id: string; userId: string };
        const bot = request.bot!;

        await assertSpacePermission({
          db: resolveDb(),
          botId: bot.botId,
          spaceId: id,
          requiredBit: PermissionBits.BAN_MEMBERS,
        });

        await bridge.unbanMember(id, userId, bot.botId);
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'UNBAN_MEMBER',
          targetId: userId,
          metadata: { spaceId: id },
        });
        return reply.status(204).send();
      }
    );

    app.delete(
      '/spaces/:id/members/:userId',
      {
        schema: {
          description: 'Kick a user from a Space (requires KICK_MEMBERS)',
          tags: ['Moderation'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        const { id, userId } = request.params as { id: string; userId: string };
        const body = z
          .object({ reason: z.string().max(500).nullable().optional() })
          .parse(request.body ?? {});
        const query = (request.query as { reason?: string }) ?? {};
        const bot = request.bot!;

        await assertSpacePermission({
          db: resolveDb(),
          botId: bot.botId,
          spaceId: id,
          requiredBit: PermissionBits.KICK_MEMBERS,
        });

        await bridge.kickMember(id, userId, bot.botId, body.reason ?? query.reason ?? null);
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'KICK_MEMBER',
          targetId: userId,
          metadata: { spaceId: id, reason: body.reason ?? query.reason ?? null },
        });
        return reply.status(204).send();
      }
    );

    app.patch(
      '/spaces/:id/members/:userId',
      {
        schema: {
          description: 'Timeout or clear timeout for a Space member (requires MUTE_MEMBERS)',
          tags: ['Moderation'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const { id, userId } = request.params as { id: string; userId: string };
        const body = z
          .object({
            communication_disabled_until: z.string().datetime({ offset: true }).nullable(),
            reason: z.string().max(500).nullable().optional(),
          })
          .parse(request.body ?? {});
        const bot = request.bot!;

        await assertSpacePermission({
          db: resolveDb(),
          botId: bot.botId,
          spaceId: id,
          requiredBit: PermissionBits.MUTE_MEMBERS,
        });

        const member = await bridge.timeoutMember(
          id,
          userId,
          bot.botId,
          body.communication_disabled_until,
          body.reason ?? null
        );
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'TIMEOUT_MEMBER',
          targetId: userId,
          metadata: {
            spaceId: id,
            until: body.communication_disabled_until,
            reason: body.reason ?? null,
          },
        });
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

    app.put(
      '/channels/:id/messages/:msgId/reactions/:emoji',
      {
        schema: {
          description: 'Add a reaction from the bot to a message',
          tags: ['REST'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        const { id, msgId, emoji } = request.params as {
          id: string;
          msgId: string;
          emoji: string;
        };
        const bot = request.bot!;

        await assertChannelPermission({
          db: resolveDb(),
          bridge,
          botId: bot.botId,
          channelId: id,
          requiredBit: PermissionBits.ADD_REACTIONS,
        });

        await bridge.addBotReaction(id, msgId, decodeURIComponent(emoji), bot.botId);
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'REACTION_ADD',
          targetId: id,
          metadata: { messageId: msgId, emoji: decodeURIComponent(emoji) },
        });
        return reply.status(204).send();
      }
    );

    app.delete(
      '/channels/:id/messages/:msgId/reactions/:emoji',
      {
        schema: {
          description: 'Remove a reaction added by the bot from a message',
          tags: ['REST'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        const { id, msgId, emoji } = request.params as {
          id: string;
          msgId: string;
          emoji: string;
        };
        const bot = request.bot!;

        await assertChannelPermission({
          db: resolveDb(),
          bridge,
          botId: bot.botId,
          channelId: id,
          requiredBit: PermissionBits.ADD_REACTIONS,
        });

        await bridge.removeBotReaction(id, msgId, decodeURIComponent(emoji), bot.botId);
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'REACTION_REMOVE',
          targetId: id,
          metadata: { messageId: msgId, emoji: decodeURIComponent(emoji) },
        });
        return reply.status(204).send();
      }
    );

    app.get(
      '/users/:userId',
      {
        schema: {
          description: 'Fetch a Nebron user or bot profile by ID',
          tags: ['Users'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const { userId } = request.params as { userId: string };
        const botProfile = await botsService.getBotById(userId).catch(() => null);
        if (botProfile) {
          return {
            user: {
              id: botProfile.id,
              userId: botProfile.id,
              username: botProfile.name,
              name: botProfile.name,
              avatarUrl: botProfile.avatarUrl,
              isBot: true,
            },
          };
        }

        const profile = await bridge.getUserProfile(userId);
        if (!profile) {
          throw new NotFoundError('User not found', 'user_not_found');
        }
        return { user: profile };
      }
    );

    app.post(
      '/users/:userId/messages',
      {
        schema: {
          description:
            'Send a direct message from the bot to a user (requires shared Space, explicit opt-in, or open DMs)',
          tags: ['DMs'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        const { userId } = request.params as { userId: string };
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
        const db = resolveDb();
        const installsCol = getBotInstallsCollection(db);

        const userInstall = await installsCol.findOne({
          botId: bot.botId,
          targetId: userId,
          targetType: 'user',
        });

        let allowed = Boolean(userInstall);
        if (!allowed) {
          const spaceInstalls = await installsCol
            .find({ botId: bot.botId, targetType: 'space' })
            .toArray();
          const spaceIds = spaceInstalls.map((s) => s.targetId).filter(Boolean);
          if (spaceIds.length > 0) {
            allowed = await bridge.checkUserSharesSpace(userId, spaceIds);
          }
        }

        if (!allowed) {
          const policy = await bridge.getUserDmPolicy(userId);
          allowed = policy === 'everyone';
        }

        if (!allowed) {
          throw new ForbiddenError(
            'Bot cannot DM this user without a shared Space or open DM policy',
            'dm_not_allowed'
          );
        }

        const replyToId = body.message_reference?.message_id ?? body.replyToId ?? null;
        const dmResult = await bridge.sendBotDirectMessage(userId, {
          senderId: bot.botId,
          content: body.content,
          cards,
          panels,
          ...(replyToId ? { replyToId } : {}),
          botName: bot.name,
          botAvatarUrl: bot.avatarUrl,
        });

        await botsService.incrementStats(bot.botId, { messageCount: 1 });
        await recordBotAuditLog({
          db,
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'MESSAGE_CREATE',
          targetId: dmResult.conversationId,
          metadata: { recipientId: userId, isDm: true },
        });
        return reply.status(201).send({
          data: dmResult.message,
          conversationId: dmResult.conversationId,
        });
      }
    );

    app.post(
      '/channels/:id/messages/:msgId/threads',
      {
        schema: {
          description: 'Start a thread from a message in a channel',
          tags: ['REST'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        const { id, msgId } = request.params as { id: string; msgId: string };
        const body = z
          .object({
            name: z.string().trim().min(1).max(100),
            autoArchive: z.coerce.number().int().min(60).max(10080).optional().default(1440),
          })
          .parse(request.body ?? {});

        const bot = request.bot!;
        await assertChannelPermission({
          db: resolveDb(),
          bridge,
          botId: bot.botId,
          channelId: id,
          requiredBit: PermissionBits.SEND_MESSAGES,
        });

        const thread = await bridge.createBotThread(id, msgId, {
          senderId: bot.botId,
          name: body.name,
          autoArchive: body.autoArchive,
        });
        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'THREAD_CREATE',
          targetId: id,
          metadata: { messageId: msgId, threadName: body.name },
        });
        return reply.status(201).send({ thread });
      }
    );

    app.patch(
      '/threads/:id',
      {
        schema: {
          description: 'Archive, unarchive, lock, or unlock a thread (requires MANAGE_MESSAGES)',
          tags: ['REST'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const body = z
          .object({
            archived: z.boolean().optional(),
            locked: z.boolean().optional(),
          })
          .parse(request.body ?? {});
        if (body.archived === undefined && body.locked === undefined) {
          throw new BadRequestError(
            'Provide archived or locked boolean field to update thread',
            'invalid_thread_patch'
          );
        }

        const bot = request.bot!;
        await assertChannelPermission({
          db: resolveDb(),
          bridge,
          botId: bot.botId,
          channelId: id,
          requiredBit: PermissionBits.MANAGE_MESSAGES,
        });

        const thread = bridge.updateBotThread
          ? await bridge.updateBotThread(id, {
              senderId: bot.botId,
              archived: body.archived,
              locked: body.locked,
            })
          : { threadConversationId: id, archived: Boolean(body.archived), locked: Boolean(body.locked) };

        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'THREAD_UPDATE',
          targetId: id,
          metadata: {
            archived: body.archived ?? null,
            locked: body.locked ?? null,
          },
        });

        return { thread };
      }
    );

    app.post(
      '/upload',
      {
        schema: {
          description: 'Request a presigned R2/S3 upload URL and fileKey for a bot attachment',
          tags: ['Files'],
          security: [{ botToken: [] }],
        },
      },
      async (request, reply) => {
        const body = z
          .object({
            filename: z.string().trim().min(1).max(160),
            contentType: z.string().trim().min(1).max(120).optional().default('application/octet-stream'),
            maxBytes: z.coerce.number().int().min(1).max(50 * 1024 * 1024).optional(),
          })
          .parse(request.body ?? {});

        const bot = request.bot!;
        if (!bridge.createBotUploadSlot) {
          throw new NotFoundError('Upload bridge not configured', 'upload_unavailable');
        }

        const slot = await bridge.createBotUploadSlot({
          botId: bot.botId,
          filename: body.filename,
          contentType: body.contentType,
          maxBytes: body.maxBytes,
        });

        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'BOT_UPLOAD',
          targetId: slot.fileKey,
          metadata: { filename: slot.filename, contentType: body.contentType },
        });

        return reply.status(201).send(slot);
      }
    );

    app.get(
      '/spaces/:id/voice-states',
      {
        schema: {
          description: 'List active voice channel states for users currently connected in a Space',
          tags: ['Voice'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const bot = request.bot!;

        if (
          ((bot.flags ?? 0) &
            (GatewayIntentBits.VOICE_CONNECT | GatewayIntentBits.GUILD_VOICE_STATES)) ===
          0
        ) {
          throw new ForbiddenError(
            'Bot lacks voice.connect or voice.states scope',
            'missing_scope'
          );
        }

        const install = await getBotInstallsCollection(resolveDb()).findOne({
          botId: bot.botId,
          targetType: 'space',
          targetId: id,
        });
        if (!install) {
          throw new ForbiddenError('Bot is not installed in this Space', 'not_installed');
        }

        if (typeof bridge.listActiveVoiceUsers !== 'function') {
          return { spaceId: id, voiceStates: [] };
        }
        const active = await bridge.listActiveVoiceUsers();
        const voiceStates = active
          .filter((entry) => entry.spaceId === id && entry.channelId)
          .map((entry) => ({
            userId: entry.userId,
            spaceId: entry.spaceId,
            guildId: entry.spaceId,
            channelId: entry.channelId,
            muted: Boolean(entry.muted),
            deafened: Boolean(entry.deafened),
            joinedAt: entry.joinedAt,
          }));
        return { spaceId: id, voiceStates };
      }
    );

    app.get(
      '/spaces/:id/users/:userId/voice-state',
      {
        schema: {
          description: 'Get the current voice channel state for a specific user in a Space',
          tags: ['Voice'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const { id, userId } = request.params as { id: string; userId: string };
        const bot = request.bot!;

        if (
          ((bot.flags ?? 0) &
            (GatewayIntentBits.VOICE_CONNECT | GatewayIntentBits.GUILD_VOICE_STATES)) ===
          0
        ) {
          throw new ForbiddenError(
            'Bot lacks voice.connect or voice.states scope',
            'missing_scope'
          );
        }

        const install = await getBotInstallsCollection(resolveDb()).findOne({
          botId: bot.botId,
          targetType: 'space',
          targetId: id,
        });
        if (!install) {
          throw new ForbiddenError('Bot is not installed in this Space', 'not_installed');
        }

        if (typeof bridge.listActiveVoiceUsers !== 'function') {
          throw new NotFoundError('User is not connected to a voice channel', 'voice_state_not_found');
        }
        const active = await bridge.listActiveVoiceUsers();
        const found = active.find(
          (entry) => entry.spaceId === id && entry.userId === userId && entry.channelId
        );
        if (!found) {
          throw new NotFoundError('User is not connected to a voice channel', 'voice_state_not_found');
        }
        return {
          userId: found.userId,
          spaceId: found.spaceId,
          guildId: found.spaceId,
          channelId: found.channelId,
          muted: Boolean(found.muted),
          deafened: Boolean(found.deafened),
          joinedAt: found.joinedAt,
        };
      }
    );

    app.post(
      '/channels/:id/voice/join',
      {
        schema: {
          description: 'Generate a LiveKit voice access token for the bot to stream 48kHz PCM audio',
          tags: ['Voice'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const bot = request.bot!;

        if (!hasIntent(bot.flags ?? 0, GatewayIntentBits.VOICE_CONNECT)) {
          throw new ForbiddenError(
            'Bot lacks the voice.connect scope (GatewayIntentBits.VOICE_CONNECT)',
            'missing_scope'
          );
        }

        const { conv, install } = await assertChannelPermission({
          db: resolveDb(),
          bridge,
          botId: bot.botId,
          channelId: id,
          requiredBit: PermissionBits.CONNECT,
        });

        const canSpeak = hasPermission(install.permissions, PermissionBits.SPEAK);
        const lk = await mintBotLiveKitToken({
          botId: bot.botId,
          botName: bot.name,
          avatarUrl: bot.avatarUrl ?? null,
          channelId: id,
          spaceId: conv.spaceId ?? null,
          canSpeak,
        });

        await recordBotAuditLog({
          db: resolveDb(),
          botId: bot.botId,
          actorId: bot.botId,
          actionType: 'VOICE_JOIN',
          targetId: id,
          metadata: { roomName: lk.roomName, canSpeak },
        });

        return {
          token: lk.token,
          livekitUrl: lk.livekitUrl,
          roomName: lk.roomName,
          channelId: id,
          canSpeak,
          codec: 'pcm',
          sampleRate: 48000,
          channels: 2,
        };
      }
    );

    app.post(
      '/channels/:id/voice/speak',
      {
        schema: {
          description: 'Validate voice.speak permission and prepare bot voice/TTS playback',
          tags: ['Voice'],
          security: [{ botToken: [] }],
        },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const body = z
          .object({
            text: z.string().min(1).max(2000).optional(),
            type: z.enum(['tts', 'stream', 'pcm']).optional().default('tts'),
          })
          .parse(request.body ?? {});
        const bot = request.bot!;

        if (!hasIntent(bot.flags ?? 0, GatewayIntentBits.VOICE_CONNECT)) {
          throw new ForbiddenError(
            'Bot lacks the voice.connect scope (GatewayIntentBits.VOICE_CONNECT)',
            'missing_scope'
          );
        }

        await assertChannelPermission({
          db: resolveDb(),
          bridge,
          botId: bot.botId,
          channelId: id,
          requiredBit: PermissionBits.CONNECT | PermissionBits.SPEAK,
        });

        return {
          ok: true,
          channelId: id,
          type: body.type,
          text: body.text ?? null,
          sampleRate: 48000,
          channels: 2,
        };
      }
    );

    app.post(
      '/channels/:id/voice/leave',
      {
        schema: {
          description: 'Leave a voice channel audio session',
          tags: ['Voice'],
          security: [{ botToken: [] }],
        },
      },
      async () => ({ ok: true })
    );
  };
}
