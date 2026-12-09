import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PermissionBits, serializePermissions } from '@nebron/permissions';
import { buildApp } from '../src/app.js';
import { BotsService } from '../src/modules/bots/service.js';
import type { ConversationMeta, PlatformBridge } from '../src/modules/bridges/platform-bridge.js';
import { BotTokenBucketLimiter } from '../src/plugins/rate-limit.js';
import { createMockDb } from './helpers/mock-db.js';

function createStubBridge(overrides: Partial<PlatformBridge> = {}): PlatformBridge {
  const defaultConv: ConversationMeta = {
    id: 'conv_space_1',
    kind: 'channel',
    name: 'general',
    spaceId: 'space_1',
    channelId: 'ch_1',
    memberIds: ['user_1'],
    encryptionLocked: false,
  };

  return {
    getConversationMeta: vi.fn(async (id: string) => ({ ...defaultConv, id })),
    sendBotMessage: vi.fn(async (id, payload) => ({
      messageId: 'msg_bot_1',
      conversationId: id,
      senderId: payload.senderId,
      body: payload.content ?? '',
      kind: 'bot',
      isBot: true,
    })),
    editBotMessage: vi.fn(async (id, msgId, payload) => ({
      messageId: msgId,
      conversationId: id,
      senderId: payload.senderId,
      body: payload.content ?? '',
      kind: 'bot',
      isBot: true,
    })),
    deleteMessage: vi.fn(async () => {}),
    triggerTyping: vi.fn(async () => {}),
    addBotReaction: vi.fn(async () => {}),
    createBotThread: vi.fn(async (_cid, _mid, p) => ({
      threadConversationId: 'thread_1',
      title: p.name,
      autoArchiveMinutes: p.autoArchive ?? 1440,
    })),
    addMemberRole: vi.fn(async (_spaceId, userId, roleId) => ({
      userId,
      roles: [roleId],
    })),
    openBotModal: vi.fn(async () => {}),
    installBotInSpace: vi.fn(async (p) => ({
      spaceId: p.spaceId,
      botId: p.botId,
      encryptionEnabled: false,
      installed: true,
    })),
    ...overrides,
  };
}

describe('bot-gateway REST API, BigInt permissions, E2E rule, and rate limits', () => {
  let app: FastifyInstance | null = null;
  let db = createMockDb();
  let botsService: BotsService;
  let bridge: PlatformBridge;

  beforeEach(() => {
    db = createMockDb();
    botsService = new BotsService(db);
    bridge = createStubBridge();
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  it('enforces BigInt permissions and supports send, edit, delete, role, and typing routes', async () => {
    app = await buildApp({
      db,
      botsService,
      bridge,
      rateLimiter: new BotTokenBucketLimiter({ redis: null, capacity: 50 }),
    });

    const { bot, token } = await botsService.createBot({
      ownerId: 'owner_1',
      name: 'RestBot',
      flags: 3,
    });

    // Not installed -> 403
    const uninstRes = await app.inject({
      method: 'POST',
      url: '/channels/conv_space_1/messages',
      headers: { Authorization: `Bot ${token}` },
      payload: { content: 'Hello without install' },
    });
    expect(uninstRes.statusCode).toBe(403);
    expect(uninstRes.json().error.code).toBe('bot_not_installed');

    // Install with only SEND_MESSAGES (lacks MANAGE_MESSAGES & MANAGE_ROLES)
    await botsService.installBot({
      botId: bot.id,
      targetId: 'space_1',
      targetType: 'space',
      permissions: serializePermissions(PermissionBits.SEND_MESSAGES),
      installedBy: 'owner_1',
    });

    const sendRes = await app.inject({
      method: 'POST',
      url: '/channels/conv_space_1/messages',
      headers: { Authorization: `Bot ${token}` },
      payload: {
        content: 'Welcome to the channel',
        embeds: [{ title: 'Notice', description: 'Rules' }],
        components: [{ type: 1, components: [{ type: 2, label: 'Accept' }] }],
      },
    });
    expect(sendRes.statusCode).toBe(201);
    expect(sendRes.headers['x-ratelimit-limit']).toBe('50');
    expect(sendRes.headers['x-ratelimit-remaining']).toBeTruthy();
    expect(sendRes.headers['x-ratelimit-reset']).toBeTruthy();
    expect(sendRes.json().data.isBot).toBe(true);

    const editRes = await app.inject({
      method: 'PATCH',
      url: '/channels/conv_space_1/messages/msg_bot_1',
      headers: { Authorization: `Bot ${token}` },
      payload: { content: 'Edited bot content' },
    });
    expect(editRes.statusCode).toBe(200);
    expect(editRes.json().data.body).toBe('Edited bot content');

    const typingRes = await app.inject({
      method: 'POST',
      url: '/channels/conv_space_1/typing',
      headers: { Authorization: `Bot ${token}` },
    });
    expect(typingRes.statusCode).toBe(204);

    // Delete requires MANAGE_MESSAGES -> 403
    const forbiddenDel = await app.inject({
      method: 'DELETE',
      url: '/channels/conv_space_1/messages/msg_bot_1',
      headers: { Authorization: `Bot ${token}` },
    });
    expect(forbiddenDel.statusCode).toBe(403);
    expect(forbiddenDel.json().error.code).toBe('missing_permissions');

    // Put role requires MANAGE_ROLES -> 403
    const forbiddenRole = await app.inject({
      method: 'PUT',
      url: '/spaces/space_1/members/user_2/roles/role_mod',
      headers: { Authorization: `Bot ${token}` },
    });
    expect(forbiddenRole.statusCode).toBe(403);

    // Upgrade bot permissions to include MANAGE_MESSAGES | MANAGE_ROLES
    await botsService.installBot({
      botId: bot.id,
      targetId: 'space_1',
      targetType: 'space',
      permissions: serializePermissions(
        PermissionBits.SEND_MESSAGES |
          PermissionBits.MANAGE_MESSAGES |
          PermissionBits.MANAGE_ROLES
      ),
      installedBy: 'owner_1',
    });

    const okRole = await app.inject({
      method: 'PUT',
      url: '/spaces/space_1/members/user_2/roles/role_mod',
      headers: { Authorization: `Bot ${token}` },
    });
    expect(okRole.statusCode).toBe(200);
    expect(okRole.json().member.roles).toContain('role_mod');

    const okDel = await app.inject({
      method: 'DELETE',
      url: '/channels/conv_space_1/messages/msg_bot_1',
      headers: { Authorization: `Bot ${token}` },
    });
    expect(okDel.statusCode).toBe(204);
  });

  it('blocks bot access to E2E encrypted channels (critical E2E rule)', async () => {
    bridge = createStubBridge({
      getConversationMeta: vi.fn(async (id: string) => ({
        id,
        kind: 'dm',
        spaceId: null,
        channelId: null,
        memberIds: ['user_1', 'user_2'],
        encryptionLocked: true,
      })),
    });

    app = await buildApp({
      db,
      botsService,
      bridge,
      rateLimiter: new BotTokenBucketLimiter({ redis: null, capacity: 50 }),
    });

    const { bot, token } = await botsService.createBot({
      ownerId: 'user_1',
      name: 'PrivacyBot',
    });
    await botsService.installBot({
      botId: bot.id,
      targetId: 'user_1',
      targetType: 'user',
      permissions: serializePermissions(PermissionBits.ADMINISTRATOR),
      installedBy: 'user_1',
    });

    const res = await app.inject({
      method: 'POST',
      url: '/channels/dm_e2e_1/messages',
      headers: { Authorization: `Bot ${token}` },
      payload: { content: 'Should never pass' },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('channel_encrypted');
    expect(bridge.sendBotMessage).not.toHaveBeenCalled();
  });

  it('enforces 50 req/sec token bucket and returns X-RateLimit-* + Retry-After on 429', async () => {
    app = await buildApp({
      db,
      botsService,
      bridge,
      rateLimiter: new BotTokenBucketLimiter({ redis: null, capacity: 3 }),
    });

    const { bot, token } = await botsService.createBot({
      ownerId: 'owner_rl',
      name: 'BurstBot',
    });
    await botsService.installBot({
      botId: bot.id,
      targetId: 'space_1',
      targetType: 'space',
      permissions: serializePermissions(PermissionBits.SEND_MESSAGES),
      installedBy: 'owner_rl',
    });

    for (let i = 0; i < 3; i += 1) {
      const ok = await app.inject({
        method: 'POST',
        url: '/channels/conv_space_1/typing',
        headers: { Authorization: `Bot ${token}` },
      });
      expect(ok.statusCode).toBe(204);
      expect(ok.headers['x-ratelimit-limit']).toBe('3');
    }

    const limited = await app.inject({
      method: 'POST',
      url: '/channels/conv_space_1/typing',
      headers: { Authorization: `Bot ${token}` },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeTruthy();
    expect(limited.headers['x-ratelimit-remaining']).toBe('0');
  });
});
