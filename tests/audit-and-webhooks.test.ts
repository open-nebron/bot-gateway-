import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { PermissionBits } from '@nebron/permissions';
import { buildApp } from '../src/app.js';
import { BotsService } from '../src/modules/bots/service.js';
import type { ConversationMeta, PlatformBridge } from '../src/modules/bridges/platform-bridge.js';
import { jwksService } from '../src/plugins/jwt.js';
import { getBotInstallsCollection } from '../src/plugins/mongo.js';
import { BotTokenBucketLimiter } from '../src/plugins/rate-limit.js';
import { createMockDb } from './helpers/mock-db.js';

describe('STAGE ULT-BOT-2: Deep Audit Logs & No-Code Incoming Webhooks', () => {
  let app: FastifyInstance | null = null;
  let db = createMockDb();
  let botsService: BotsService;
  let privateKey: CryptoKey;

  beforeEach(async () => {
    db = createMockDb();
    botsService = new BotsService(db);
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    const publicJwk = await exportJWK(pair.publicKey);
    publicJwk.kid = 'audit-key-1';
    publicJwk.use = 'sig';
    publicJwk.alg = 'RS256';
    jwksService.setLocalJwks({ keys: [publicJwk] });
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  async function signUserJwt(userId: string): Promise<string> {
    return new SignJWT({ sub: userId, role: 'user' })
      .setProtectedHeader({ alg: 'RS256', kid: 'audit-key-1' })
      .setIssuer('nebron-auth')
      .setAudience('core')
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  function makeBridge(): PlatformBridge {
    return {
      getConversationMeta: vi.fn(async (id: string): Promise<ConversationMeta> => ({
        id,
        kind: 'channel',
        name: id,
        spaceId: 'space_1',
        channelId: id,
        memberIds: ['user_u1', 'target_u2'],
        encryptionLocked: id === 'chan_encrypted',
      })),
      sendBotMessage: vi.fn(async (convId, p) => ({
        id: 'msg_1',
        conversationId: convId,
        senderId: p.senderId,
        content: p.content,
        cards: p.cards,
      })),
      editBotMessage: vi.fn(async () => ({})),
      deleteMessage: vi.fn(async () => {}),
      triggerTyping: vi.fn(async () => {}),
      addBotReaction: vi.fn(async () => {}),
      removeBotReaction: vi.fn(async () => {}),
      sendBotDirectMessage: vi.fn(async () => ({ conversationId: 'dm_1', message: { id: 'dm_msg_1' } })),
      checkUserSharesSpace: vi.fn(async () => true),
      getUserDmPolicy: vi.fn(async () => 'everyone' as const),
      getUserProfile: vi.fn(async () => null),
      createBotThread: vi.fn(async (_c, _m, p) => ({ id: 'thread_1', name: p.name })),
      addMemberRole: vi.fn(async () => ({ ok: true })),
      removeMemberRole: vi.fn(async () => ({ ok: true })),
      banMember: vi.fn(async () => {}),
      unbanMember: vi.fn(async () => {}),
      kickMember: vi.fn(async () => {}),
      timeoutMember: vi.fn(async () => ({ ok: true })),
      openBotModal: vi.fn(async () => {}),
      installBotInSpace: vi.fn(async (p) => ({
        spaceId: p.spaceId,
        botId: p.botId,
        encryptionEnabled: false,
        installed: true,
      })),
      mintUserAppAccessToken: vi.fn(async ({ userId, botId, scopes }) => {
        return new SignJWT({ sub: userId, userId, botId, scopes, tokenType: 'user_app' })
          .setProtectedHeader({ alg: 'RS256', kid: 'audit-key-1' })
          .setIssuer('nebron-auth')
          .setAudience(['bots', 'core', 'user_app'])
          .setExpirationTime('1h')
          .sign(privateKey);
      }),
      createUserAppPost: vi.fn(async (p) => ({ id: 'post_1', ...p })),
      createUserAppComment: vi.fn(async (p) => ({ id: 'comment_1', ...p })),
      getUserUnreadNotifications: vi.fn(async () => ({
        notifications: [],
        unreadCount: 0,
        hasMore: false,
        nextCursor: null,
      })),
      sendUserAppMessage: vi.fn(async () => ({})),
    };
  }

  it('records structured audit logs across REST and User App calls with actionType, date, and target filters', async () => {
    const bridge = makeBridge();
    app = await buildApp({
      db,
      botsService,
      bridge,
      rateLimiter: new BotTokenBucketLimiter({ redis: null, capacity: 50 }),
    });

    const { bot, token, clientSecret } = await botsService.createBot({
      ownerId: 'dev_owner',
      name: 'AuditSentinel',
      user_app_scopes: ['feed.write'],
    });

    const allPerms = (
      PermissionBits.VIEW_CHANNELS |
      PermissionBits.SEND_MESSAGES |
      PermissionBits.BAN_MEMBERS |
      PermissionBits.KICK_MEMBERS |
      PermissionBits.MANAGE_ROLES
    ).toString();

    await getBotInstallsCollection(db).insertOne({
      botId: bot.id,
      targetId: 'space_1',
      targetType: 'space',
      permissions: allPerms,
      installedBy: 'dev_owner',
      createdAt: new Date(),
    });

    // Bot REST actions -> MESSAGE_CREATE, BAN_MEMBER, ROLE_UPDATE
    const msgRes = await app.inject({
      method: 'POST',
      url: '/channels/chan_general/messages',
      headers: { Authorization: `Bot ${token}` },
      payload: { content: 'Audit message' },
    });
    expect(msgRes.statusCode).toBe(201);

    const banRes = await app.inject({
      method: 'PUT',
      url: '/spaces/space_1/bans/bad_user',
      headers: { Authorization: `Bot ${token}` },
      payload: { reason: 'Spam links' },
    });
    expect(banRes.statusCode).toBe(200);

    const roleRes = await app.inject({
      method: 'PUT',
      url: '/spaces/space_1/members/good_user/roles/role_mod',
      headers: { Authorization: `Bot ${token}` },
    });
    expect(roleRes.statusCode).toBe(200);

    // User App action -> POST_CREATE
    const authRes = await app.inject({
      method: 'GET',
      url: `/oauth2/authorize?client_id=${bot.id}&scope=user_app&user_id=user_u1`,
    });
    const tokRes = await app.inject({
      method: 'POST',
      url: '/oauth2/token',
      payload: {
        grant_type: 'authorization_code',
        client_id: bot.id,
        client_secret: clientSecret,
        code: authRes.json().code,
      },
    });
    const postRes = await app.inject({
      method: 'POST',
      url: '/user-app/posts',
      headers: { Authorization: `Bearer ${tokRes.json().access_token}` },
      payload: { body: 'Audited user app post' },
    });
    expect(postRes.statusCode).toBe(201);

    const ownerJwt = await signUserJwt('dev_owner');
    const strangerJwt = await signUserJwt('stranger_user');

    // Non-team user rejected
    const forbiddenLogs = await app.inject({
      method: 'GET',
      url: `/bots/${bot.id}/audit-logs`,
      headers: { Authorization: `Bearer ${strangerJwt}` },
    });
    expect(forbiddenLogs.statusCode).toBe(403);

    // Query all audit logs
    const allLogs = await app.inject({
      method: 'GET',
      url: `/bots/${bot.id}/audit-logs`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(allLogs.statusCode).toBe(200);
    const logs = allLogs.json().logs as Array<{ actionType: string; targetId: string; actorId: string }>;
    expect(logs.map((l) => l.actionType)).toEqual(
      expect.arrayContaining(['MESSAGE_CREATE', 'BAN_MEMBER', 'ROLE_UPDATE', 'POST_CREATE'])
    );

    // Filter by actionType & targetId
    const filteredBan = await app.inject({
      method: 'GET',
      url: `/bots/${bot.id}/audit-logs?actionType=BAN_MEMBER&targetId=bad_user`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(filteredBan.statusCode).toBe(200);
    expect(filteredBan.json().logs).toHaveLength(1);
    expect(filteredBan.json().logs[0].actionType).toBe('BAN_MEMBER');
    expect(filteredBan.json().logs[0].targetId).toBe('bad_user');

    // Future date window returns 0
    const futureDate = new Date(Date.now() + 86_400_000).toISOString();
    const emptyWindow = await app.inject({
      method: 'GET',
      url: `/bots/${bot.id}/audit-logs?from=${encodeURIComponent(futureDate)}`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(emptyWindow.statusCode).toBe(200);
    expect(emptyWindow.json().logs).toHaveLength(0);
  });

  it('creates, executes (cards + content), logs, blocks on E2E, and deletes incoming webhooks', async () => {
    const bridge = makeBridge();
    app = await buildApp({
      db,
      botsService,
      bridge,
      rateLimiter: new BotTokenBucketLimiter({ redis: null, capacity: 50 }),
    });

    const { bot } = await botsService.createBot({
      ownerId: 'dev_owner',
      name: 'CIWebhookBot',
    });
    const ownerJwt = await signUserJwt('dev_owner');

    // Create incoming webhook
    const createRes = await app.inject({
      method: 'POST',
      url: `/bots/${bot.id}/incoming-webhooks`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
      payload: { channelId: 'chan_alerts', name: 'Deploy Alerts' },
    });
    expect(createRes.statusCode).toBe(201);
    const { webhook } = createRes.json();
    const path = webhook.path as string;
    expect(webhook.name).toBe('Deploy Alerts');
    expect(path).toMatch(/^\/webhooks\/[a-f0-9]+\/[a-f0-9]+$/);

    // Wrong token -> 401
    const badRes = await app.inject({
      method: 'POST',
      url: `/webhooks/${webhook.webhookId}/wrong_token_here`,
      payload: { content: 'Should fail' },
    });
    expect(badRes.statusCode).toBe(401);

    // Valid webhook POST with cards -> 201
    const execRes = await app.inject({
      method: 'POST',
      url: path,
      payload: {
        content: 'Build #42 deployed',
        cards: [{ title: 'Status', description: 'Green across all nodes' }],
      },
    });
    expect(execRes.statusCode).toBe(201);
    expect(execRes.json().data.content).toBe('Build #42 deployed');
    expect(bridge.sendBotMessage).toHaveBeenCalledWith(
      'chan_alerts',
      expect.objectContaining({
        senderId: bot.id,
        content: 'Build #42 deployed',
        botName: 'Deploy Alerts',
      })
    );

    // Webhook audit event recorded
    const logsRes = await app.inject({
      method: 'GET',
      url: `/bots/${bot.id}/audit-logs?actionType=WEBHOOK_EXECUTE`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(logsRes.statusCode).toBe(200);
    expect(logsRes.json().logs).toHaveLength(1);
    expect(logsRes.json().logs[0].targetId).toBe('chan_alerts');

    // E2E encrypted channel webhook blocked with 403
    const encCreateRes = await app.inject({
      method: 'POST',
      url: `/bots/${bot.id}/incoming-webhooks`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
      payload: { channelId: 'chan_encrypted', name: 'Encrypted Hook' },
    });
    expect(encCreateRes.statusCode).toBe(201);
    const encExecRes = await app.inject({
      method: 'POST',
      url: encCreateRes.json().webhook.path,
      payload: { content: 'Should be blocked by E2E' },
    });
    expect(encExecRes.statusCode).toBe(403);
    expect(encExecRes.json().error.code).toBe('channel_encrypted');

    // Delete webhook & confirm 404 on subsequent trigger
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/bots/${bot.id}/incoming-webhooks/${webhook.webhookId}`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(delRes.statusCode).toBe(204);

    const afterDelRes = await app.inject({
      method: 'POST',
      url: path,
      payload: { content: 'Deleted webhook call' },
    });
    expect(afterDelRes.statusCode).toBe(404);
  });
});
