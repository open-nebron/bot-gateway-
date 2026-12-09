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
import { GatewayIntentBits } from '../src/modules/gateway/protocol.js';
import { createMockDb } from './helpers/mock-db.js';

describe('Stage BOTS-5: Dashboard management, token regen, team, command delete & analytics', () => {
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
    publicJwk.kid = 'dash-key-1';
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
      .setProtectedHeader({ alg: 'RS256', kid: 'dash-key-1' })
      .setIssuer('nebron-auth')
      .setAudience('core')
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  function createBridge(): PlatformBridge {
    const defaultConv: ConversationMeta = {
      id: 'conv_dash_1',
      kind: 'channel',
      name: 'general',
      spaceId: 'space_dash_1',
      channelId: 'ch_dash_1',
      memberIds: ['owner_1'],
      encryptionLocked: false,
    };
    return {
      getConversationMeta: vi.fn(async (id: string) => ({ ...defaultConv, id })),
      sendBotMessage: vi.fn(async (convId, payload) => ({
        id: 'm_dash_1',
        conversationId: convId,
        senderId: payload.senderId,
        body: payload.content,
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
        encryptionEnabled: true,
        installed: true,
      })),
      mintUserAppAccessToken: vi.fn(async () => 'stub_user_app_jwt'),
      createUserAppPost: vi.fn(async (p) => ({ id: 'post_1', ...p })),
      createUserAppComment: vi.fn(async (p) => ({ id: 'comment_1', ...p })),
      getUserUnreadNotifications: vi.fn(async () => ({ notifications: [], unreadCount: 0, hasMore: false, nextCursor: null })),
      sendUserAppMessage: vi.fn(async (id, p) => ({ id: 'msg_ua_1', conversationId: id, ...p })),
    };
  }

  it('regenerates token (invalidating old token), manages team & commands, and reports analytics with WS uptime', async () => {
    const bridge = createBridge();
    const gatewayHub = new BotGatewayHub({ db, botsService });
    const eventDispatcher = new BotEventDispatcher({ db, hub: gatewayHub });
    app = await buildApp({ db, botsService, bridge, gatewayHub, eventDispatcher });
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    baseWsUrl = addr.replace(/^http/, 'ws');

    const ownerJwt = await signUserJwt('owner_1');
    const teammateJwt = await signUserJwt('dev_2');

    const createdRes = await app.inject({
      method: 'POST',
      url: '/bots',
      headers: { Authorization: `Bearer ${ownerJwt}` },
      payload: {
        name: 'DashboardBot',
        description: 'Managed from developer portal',
        flags: GatewayIntentBits.GUILDS | GatewayIntentBits.GUILD_MESSAGES,
      },
    });
    expect(createdRes.statusCode).toBe(201);
    const botId = createdRes.json().bot.id;
    const oldToken = createdRes.json().token;

    await botsService.installBot({
      botId,
      targetId: 'space_dash_1',
      targetType: 'space',
      permissions: serializePermissions(PermissionBits.SEND_MESSAGES),
      installedBy: 'owner_1',
    });

    // Update metadata via PATCH /bots/:id
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/bots/${botId}`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
      payload: { description: 'Updated bot bio' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().bot.description).toBe('Updated bot bio');

    // Command create + delete
    await app.inject({
      method: 'PUT',
      url: `/bots/${botId}/commands`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
      payload: { name: 'stats', description: 'Show stats' },
    });
    const delCmdRes = await app.inject({
      method: 'DELETE',
      url: `/bots/${botId}/commands/stats`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(delCmdRes.statusCode).toBe(204);

    // Team management: non-member rejected initially, added -> gains access, removed -> rejected
    const forbiddenManage = await app.inject({
      method: 'GET',
      url: `/bots/${botId}/manage`,
      headers: { Authorization: `Bearer ${teammateJwt}` },
    });
    expect(forbiddenManage.statusCode).toBe(403);

    const addTeamRes = await app.inject({
      method: 'POST',
      url: `/bots/${botId}/team`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
      payload: { userId: 'dev_2' },
    });
    expect(addTeamRes.statusCode).toBe(200);
    expect(addTeamRes.json().bot.teamMemberIds).toContain('dev_2');

    const okManage = await app.inject({
      method: 'GET',
      url: `/bots/${botId}/manage`,
      headers: { Authorization: `Bearer ${teammateJwt}` },
    });
    expect(okManage.statusCode).toBe(200);

    const remTeamRes = await app.inject({
      method: 'DELETE',
      url: `/bots/${botId}/team/dev_2`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(remTeamRes.statusCode).toBe(200);
    expect(remTeamRes.json().bot.teamMemberIds).not.toContain('dev_2');

    // Token regeneration -> old token 401, new token works 201
    const regenRes = await app.inject({
      method: 'POST',
      url: `/bots/${botId}/token/regenerate`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(regenRes.statusCode).toBe(200);
    const newToken = regenRes.json().token;
    expect(newToken).toMatch(/^nb_bot_/);
    expect(newToken).not.toBe(oldToken);

    const oldAuthFail = await app.inject({
      method: 'POST',
      url: '/channels/conv_dash_1/messages',
      headers: { Authorization: `Bot ${oldToken}` },
      payload: { content: 'Old token fail' },
    });
    expect(oldAuthFail.statusCode).toBe(401);

    const newAuthOk = await app.inject({
      method: 'POST',
      url: '/channels/conv_dash_1/messages',
      headers: { Authorization: `Bot ${newToken}` },
      payload: { content: 'New token success' },
    });
    expect(newAuthOk.statusCode).toBe(201);

    // Connect WS briefly so analytics reports live online status
    const ws = new WebSocket(`${baseWsUrl}/gateway`, {
      headers: { Authorization: `Bot ${newToken}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await new Promise((r) => setTimeout(r, 40));

    const analyticsRes = await app.inject({
      method: 'GET',
      url: `/bots/${botId}/analytics`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
    });
    expect(analyticsRes.statusCode).toBe(200);
    expect(analyticsRes.json()).toMatchObject({
      botId,
      messageCount: 1,
      apiCalls: 1,
      isOnline: true,
      activeConnections: 1,
    });
    expect(analyticsRes.json().wsUptimeSeconds).toBeGreaterThanOrEqual(0);

    // Stage BOTS-6: OAuth2 space install calls spaces-service and returns E2E warning flag
    const installRes = await app.inject({
      method: 'POST',
      url: `/bots/${botId}/install`,
      headers: { Authorization: `Bearer ${ownerJwt}` },
      payload: {
        targetId: 'space_e2e_1',
        targetType: 'space',
        permissions: serializePermissions(PermissionBits.SEND_MESSAGES),
      },
    });
    expect(installRes.statusCode).toBe(201);
    expect(installRes.json().spaceEncryptionEnabled).toBe(true);
    expect(bridge.installBotInSpace).toHaveBeenCalledWith(
      expect.objectContaining({
        spaceId: 'space_e2e_1',
        botId,
      })
    );

    ws.close();
  });
});
