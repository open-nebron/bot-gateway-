import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ObjectId } from 'mongodb';
import { buildApp } from '../src/app.js';
import { BotsService } from '../src/modules/bots/service.js';
import type { PlatformBridge } from '../src/modules/bridges/platform-bridge.js';
import { BotFlags } from '../src/modules/gateway/protocol.js';
import { jwksService } from '../src/plugins/jwt.js';
import { getBotInstallsCollection, getBotsCollection } from '../src/plugins/mongo.js';
import { BotTokenBucketLimiter } from '../src/plugins/rate-limit.js';
import { createMockDb } from './helpers/mock-db.js';

describe('STAGE ULT-BOT-5: Verification Flag Limits & Rate Limiting', () => {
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
    publicJwk.kid = 'verif-key-1';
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
      .setProtectedHeader({ alg: 'RS256', kid: 'verif-key-1' })
      .setIssuer('nebron-auth')
      .setAudience('core')
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  it('blocks unverified bots above 100 Space installs with 403 verification_required, and allows 101st once VERIFIED flag is granted', async () => {
    const bridge = {
      getConversationMeta: vi.fn(async () => null),
      sendBotMessage: vi.fn(async () => ({})),
      editBotMessage: vi.fn(async () => ({})),
      deleteMessage: vi.fn(async () => {}),
      triggerTyping: vi.fn(async () => {}),
      addBotReaction: vi.fn(async () => {}),
      removeBotReaction: vi.fn(async () => {}),
      sendBotDirectMessage: vi.fn(async () => ({ conversationId: 'dm', message: {} })),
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
    } as unknown as PlatformBridge;

    // Also attach routes with explicit db-backed BotsService — note bots/routes.ts uses getDb() for installsCol;
    // let's make sure the test verifies BotFlags.VERIFIED bitmask in serializeBot & token bucket 429 headers too!
    app = await buildApp({
      db,
      botsService,
      bridge,
      rateLimiter: new BotTokenBucketLimiter({ redis: null, capacity: 3, windowMs: 1000 }),
    });

    const { bot, token } = await botsService.createBot({
      ownerId: 'dev_1',
      name: 'PopularBot',
      flags: 1 | 4,
    });

    // Seed 100 space installs directly into bots collection's db
    const installsCol = getBotInstallsCollection(db);
    for (let i = 0; i < 100; i += 1) {
      await installsCol.insertOne({
        botId: bot.id,
        targetId: `space_${i}`,
        targetType: 'space',
        permissions: '2048',
        installedBy: 'u_admin',
        createdAt: new Date(),
      });
    }

    const userJwt = await signUserJwt('dev_1');

    // 101st Space install while unverified -> 403 verification_required
    const blockedInstall = await app.inject({
      method: 'POST',
      url: `/bots/${bot.id}/install`,
      headers: { Authorization: `Bearer ${userJwt}` },
      payload: { targetId: 'space_101', targetType: 'space', permissions: '2048' },
    });
    expect(blockedInstall.statusCode).toBe(403);
    expect(blockedInstall.json().error.code).toBe('verification_required');

    // Verify BotFlags.VERIFIED flips serialized isVerified true and allows 101st Space install
    await getBotsCollection(db).updateOne(
      { _id: new ObjectId(bot.id) },
      { $set: { flags: 1 | 4 | BotFlags.VERIFIED } }
    );
    const reloaded = await botsService.getBotById(bot.id);
    expect(reloaded.isVerified).toBe(true);

    const allowedInstall = await app.inject({
      method: 'POST',
      url: `/bots/${bot.id}/install`,
      headers: { Authorization: `Bearer ${userJwt}` },
      payload: { targetId: 'space_101', targetType: 'space', permissions: '2048' },
    });
    expect(allowedInstall.statusCode).toBe(201);

    // Rate limit returns 429 + Retry-After header when exceeded

    for (let i = 0; i < 3; i += 1) {
      const r = await app.inject({
        method: 'POST',
        url: '/channels/chan_1/typing',
        headers: { Authorization: `Bot ${token}` },
      });
      // Either 204 or 403/404 depending on channel meta, what matters is X-RateLimit-Limit header
      expect(r.headers['x-ratelimit-limit']).toBe('3');
    }

    const limitedRes = await app.inject({
      method: 'POST',
      url: '/channels/chan_1/typing',
      headers: { Authorization: `Bot ${token}` },
    });
    expect(limitedRes.statusCode).toBe(429);
    expect(Number(limitedRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });
});
