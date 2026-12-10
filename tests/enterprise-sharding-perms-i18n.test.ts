import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { PermissionBits } from '@nebron/permissions';
import WebSocket from 'ws';
import { buildApp } from '../src/app.js';
import { BotsService } from '../src/modules/bots/service.js';
import type { ConversationMeta, PlatformBridge } from '../src/modules/bridges/platform-bridge.js';
import { jwksService } from '../src/plugins/jwt.js';
import { getBotInstallsCollection } from '../src/plugins/mongo.js';
import { BotTokenBucketLimiter } from '../src/plugins/rate-limit.js';
import { createMockDb } from './helpers/mock-db.js';

describe('STAGE ENT-BOT-1: Sharding (/gateway/bot), Command Permissions, and i18n Locales', () => {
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
    publicJwk.kid = 'ent-key-1';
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
      .setProtectedHeader({ alg: 'RS256', kid: 'ent-key-1' })
      .setIssuer('nebron-auth')
      .setAudience('core')
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  it('returns /gateway/bot shard recommendation, enforces defaultMemberPermissions, and includes locales in READY/MEMBER/INTERACTION', async () => {
    const permissionsByUser = new Map<string, bigint>([
      ['normal_user', PermissionBits.SEND_MESSAGES],
      ['mod_user', PermissionBits.SEND_MESSAGES | PermissionBits.BAN_MEMBERS],
    ]);
    const localesByUser = new Map<string, string>([
      ['owner_1', 'fr-FR'],
      ['normal_user', 'en-US'],
      ['mod_user', 'fr-FR'],
    ]);

    const bridge: Partial<PlatformBridge> = {
      async getConversationMeta(conversationId: string): Promise<ConversationMeta | null> {
        return {
          id: conversationId,
          kind: 'channel',
          spaceId: 'space_ent_1',
          encryptionLocked: false,
        };
      },
      async getUserLocale(userId: string): Promise<string> {
        return localesByUser.get(userId) ?? 'en-US';
      },
      async getSpaceMemberPermissions(_spaceId: string, userId: string) {
        return {
          isMember: true,
          isOwner: false,
          permissions: permissionsByUser.get(userId) ?? 0n,
        };
      },
    };

    app = await buildApp({
      db,
      botsService,
      bridge: bridge as PlatformBridge,
      restRateLimiter: new BotTokenBucketLimiter({ capacity: 1000 }),
      wsRateLimiter: new BotTokenBucketLimiter({ capacity: 1000 }),
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };
    const wsBase = `ws://127.0.0.1:${addr.port}/gateway`;

    const created = await botsService.createBot({
      name: 'EnterpriseBot',
      ownerId: 'owner_1',
      flags: 0xffff,
    });

    await botsService.installBot({
      botId: created.bot.id,
      targetId: 'space_ent_1',
      targetType: 'space',
      permissions: '22273',
      installedBy: 'owner_1',
    });
    await botsService.installBot({
      botId: created.bot.id,
      targetId: 'space_ent_2',
      targetType: 'space',
      permissions: '22273',
      installedBy: 'mod_user',
    });

    // 1. /gateway/bot returns shards = 2 for 2 active spaces
    const gatewayBotRes = await app.inject({
      method: 'GET',
      url: '/gateway/bot',
      headers: { authorization: `Bot ${created.token}` },
    });
    expect(gatewayBotRes.statusCode).toBe(200);
    const gatewayBotJson = gatewayBotRes.json() as { shards: number; activeSpaces: number };
    expect(gatewayBotJson.shards).toBe(2);
    expect(gatewayBotJson.activeSpaces).toBe(2);

    // 2. Register /ban command with BAN_MEMBERS defaultMemberPermissions
    await botsService.upsertCommand({
      botId: created.bot.id,
      actorUserId: 'owner_1',
      name: 'ban',
      description: 'Ban a member',
      defaultMemberPermissions: PermissionBits.BAN_MEMBERS.toString(),
      options: [],
    });

    const normalJwt = await signUserJwt('normal_user');
    const modJwt = await signUserJwt('mod_user');

    // GET /channels/:id/commands returns defaultMemberPermissions
    const listCmds = await app.inject({
      method: 'GET',
      url: '/channels/ch_1/commands',
      headers: { authorization: `Bearer ${normalJwt}` },
    });
    expect(listCmds.statusCode).toBe(200);
    const cmds = listCmds.json().commands as Array<{ name: string; defaultMemberPermissions: string }>;
    expect(cmds[0]?.name).toBe('ban');
    expect(cmds[0]?.defaultMemberPermissions).toBe(PermissionBits.BAN_MEMBERS.toString());

    // 3. Normal user cannot run /ban -> 403 Forbidden
    const deniedRes = await app.inject({
      method: 'POST',
      url: '/bot-gateway/interactions',
      headers: { authorization: `Bearer ${normalJwt}` },
      payload: {
        type: 'COMMAND_EXECUTE',
        botId: created.bot.id,
        conversationId: 'ch_1',
        commandName: 'ban',
      },
    });
    expect(deniedRes.statusCode).toBe(403);

    // 4. Connect shard 0 and shard 1, verify READY has sharded spaces with locales, and mod_user execution carries fr-FR locale
    const ws0 = new WebSocket(`${wsBase}?shard=0&total_shards=2`, {
      headers: { authorization: `Bot ${created.token}` },
    });
    const ws1 = new WebSocket(`${wsBase}?shard=1&total_shards=2`, {
      headers: { authorization: `Bot ${created.token}` },
    });

    const events0: Array<{ t?: string; d?: Record<string, any> }> = [];
    const events1: Array<{ t?: string; d?: Record<string, any> }> = [];

    const waitReady = (ws: WebSocket, bucket: Array<{ t?: string; d?: Record<string, any> }>) =>
      new Promise<Record<string, any>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('READY timeout')), 5000);
        ws.on('message', (raw) => {
          const frame = JSON.parse(raw.toString()) as { op: number; t?: string; d?: Record<string, any> };
          bucket.push(frame);
          if (frame.op === 0 && frame.t === 'READY') {
            clearTimeout(timer);
            resolve(frame.d ?? {});
          }
        });
      });

    const [ready0, ready1] = await Promise.all([waitReady(ws0, events0), waitReady(ws1, events1)]);
    const allReadySpaces = [...(ready0.spaces || []), ...(ready1.spaces || [])] as Array<{
      id: string;
      locale: string;
    }>;
    expect(allReadySpaces.map((s) => s.id).sort()).toEqual(['space_ent_1', 'space_ent_2']);
    expect(allReadySpaces.find((s) => s.id === 'space_ent_1')?.locale).toBe('fr-FR');
    expect(allReadySpaces.find((s) => s.id === 'space_ent_2')?.locale).toBe('fr-FR');

    // Dispatch GUILD_MEMBER_ADD and verify locale is populated
    await (app as any).eventDispatcher.handlePlatformEvent('spaces.member.added', {
      spaceId: 'space_ent_1',
      userId: 'mod_user',
    });

    // Moderator runs /ban -> 201 + ACTION_TRIGGERED has locale = fr-FR
    const allowedRes = await app.inject({
      method: 'POST',
      url: '/bot-gateway/interactions',
      headers: { authorization: `Bearer ${modJwt}` },
      payload: {
        type: 'COMMAND_EXECUTE',
        botId: created.bot.id,
        conversationId: 'ch_1',
        commandName: 'ban',
      },
    });
    expect(allowedRes.statusCode).toBe(201);

    await new Promise((r) => setTimeout(r, 150));
    const combined = [...events0, ...events1];
    const memberAddEvt = combined.find((e) => e.t === 'GUILD_MEMBER_ADD');
    expect(memberAddEvt?.d?.locale).toBe('fr-FR');
    expect(memberAddEvt?.d?.member?.locale).toBe('fr-FR');

    const actionEvt = combined.find((e) => e.t === 'ACTION_TRIGGERED');
    expect(actionEvt?.d?.locale).toBe('fr-FR');

    ws0.close();
    ws1.close();
  });
});
