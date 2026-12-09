import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { buildApp } from '../src/app.js';
import { BotsService } from '../src/modules/bots/service.js';
import type { ConversationMeta, PlatformBridge } from '../src/modules/bridges/platform-bridge.js';
import { jwksService } from '../src/plugins/jwt.js';
import { BotTokenBucketLimiter } from '../src/plugins/rate-limit.js';
import { createMockDb } from './helpers/mock-db.js';

describe('STAGE ULT-BOT-1: User Apps (Delegated OAuth2, /user-app/* proxy, E2E block, Revoke)', () => {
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
    publicJwk.kid = 'ua-key-1';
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
      .setProtectedHeader({ alg: 'RS256', kid: 'ua-key-1' })
      .setIssuer('nebron-auth')
      .setAudience('core')
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  it('completes user_app OAuth2, proxies feed/comments/notifications/chat with E2E 403 enforcement, and invalidates tokens on revoke', async () => {
    const bridge: PlatformBridge = {
      getConversationMeta: vi.fn(async (id: string): Promise<ConversationMeta> => ({
        id,
        kind: 'channel',
        name: id,
        spaceId: 'space_1',
        channelId: id,
        memberIds: ['user_u1'],
        encryptionLocked: id === 'conv_e2e_locked',
      })),
      sendBotMessage: vi.fn(async () => ({})),
      editBotMessage: vi.fn(async () => ({})),
      deleteMessage: vi.fn(async () => {}),
      triggerTyping: vi.fn(async () => {}),
      addBotReaction: vi.fn(async () => {}),
      removeBotReaction: vi.fn(async () => {}),
      sendBotDirectMessage: vi.fn(async () => ({ conversationId: 'dm_1', message: {} })),
      checkUserSharesSpace: vi.fn(async () => false),
      getUserDmPolicy: vi.fn(async () => 'known' as const),
      getUserProfile: vi.fn(async () => null),
      createBotThread: vi.fn(async () => ({})),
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
      mintUserAppAccessToken: vi.fn(async ({ userId, botId, scopes }) => {
        return new SignJWT({
          sub: userId,
          userId,
          botId,
          scopes,
          tokenType: 'user_app',
        })
          .setProtectedHeader({ alg: 'RS256', kid: 'ua-key-1' })
          .setIssuer('nebron-auth')
          .setAudience(['bots', 'core', 'user_app'])
          .setExpirationTime('1h')
          .sign(privateKey);
      }),
      createUserAppPost: vi.fn(async (p) => ({ id: 'post_ua_1', ...p })),
      createUserAppComment: vi.fn(async (p) => ({ id: 'comment_ua_1', ...p })),
      getUserUnreadNotifications: vi.fn(async ({ userId }) => ({
        notifications: [{ id: 'notif_1', userId, title: 'Unread ping', read: false }],
        unreadCount: 1,
        hasMore: false,
        nextCursor: null,
      })),
      sendUserAppMessage: vi.fn(async (convId, p) => ({
        id: 'msg_ua_1',
        conversationId: convId,
        senderId: p.senderId,
        viaBotId: p.viaBotId,
        viaBotName: p.viaBotName,
        content: p.content,
      })),
    };

    app = await buildApp({
      db,
      botsService,
      bridge,
      rateLimiter: new BotTokenBucketLimiter({ redis: null, capacity: 50 }),
    });

    const { bot, clientSecret } = await botsService.createBot({
      ownerId: 'dev_owner',
      name: 'DigestHelper',
      user_app_scopes: ['feed.write', 'chat.write', 'notifications.read'],
    });

    // 1. OAuth2 authorize with scope=user_app
    const authRes = await app.inject({
      method: 'GET',
      url: `/oauth2/authorize?client_id=${bot.id}&scope=user_app&user_id=user_u1`,
    });
    expect(authRes.statusCode).toBe(200);
    expect(authRes.json().target_type).toBe('user');
    expect(authRes.json().user_app_scopes).toEqual(['feed.write', 'chat.write', 'notifications.read']);
    const code = authRes.json().code as string;

    // 2. OAuth2 token exchange returns both bot_token and delegated JWT access_token
    const tokRes = await app.inject({
      method: 'POST',
      url: '/oauth2/token',
      payload: {
        grant_type: 'authorization_code',
        client_id: bot.id,
        client_secret: clientSecret,
        code,
      },
    });
    expect(tokRes.statusCode).toBe(200);
    const { access_token, bot_token, scopes } = tokRes.json();
    expect(typeof bot_token).toBe('string');
    expect(bot_token.startsWith('nb_bot_')).toBe(true);
    expect(access_token).not.toBe(bot_token);
    expect(scopes).toEqual(['feed.write', 'chat.write', 'notifications.read']);

    // 3. Proxy feed post -> authorId=user_u1 + viaBotId=bot.id
    const postRes = await app.inject({
      method: 'POST',
      url: '/user-app/posts',
      headers: { Authorization: `Bearer ${access_token}` },
      payload: { body: 'Posted cleanly via User App' },
    });
    expect(postRes.statusCode).toBe(201);
    expect(postRes.json().authorId).toBe('user_u1');
    expect(postRes.json().viaBotId).toBe(bot.id);

    // 4. Proxy comment
    const commentRes = await app.inject({
      method: 'POST',
      url: '/user-app/comments',
      headers: { Authorization: `Bearer ${access_token}` },
      payload: { postId: 'post_ua_1', body: 'Nice update' },
    });
    expect(commentRes.statusCode).toBe(201);
    expect(commentRes.json().viaBotId).toBe(bot.id);

    // 5. Proxy unread notifications
    const notifRes = await app.inject({
      method: 'GET',
      url: '/user-app/notifications',
      headers: { Authorization: `Bearer ${access_token}` },
    });
    expect(notifRes.statusCode).toBe(200);
    expect(notifRes.json().unreadCount).toBe(1);

    // 6. Proxy chat message on plaintext works, E2E encrypted channel returns 403 Forbidden
    const plainMsgRes = await app.inject({
      method: 'POST',
      url: '/user-app/messages',
      headers: { Authorization: `Bearer ${access_token}` },
      payload: { channelId: 'conv_plain_1', content: 'Hello from app' },
    });
    expect(plainMsgRes.statusCode).toBe(201);
    expect(plainMsgRes.json().data.viaBotId).toBe(bot.id);

    const encMsgRes = await app.inject({
      method: 'POST',
      url: '/user-app/messages',
      headers: { Authorization: `Bearer ${access_token}` },
      payload: { channelId: 'conv_e2e_locked', content: 'Should be blocked' },
    });
    expect(encMsgRes.statusCode).toBe(403);
    expect(encMsgRes.json().error.code).toBe('channel_encrypted');

    // 7. User Settings list & revoke immediately invalidates access_token
    const userJwt = await signUserJwt('user_u1');
    const listRes = await app.inject({
      method: 'GET',
      url: '/user-app/installs',
      headers: { Authorization: `Bearer ${userJwt}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().apps).toHaveLength(1);
    expect(listRes.json().apps[0].name).toBe('DigestHelper');

    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/user-app/installs/${bot.id}`,
      headers: { Authorization: `Bearer ${userJwt}` },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json().revoked).toBe(true);

    const postAfterRevoke = await app.inject({
      method: 'POST',
      url: '/user-app/posts',
      headers: { Authorization: `Bearer ${access_token}` },
      payload: { body: 'Should fail after revoke' },
    });
    expect(postAfterRevoke.statusCode).toBe(401);
  });
});
