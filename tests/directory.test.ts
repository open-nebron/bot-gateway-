import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { BotsService } from '../src/modules/bots/service.js';
import type { PlatformBridge } from '../src/modules/bridges/platform-bridge.js';
import { getBotCommandsCollection, getBotInstallsCollection } from '../src/plugins/mongo.js';
import { BotTokenBucketLimiter } from '../src/plugins/rate-limit.js';
import { createMockDb } from './helpers/mock-db.js';

describe('STAGE ULT-BOT-3: Public App Directory', () => {
  let app: FastifyInstance | null = null;
  let db = createMockDb();
  let botsService: BotsService;

  beforeEach(async () => {
    db = createMockDb();
    botsService = new BotsService(db);
    const noopBridge = {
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

    app = await buildApp({
      db,
      botsService,
      bridge: noopBridge,
      rateLimiter: new BotTokenBucketLimiter({ redis: null, capacity: 50 }),
    });
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
  });

  it('lists only isPublic apps, supports search, category, featured filter, pagination, and app detail', async () => {
    const { bot: guardian } = await botsService.createBot({
      ownerId: 'dev_1',
      name: 'ShieldMod',
      description: 'Auto moderation guard for Nebron Spaces',
      category: 'Moderation',
      isPublic: true,
      featured: true,
    });
    const { bot: trivia } = await botsService.createBot({
      ownerId: 'dev_2',
      name: 'NebronTrivia',
      description: 'Multiplayer quiz game for communities',
      category: 'Games',
      isPublic: true,
      featured: false,
    });
    await botsService.createBot({
      ownerId: 'dev_3',
      name: 'PrivateInternalBot',
      description: 'Should not appear in public directory',
      category: 'Utility',
      isPublic: false,
      featured: false,
    });

    await getBotInstallsCollection(db).insertOne({
      botId: guardian.id,
      targetId: 'space_1',
      targetType: 'space',
      permissions: '2048',
      installedBy: 'u1',
      createdAt: new Date(),
    });
    await getBotCommandsCollection(db).insertOne({
      botId: guardian.id,
      name: 'warn',
      description: 'Warn a member',
      type: 'slash',
      options: [],
      defaultMemberPermissions: '2048',
    });

    // Unauthenticated public fetch returns only the 2 public bots, featured first
    const allRes = await app!.inject({ method: 'GET', url: '/directory/apps' });
    expect(allRes.statusCode).toBe(200);
    expect(allRes.json().total).toBe(2);
    expect(allRes.json().apps.map((a: any) => a.name)).toEqual(['ShieldMod', 'NebronTrivia']);
    expect(allRes.json().apps[0].installCount).toBe(1);

    // Search filter
    const searchRes = await app!.inject({ method: 'GET', url: '/directory/apps?q=quiz' });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().apps.map((a: any) => a.id)).toEqual([trivia.id]);

    // Category filter
    const modRes = await app!.inject({ method: 'GET', url: '/directory/apps?category=Moderation' });
    expect(modRes.statusCode).toBe(200);
    expect(modRes.json().apps).toHaveLength(1);
    expect(modRes.json().apps[0].id).toBe(guardian.id);

    // Featured filter
    const featRes = await app!.inject({ method: 'GET', url: '/directory/apps?featured=true' });
    expect(featRes.statusCode).toBe(200);
    expect(featRes.json().apps.map((a: any) => a.id)).toEqual([guardian.id]);

    // Pagination
    const page1 = await app!.inject({ method: 'GET', url: '/directory/apps?page=1&limit=1' });
    expect(page1.json().apps).toHaveLength(1);
    expect(page1.json().hasMore).toBe(true);

    // Detail endpoint returns app + commands
    const detailRes = await app!.inject({
      method: 'GET',
      url: `/directory/apps/${guardian.id}`,
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json().app.name).toBe('ShieldMod');
    expect(detailRes.json().commands).toHaveLength(1);
    expect(detailRes.json().commands[0].name).toBe('warn');
  });
});
