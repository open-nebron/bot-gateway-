import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { PermissionBits, serializePermissions } from '@nebron/permissions';
import { buildApp } from '../src/app.js';
import { BotsService } from '../src/modules/bots/service.js';
import { jwksService } from '../src/plugins/jwt.js';
import type { ConversationMeta, PlatformBridge } from '../src/modules/bridges/platform-bridge.js';
import { BotGatewayHub } from '../src/modules/gateway/hub.js';
import { BotEventDispatcher } from '../src/modules/gateway/dispatcher.js';
import { GatewayIntentBits, type GatewayFrame } from '../src/modules/gateway/protocol.js';
import { createMockDb } from './helpers/mock-db.js';

function nextFrame(ws: WebSocket, predicate: (f: GatewayFrame) => boolean): Promise<GatewayFrame> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timeout waiting for gateway frame'));
    }, 3000);
    const onMsg = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString()) as GatewayFrame;
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(parsed);
      }
    };
    ws.on('message', onMsg);
  });
}

describe('Stage BOTS-3: Interactions, Ephemeral Replies, Modals, and Slash Commands', () => {
  let app: FastifyInstance | null = null;
  let db = createMockDb();
  let botsService: BotsService;
  let privateKey: CryptoKey;
  let baseWsUrl = '';

  beforeEach(async () => {
    db = createMockDb();
    botsService = new BotsService(db);
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    const publicJwk = await exportJWK(pair.publicKey);
    publicJwk.kid = 'test-int-key';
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
      .setProtectedHeader({ alg: 'RS256', kid: 'test-int-key' })
      .setIssuer('nebron-auth')
      .setAudience('core')
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  function createBridge(overrides: Partial<PlatformBridge> = {}): PlatformBridge {
    const defaultConv: ConversationMeta = {
      id: 'conv_bot_int_1',
      kind: 'channel',
      name: 'bot-playground',
      spaceId: 'space_int_1',
      channelId: 'ch_int_1',
      memberIds: ['user_int_1'],
      encryptionLocked: false,
    };

    return {
      getConversationMeta: vi.fn(async (id: string) => ({ ...defaultConv, id })),
      sendBotMessage: vi.fn(async (convId, payload) => ({
        id: 'msg_int_reply_1',
        conversationId: convId,
        senderId: payload.senderId,
        content: payload.content,
        ephemeral: Boolean(payload.ephemeral),
        targetUserId: payload.targetUserId,
        interactionId: payload.interactionId,
      })),
      editBotMessage: vi.fn(async () => ({})),
      deleteMessage: vi.fn(async () => {}),
      triggerTyping: vi.fn(async () => {}),
      addBotReaction: vi.fn(async () => {}),
      removeBotReaction: vi.fn(async () => {}),
      sendBotDirectMessage: vi.fn(async (userId, payload) => ({
        conversationId: `dm_${userId}`,
        message: { id: 'msg_dm_1', conversationId: `dm_${userId}`, senderId: payload.senderId, body: payload.content ?? '' },
      })),
      checkUserSharesSpace: vi.fn(async () => false),
      getUserDmPolicy: vi.fn(async () => 'known' as const),
      getUserProfile: vi.fn(async (userId) => ({ id: userId, userId, username: userId, isBot: false })),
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
      mintUserAppAccessToken: vi.fn(async () => 'stub_user_app_jwt'),
      createUserAppPost: vi.fn(async (p) => ({ id: 'post_1', ...p })),
      createUserAppComment: vi.fn(async (p) => ({ id: 'comment_1', ...p })),
      getUserUnreadNotifications: vi.fn(async () => ({ notifications: [], unreadCount: 0, hasMore: false, nextCursor: null })),
      sendUserAppMessage: vi.fn(async (id, p) => ({ id: 'msg_ua_1', conversationId: id, ...p })),
      ...overrides,
    };
  }

  it('routes button/command interactions to bot WS and fulfills ephemeral & modal responses only to interacting user', async () => {
    const bridge = createBridge();
    const gatewayHub = new BotGatewayHub({ db, botsService });
    const eventDispatcher = new BotEventDispatcher({ db, hub: gatewayHub });
    app = await buildApp({ db, botsService, bridge, gatewayHub, eventDispatcher });
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    baseWsUrl = addr.replace(/^http/, 'ws');

    const userJwt = await signUserJwt('user_int_1');
    const { bot, token } = await botsService.createBot({
      ownerId: 'user_int_1',
      name: 'InteractiveBot',
      flags: GatewayIntentBits.GUILDS | GatewayIntentBits.INTERACTIONS,
    });

    await botsService.installBot({
      botId: bot.id,
      targetId: 'space_int_1',
      targetType: 'space',
      permissions: serializePermissions(PermissionBits.SEND_MESSAGES),
      installedBy: 'user_int_1',
    });

    await botsService.upsertCommand({
      botId: bot.id,
      actorUserId: 'user_int_1',
      name: 'ticket',
      description: 'Open a support ticket modal',
      options: [{ name: 'topic', description: 'Ticket topic', type: 'string', required: true }],
    });

    // 1. User fetches channel slash commands
    const cmdsRes = await app.inject({
      method: 'GET',
      url: '/channels/conv_bot_int_1/commands',
      headers: { Authorization: `Bearer ${userJwt}` },
    });
    expect(cmdsRes.statusCode).toBe(200);
    expect(cmdsRes.json().commands).toHaveLength(1);
    expect(cmdsRes.json().commands[0].name).toBe('ticket');

    // Connect bot WS
    const ws = new WebSocket(`${baseWsUrl}/gateway`, {
      headers: { Authorization: `Bot ${token}` },
    });
    await nextFrame(ws, (f) => f.t === 'READY');

    // 2. User triggers button interaction on POST /bot-gateway/interactions
    const intPromise = nextFrame(ws, (f) => f.t === 'INTERACTION_CREATE');
    const triggerRes = await app.inject({
      method: 'POST',
      url: '/bot-gateway/interactions',
      headers: { Authorization: `Bearer ${userJwt}` },
      payload: {
        type: 'button',
        botId: bot.id,
        conversationId: 'conv_bot_int_1',
        messageId: 'msg_100',
        customId: 'btn_secret_info',
      },
    });
    expect(triggerRes.statusCode).toBe(201);
    const { interactionId, token: intToken } = triggerRes.json();
    expect(interactionId).toMatch(/^int_/);
    expect(intToken).toMatch(/^nb_int_/);

    const gwEvent = await intPromise;
    expect((gwEvent.d as any).userId).toBe('user_int_1');
    expect((gwEvent.d as any).data.customId).toBe('btn_secret_info');

    // 3. Bot replies with ephemeral: true -> bridge receives ephemeral + targetUserId only
    const ephRes = await app.inject({
      method: 'POST',
      url: `/interactions/${interactionId}/${intToken}/callback`,
      payload: {
        type: 'message',
        data: {
          content: 'Secret status: All systems healthy',
          ephemeral: true,
        },
      },
    });
    expect(ephRes.statusCode).toBe(201);
    expect(ephRes.json().ephemeral).toBe(true);
    expect(bridge.sendBotMessage).toHaveBeenCalledWith(
      'conv_bot_int_1',
      expect.objectContaining({
        ephemeral: true,
        targetUserId: 'user_int_1',
        interactionId,
      })
    );

    // 4. Bot responds to command with Modal -> bridge.openBotModal invoked for interacting user
    const cmdRes = await app.inject({
      method: 'POST',
      url: '/bot-gateway/interactions',
      headers: { Authorization: `Bearer ${userJwt}` },
      payload: {
        type: 'command',
        botId: bot.id,
        conversationId: 'conv_bot_int_1',
        commandName: 'ticket',
        options: { topic: 'Billing' },
      },
    });
    expect(cmdRes.statusCode).toBe(201);
    const cmdIntId = cmdRes.json().interactionId;

    const modalTriggerRes = await app.inject({
      method: 'POST',
      url: `/interactions/${cmdIntId}/reply`,
      headers: { Authorization: `Bot ${token}` },
      payload: {
        type: 'modal',
        data: {
          title: 'Create Ticket',
          customId: 'modal_ticket_1',
          fields: [{ customId: 'details', label: 'Details', style: 'paragraph', required: true }],
        },
      },
    });
    expect(modalTriggerRes.statusCode).toBe(202);
    expect(bridge.openBotModal).toHaveBeenCalledWith(
      expect.objectContaining({
        targetUserId: 'user_int_1',
        title: 'Create Ticket',
        customId: 'modal_ticket_1',
      })
    );

    ws.close();
  });

  it('blocks interactions on E2E encrypted channels (critical E2E rule)', async () => {
    const bridge = createBridge({
      getConversationMeta: vi.fn(async (id: string) => ({
        id,
        kind: 'direct',
        spaceId: null,
        channelId: null,
        memberIds: ['user_int_1', 'user_2'],
        encryptionLocked: true,
      })),
    });
    const gatewayHub = new BotGatewayHub({ db, botsService });
    const eventDispatcher = new BotEventDispatcher({ db, hub: gatewayHub });
    app = await buildApp({ db, botsService, bridge, gatewayHub, eventDispatcher });

    const userJwt = await signUserJwt('user_int_1');
    const { bot } = await botsService.createBot({ ownerId: 'user_int_1', name: 'E2EBlockBot' });

    const res = await app.inject({
      method: 'POST',
      url: '/bot-gateway/interactions',
      headers: { Authorization: `Bearer ${userJwt}` },
      payload: {
        type: 'button',
        botId: bot.id,
        conversationId: 'conv_e2e_locked',
        customId: 'btn_try',
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('channel_encrypted');
  });
});
