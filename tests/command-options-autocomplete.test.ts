import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import WebSocket from 'ws';
import { buildApp } from '../src/app.js';
import { BotsService } from '../src/modules/bots/service.js';
import type { ConversationMeta, PlatformBridge } from '../src/modules/bridges/platform-bridge.js';
import { jwksService } from '../src/plugins/jwt.js';
import { getBotInstallsCollection } from '../src/plugins/mongo.js';
import { BotTokenBucketLimiter } from '../src/plugins/rate-limit.js';
import { createMockDb } from './helpers/mock-db.js';

describe('STAGE BOTS-ARGS-1: Rich Command Options, COMMAND_EXECUTE, and Autocomplete', () => {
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
    publicJwk.kid = 'args-key-1';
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
      .setProtectedHeader({ alg: 'RS256', kid: 'args-key-1' })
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
        memberIds: ['user_1'],
        encryptionLocked: id === 'chan_encrypted',
      })),
      sendBotMessage: vi.fn(async (convId, p) => ({
        id: 'msg_cmd_1',
        conversationId: convId,
        senderId: p.senderId,
        content: p.content,
      })),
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
    };
  }

  it('registers typed command options, handles POST /interactions/autocomplete via AUTOCOMPLETE_REQUEST, and dispatches ACTION_TRIGGERED (COMMAND_EXECUTE)', async () => {
    const bridge = makeBridge();
    app = await buildApp({
      db,
      botsService,
      bridge,
      rateLimiter: new BotTokenBucketLimiter({ redis: null, capacity: 50 }),
    });

    const { bot, token } = await botsService.createBot({
      ownerId: 'dev_1',
      name: 'ModeratorPro',
      flags: 1 | 64, // GUILDS | INTERACTIONS
    });
    await getBotInstallsCollection(db).insertOne({
      botId: bot.id,
      targetId: 'space_1',
      targetType: 'space',
      permissions: '2048',
      installedBy: 'dev_1',
      createdAt: new Date(),
    });

    const devJwt = await signUserJwt('dev_1');
    const regRes = await app.inject({
      method: 'PUT',
      url: `/bots/${bot.id}/commands`,
      headers: { Authorization: `Bearer ${devJwt}` },
      payload: {
        name: 'ban',
        description: 'Ban a user cleanly',
        options: [
          { name: 'target', description: 'User to ban', type: 'USER', required: true },
          { name: 'reason', description: 'Reason', type: 'STRING', required: false, autocomplete: true },
          { name: 'days', description: 'Days', type: 'INTEGER', required: false },
          { name: 'silent', description: 'Silent', type: 'BOOLEAN', required: false },
          {
            name: 'severity',
            description: 'Severity',
            type: 'STRING',
            choices: [{ name: 'High', value: 'high' }],
          },
        ],
      },
    });
    expect(regRes.statusCode).toBe(200);
    const commandId = regRes.json().command._id as string;
    expect(regRes.json().command.options[1].autocomplete).toBe(true);
    expect(regRes.json().command.options[4].choices).toEqual([{ name: 'High', value: 'high' }]);

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = `${address.replace(/^http/, 'ws')}/gateway?shard=0&total_shards=1`;
    const frames: Array<{ t?: string | null; d?: any }> = [];
    const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bot ${token}` } });

    try {
      await new Promise<void>((resolve, reject) => {
        ws.on('message', async (raw) => {
          const frame = JSON.parse(raw.toString());
          if (frame.t) {
            frames.push(frame);
          }
          if (frame.t === 'READY') {
            resolve();
          } else if (frame.t === 'AUTOCOMPLETE_REQUEST') {
            const focusedVal = String(frame.d?.data?.focused?.value ?? '');
            const choices = ['spam', 'scam', 'harassment']
              .filter((c) => c.startsWith(focusedVal))
              .map((c) => ({ name: c, value: c }));
            await app!.inject({
              method: 'POST',
              url: `/interactions/${frame.d.interactionId}/${frame.d.token}/autocomplete`,
              payload: { choices },
            });
          }
        });
        ws.on('error', reject);
      });

      const userJwt = await signUserJwt('user_1');

      // 1. Autocomplete request flows through WS AUTOCOMPLETE_REQUEST and returns filtered choices
      const acRes = await app.inject({
        method: 'POST',
        url: '/interactions/autocomplete',
        headers: { Authorization: `Bearer ${userJwt}` },
        payload: {
          botId: bot.id,
          conversationId: 'chan_1',
          commandId,
          commandName: 'ban',
          focusedOption: 'reason',
          focusedValue: 's',
        },
      });
      expect(acRes.statusCode).toBe(200);
      expect(acRes.json().choices).toEqual([
        { name: 'spam', value: 'spam' },
        { name: 'scam', value: 'scam' },
      ]);

      // E2E encrypted channel blocks autocomplete with 403
      const encAcRes = await app.inject({
        method: 'POST',
        url: '/interactions/autocomplete',
        headers: { Authorization: `Bearer ${userJwt}` },
        payload: {
          botId: bot.id,
          conversationId: 'chan_encrypted',
          commandName: 'ban',
          focusedOption: 'reason',
          focusedValue: 's',
        },
      });
      expect(encAcRes.statusCode).toBe(403);
      expect(encAcRes.json().error.code).toBe('channel_encrypted');

      // 2. Command submission with commandId & options dispatches ACTION_TRIGGERED (COMMAND_EXECUTE) with coerced values
      const execRes = await app.inject({
        method: 'POST',
        url: '/bot-gateway/interactions',
        headers: { Authorization: `Bearer ${userJwt}` },
        payload: {
          commandId,
          conversationId: 'chan_1',
          options: {
            target: '@user-uuid-999',
            reason: 'spam',
            days: '7',
            silent: 'true',
          },
        },
      });
      expect(execRes.statusCode).toBe(201);

      await new Promise((r) => setTimeout(r, 80));
      const actionFrame = frames.find((f) => f.t === 'ACTION_TRIGGERED');
      expect(actionFrame).toBeDefined();
      expect(actionFrame!.d.type).toBe('COMMAND_EXECUTE');
      expect(actionFrame!.d.data.commandName).toBe('ban');
      expect(actionFrame!.d.data.options).toEqual({
        target: 'user-uuid-999',
        reason: 'spam',
        days: 7,
        silent: true,
      });
    } finally {
      ws.close();
    }
  });
});
