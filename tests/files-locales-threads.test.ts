import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PermissionBits } from '@nebron/permissions';
import WebSocket from 'ws';
import { buildApp } from '../src/app.js';
import { BotsService } from '../src/modules/bots/service.js';
import type { ConversationMeta, PlatformBridge } from '../src/modules/bridges/platform-bridge.js';
import { getBotInstallsCollection } from '../src/plugins/mongo.js';
import { BotTokenBucketLimiter } from '../src/plugins/rate-limit.js';
import { createMockDb } from './helpers/mock-db.js';

describe('STAGE ULT-BOT-4: File Uploads, Locales (i18n), and Thread Management', () => {
  let app: FastifyInstance | null = null;
  let db = createMockDb();
  let botsService: BotsService;

  beforeEach(() => {
    db = createMockDb();
    botsService = new BotsService(db);
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  it('provides presigned upload slot via POST /upload, accepts attachments on POST /channels/:id/messages, propagates locale on READY & MEMBER_UPDATE, and manages threads with THREAD_CREATE/THREAD_UPDATE events', async () => {
    const createBotUploadSlot = vi.fn(async ({ botId, filename, contentType }) => ({
      uploadUrl: `https://r2.local/upload/bots/${botId}/file-1-${filename}`,
      method: 'PUT',
      fields: { key: `bots/${botId}/file-1-${filename}` },
      fileKey: `bots/${botId}/file-1-${filename}`,
      filename,
      publicUrl: `https://cdn.local/bots/${botId}/file-1-${filename}`,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      maxBytes: 25 * 1024 * 1024,
      contentType,
    }));

    const updateBotThread = vi.fn(async (threadId, payload) => ({
      threadConversationId: threadId,
      parentConversationId: 'chan_1',
      archived: Boolean(payload.archived),
      locked: Boolean(payload.locked),
      title: 'Support Thread',
    }));

    const sendBotMessage = vi.fn(async (convId, p) => ({
      id: 'msg_att_1',
      conversationId: convId,
      senderId: p.senderId,
      content: p.content ?? '',
      attachments: p.attachments ?? [],
    }));

    const bridge = {
      getConversationMeta: vi.fn(async (id: string): Promise<ConversationMeta> => ({
        id,
        kind: id.startsWith('thread_') ? 'thread' : 'channel',
        name: id,
        spaceId: 'space_1',
        channelId: 'chan_1',
        memberIds: ['user_1'],
        encryptionLocked: false,
      })),
      sendBotMessage,
      editBotMessage: vi.fn(async () => ({})),
      deleteMessage: vi.fn(async () => {}),
      triggerTyping: vi.fn(async () => {}),
      addBotReaction: vi.fn(async () => {}),
      removeBotReaction: vi.fn(async () => {}),
      sendBotDirectMessage: vi.fn(async () => ({ conversationId: 'dm', message: {} })),
      checkUserSharesSpace: vi.fn(async () => false),
      getUserDmPolicy: vi.fn(async () => 'known' as const),
      getUserProfile: vi.fn(async () => null),
      createBotThread: vi.fn(async () => ({ threadConversationId: 'thread_1', name: 'Support' })),
      addMemberRole: vi.fn(async () => ({})),
      removeMemberRole: vi.fn(async () => ({})),
      banMember: vi.fn(async () => {}),
      unbanMember: vi.fn(async () => {}),
      kickMember: vi.fn(async () => {}),
      timeoutMember: vi.fn(async () => ({})),
      openBotModal: vi.fn(async () => {}),
      installBotInSpace: vi.fn(async (p) => ({
        spaceId: p.spaceId,
        botId: p.botId,
        encryptionEnabled: false,
        installed: true,
      })),
      mintUserAppAccessToken: vi.fn(async () => 'tok'),
      createUserAppPost: vi.fn(async () => ({})),
      createUserAppComment: vi.fn(async () => ({})),
      getUserUnreadNotifications: vi.fn(async () => ({
        notifications: [],
        unreadCount: 0,
        hasMore: false,
        nextCursor: null,
      })),
      sendUserAppMessage: vi.fn(async () => ({})),
      createBotUploadSlot,
      updateBotThread,
    } as unknown as PlatformBridge;

    app = await buildApp({
      db,
      botsService,
      bridge,
      rateLimiter: new BotTokenBucketLimiter({ redis: null, capacity: 50 }),
    });

    const { bot, token } = await botsService.createBot({
      ownerId: 'dev_1',
      name: 'ThreadFileBot',
      flags: 1 | 2 | 4 | 8, // GUILDS | GUILD_MEMBERS | GUILD_MESSAGES | MESSAGE_CONTENT
    });

    const perms = (
      PermissionBits.VIEW_CHANNELS |
      PermissionBits.SEND_MESSAGES |
      PermissionBits.MANAGE_MESSAGES
    ).toString();
    await getBotInstallsCollection(db).insertOne({
      botId: bot.id,
      targetId: 'space_1',
      targetType: 'space',
      permissions: perms,
      installedBy: 'dev_1',
      createdAt: new Date(),
    });

    // 1. Connect WS and capture READY (with locale), GUILD_MEMBER_UPDATE (with locale), THREAD_CREATE, THREAD_UPDATE
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = `${address.replace(/^http/, 'ws')}/gateway?shard=0&total_shards=1`;
    const receivedFrames: Array<{ t?: string | null; d?: any }> = [];

    const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bot ${token}` } });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.on('message', (buf) => {
          const parsed = JSON.parse(buf.toString());
          if (parsed.t) {
            receivedFrames.push(parsed);
          }
          if (parsed.t === 'READY') resolve();
        });
        ws.on('error', reject);
      });

      const ready = receivedFrames.find((f) => f.t === 'READY');
      expect(ready?.d.locale).toBe('en-US');
      expect(ready?.d.bot.locale).toBe('en-US');

      // Dispatch locale-enriched member update + thread events
      await app.eventDispatcher.handlePlatformEvent('spaces.member.updated', {
        spaceId: 'space_1',
        userId: 'user_99',
        nickname: 'Rishabh',
        locale: 'hi-IN',
      });
      await app.eventDispatcher.handlePlatformEvent('chat.thread.created', {
        threadId: 'thread_99',
        parentConversationId: 'chan_1',
        parentMessageId: 'msg_1',
        spaceId: 'space_1',
        channelId: 'chan_1',
        title: 'Incident Response',
      });
      await app.eventDispatcher.handlePlatformEvent('chat.thread.updated', {
        threadId: 'thread_99',
        parentConversationId: 'chan_1',
        spaceId: 'space_1',
        archived: true,
        locked: true,
      });

      await new Promise((r) => setTimeout(r, 80));

      const memberUpdate = receivedFrames.find((f) => f.t === 'GUILD_MEMBER_UPDATE');
      expect(memberUpdate?.d.locale).toBe('hi-IN');

      const threadCreate = receivedFrames.find((f) => f.t === 'THREAD_CREATE');
      expect(threadCreate?.d.threadId).toBe('thread_99');

      const threadUpdate = receivedFrames.find((f) => f.t === 'THREAD_UPDATE');
      expect(threadUpdate?.d.archived).toBe(true);
      expect(threadUpdate?.d.locked).toBe(true);
    } finally {
      ws.close();
    }

    // 2. POST /upload returns presigned upload URL + fileKey
    const uploadRes = await app.inject({
      method: 'POST',
      url: '/upload',
      headers: { Authorization: `Bot ${token}` },
      payload: { filename: 'report.pdf', contentType: 'application/pdf' },
    });
    expect(uploadRes.statusCode).toBe(201);
    const { fileKey, uploadUrl } = uploadRes.json();
    expect(fileKey).toContain(`bots/${bot.id}/`);
    expect(uploadUrl).toContain('report.pdf');

    // 3. POST /channels/:id/messages with attachments ONLY (empty content allowed!)
    const msgRes = await app.inject({
      method: 'POST',
      url: '/channels/chan_1/messages',
      headers: { Authorization: `Bot ${token}` },
      payload: { attachments: [{ fileKey, filename: 'report.pdf' }] },
    });
    expect(msgRes.statusCode).toBe(201);
    expect(msgRes.json().data.attachments).toEqual([{ fileKey, filename: 'report.pdf' }]);

    // 4. PATCH /threads/:id { archived: true, locked: true }
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/threads/thread_1',
      headers: { Authorization: `Bot ${token}` },
      payload: { archived: true, locked: true },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().thread.archived).toBe(true);
    expect(patchRes.json().thread.locked).toBe(true);
  });
});
