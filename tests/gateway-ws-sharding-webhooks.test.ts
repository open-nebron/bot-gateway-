import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { PermissionBits, serializePermissions } from '@nebron/permissions';
import { buildApp } from '../src/app.js';
import type { ConversationMeta, PlatformBridge } from '../src/modules/bridges/platform-bridge.js';
import { BotsService } from '../src/modules/bots/service.js';
import { BotGatewayHub } from '../src/modules/gateway/hub.js';
import { BotEventDispatcher } from '../src/modules/gateway/dispatcher.js';
import {
  computeShardId,
  GatewayIntentBits,
  GatewayOpcode,
  type GatewayFrame,
} from '../src/modules/gateway/protocol.js';
import { BotTokenBucketLimiter } from '../src/plugins/rate-limit.js';
import { createMockDb } from './helpers/mock-db.js';

function nextMessage(ws: WebSocket, predicate?: (f: GatewayFrame) => boolean): Promise<GatewayFrame> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', handler);
      reject(new Error('Timed out waiting for WebSocket frame'));
    }, 3000);

    const handler = (raw: WebSocket.RawData) => {
      const frame = JSON.parse(raw.toString()) as GatewayFrame;
      if (!predicate || predicate(frame)) {
        clearTimeout(timer);
        ws.off('message', handler);
        resolve(frame);
      }
    };

    ws.on('message', handler);
  });
}

function collectFrames(ws: WebSocket): GatewayFrame[] {
  const frames: GatewayFrame[] = [];
  ws.on('message', (raw) => {
    frames.push(JSON.parse(raw.toString()) as GatewayFrame);
  });
  return frames;
}

describe('bot-gateway WebSocket Gateway, intents, heartbeat, sharding, E2E rule, and webhooks', () => {
  let app: FastifyInstance | null = null;
  let db = createMockDb();
  let botsService: BotsService;
  let baseWsUrl = '';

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

  async function startServer(options: {
    heartbeatTimeoutMs?: number;
    sweepIntervalMs?: number;
    wsCapacity?: number;
    webhookFetch?: typeof fetch;
    bridge?: PlatformBridge;
  } = {}) {
    const gatewayHub = new BotGatewayHub({
      db,
      botsService,
      bridge: options.bridge,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 45_000,
      sweepIntervalMs: options.sweepIntervalMs ?? 5_000,
      wsRateLimiter: new BotTokenBucketLimiter({
        capacity: options.wsCapacity ?? 120,
        windowMs: 60_000,
      }),
      webhookFetch: options.webhookFetch,
    });
    const eventDispatcher = new BotEventDispatcher({ db, hub: gatewayHub });
    app = await buildApp({ db, botsService, bridge: options.bridge, gatewayHub, eventDispatcher });
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    baseWsUrl = addr.replace(/^http/, 'ws');
    return { gatewayHub, eventDispatcher };
  }

  it('authenticates Bot token on /gateway, emits HELLO + READY with installed spaces, and echoes Opcode 1 -> 11', async () => {
    await startServer();

    const { bot, token } = await botsService.createBot({
      ownerId: 'owner_ws',
      name: 'GatewayBot',
      flags: GatewayIntentBits.GUILDS | GatewayIntentBits.GUILD_MESSAGES,
    });
    await botsService.installBot({
      botId: bot.id,
      targetId: 'space_alpha',
      targetType: 'space',
      permissions: serializePermissions(PermissionBits.SEND_MESSAGES),
      installedBy: 'owner_ws',
    });

    // Rejects unauthorized WS upgrade
    await expect(
      new Promise((resolve, reject) => {
        const badWs = new WebSocket(`${baseWsUrl}/gateway?shard=0&total_shards=1`);
        badWs.once('error', reject);
        badWs.once('open', () => resolve('opened'));
      })
    ).rejects.toBeTruthy();

    const ws = new WebSocket(`${baseWsUrl}/gateway?shard=0&total_shards=1`, {
      headers: { Authorization: `Bot ${token}` },
    });
    const frames = collectFrames(ws);

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    // Wait briefly for initial HELLO and READY
    await new Promise((r) => setTimeout(r, 80));

    const hello = frames.find((f) => f.op === GatewayOpcode.HELLO);
    const ready = frames.find((f) => f.op === GatewayOpcode.DISPATCH && f.t === 'READY');
    expect(hello).toBeTruthy();
    expect((hello!.d as any).heartbeat_interval).toBe(30000);
    expect(ready).toBeTruthy();
    expect((ready!.d as any).bot.id).toBe(bot.id);
    expect((ready!.d as any).bot.isBot).toBe(true);
    expect((ready!.d as any).spaces).toHaveLength(1);
    expect((ready!.d as any).spaces[0].id).toBe('space_alpha');

    // Heartbeat Opcode 1 -> Opcode 11 Pong
    const pongPromise = nextMessage(ws, (f) => f.op === GatewayOpcode.HEARTBEAT_ACK);
    ws.send(JSON.stringify({ op: GatewayOpcode.HEARTBEAT, d: 1 }));
    const pong = await pongPromise;
    expect(pong.op).toBe(GatewayOpcode.HEARTBEAT_ACK);

    ws.close();
  });

  it('disconnects idle WebSocket when heartbeat timeout (45s equivalent) expires', async () => {
    const { gatewayHub } = await startServer({
      heartbeatTimeoutMs: 60,
      sweepIntervalMs: 20,
    });

    const { token } = await botsService.createBot({
      ownerId: 'owner_hb',
      name: 'SleepyBot',
      flags: GatewayIntentBits.GUILDS,
    });

    const ws = new WebSocket(`${baseWsUrl}/gateway?shard=0&total_shards=1`, {
      headers: { Authorization: `Bot ${token}` },
    });

    const closed = await new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once('close', (code, reason) => {
        resolve({ code, reason: reason.toString() });
      });
    });

    expect(closed.code).toBe(4009);
    expect(closed.reason).toContain('Heartbeat timeout');
    expect(gatewayHub.getConnectionCount()).toBe(0);
  });

  it('filters events by bot.flags intents and enforces critical E2E rule (strips ciphertext)', async () => {
    const { eventDispatcher } = await startServer();

    // Bot 1: GUILDS | GUILD_MESSAGES (NO MESSAGE_CONTENT, NO GUILD_MEMBERS, NO DIRECT_MESSAGES)
    const metaOnlyBot = await botsService.createBot({
      ownerId: 'owner_1',
      name: 'NoContentBot',
      flags: GatewayIntentBits.GUILDS | GatewayIntentBits.GUILD_MESSAGES,
    });

    // Bot 2: All intents (GUILDS | GUILD_MEMBERS | GUILD_MESSAGES | MESSAGE_CONTENT | DIRECT_MESSAGES)
    const fullIntentBot = await botsService.createBot({
      ownerId: 'owner_2',
      name: 'FullBot',
      flags:
        GatewayIntentBits.GUILDS |
        GatewayIntentBits.GUILD_MEMBERS |
        GatewayIntentBits.GUILD_MESSAGES |
        GatewayIntentBits.MESSAGE_CONTENT |
        GatewayIntentBits.DIRECT_MESSAGES,
    });

    await botsService.installBot({
      botId: metaOnlyBot.bot.id,
      targetId: 'space_shared',
      targetType: 'space',
      permissions: '0',
      installedBy: 'owner_1',
    });
    await botsService.installBot({
      botId: fullIntentBot.bot.id,
      targetId: 'space_shared',
      targetType: 'space',
      permissions: '0',
      installedBy: 'owner_2',
    });
    await botsService.installBot({
      botId: metaOnlyBot.bot.id,
      targetId: 'user_dm_1',
      targetType: 'user',
      permissions: '0',
      installedBy: 'user_dm_1',
    });
    await botsService.installBot({
      botId: fullIntentBot.bot.id,
      targetId: 'user_dm_1',
      targetType: 'user',
      permissions: '0',
      installedBy: 'user_dm_1',
    });

    const ws1 = new WebSocket(`${baseWsUrl}/gateway`, {
      headers: { Authorization: `Bot ${metaOnlyBot.token}` },
    });
    const ws2 = new WebSocket(`${baseWsUrl}/gateway`, {
      headers: { Authorization: `Bot ${fullIntentBot.token}` },
    });
    const f1 = collectFrames(ws1);
    const f2 = collectFrames(ws2);

    await Promise.all([
      nextMessage(ws1, (f) => f.t === 'READY'),
      nextMessage(ws2, (f) => f.t === 'READY'),
    ]);

    // 1. Plaintext Space message -> both receive MESSAGE_CREATE, only Bot 2 gets content
    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'm_plain_1',
      conversationId: 'conv_1',
      spaceId: 'space_shared',
      senderId: 'user_alice',
      bodyPreview: 'Hello everyone!',
      encrypted: false,
    });

    // 2. E2E Encrypted message -> even FullBot ONLY gets metadata, never ciphertext/content
    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'm_e2e_1',
      conversationId: 'conv_e2e',
      spaceId: 'space_shared',
      senderId: 'user_alice',
      bodyPreview: 'CIPHERTEXT_SECRET_SHOULD_NOT_LEAK',
      encrypted: true,
    });

    // 3. Space edit + delete + member add/remove + interaction create
    await eventDispatcher.handlePlatformEvent('chat.message.edited', {
      messageId: 'm_plain_1',
      conversationId: 'conv_1',
      spaceId: 'space_shared',
      senderId: 'user_alice',
      body: 'Edited content',
      encrypted: false,
    });
    await eventDispatcher.handlePlatformEvent('chat.message.deleted', {
      messageId: 'm_plain_1',
      conversationId: 'conv_1',
      spaceId: 'space_shared',
      deletedBy: 'user_alice',
    });
    await eventDispatcher.handlePlatformEvent('spaces.member.added', {
      spaceId: 'space_shared',
      userId: 'user_new',
      addedBy: 'owner_2',
    });
    await eventDispatcher.handlePlatformEvent('spaces.member.removed', {
      spaceId: 'space_shared',
      userId: 'user_new',
      removedBy: 'owner_2',
    });
    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'm_dm_1',
      conversationId: 'dm_conv_1',
      spaceId: null,
      senderId: 'user_dm_2',
      recipientIds: ['user_dm_1', 'user_dm_2'],
      bodyPreview: 'Direct message hello',
      encrypted: false,
    });
    await eventDispatcher.handlePlatformEvent('bot.interaction.created', {
      interactionId: 'int_1',
      botId: fullIntentBot.bot.id,
      spaceId: 'space_shared',
      type: 2,
      customId: 'btn_ok',
    });

    await new Promise((r) => setTimeout(r, 80));

    // Check Bot 1 (no MESSAGE_CONTENT, no GUILD_MEMBERS, no DIRECT_MESSAGES)
    const b1MsgCreate = f1.filter((f) => f.t === 'MESSAGE_CREATE');
    expect(b1MsgCreate).toHaveLength(2); // m_plain_1 and m_e2e_1 only (no DM)
    expect((b1MsgCreate[0].d as any).content).toBe('');
    expect((b1MsgCreate[0].d as any).contentRestricted).toBe(true);
    expect(f1.some((f) => f.t === 'GUILD_MEMBER_ADD')).toBe(false);

    // Check Bot 2 (all intents)
    const b2MsgCreates = f2.filter((f) => f.t === 'MESSAGE_CREATE');
    expect(b2MsgCreates).toHaveLength(3); // space plain + space e2e metadata + dm
    expect((b2MsgCreates[0].d as any).content).toBe('Hello everyone!');

    const e2eFrame = b2MsgCreates.find((f) => (f.d as any).messageId === 'm_e2e_1');
    expect(e2eFrame).toBeTruthy();
    expect((e2eFrame!.d as any).encrypted).toBe(true);
    expect((e2eFrame!.d as any).metadataOnly).toBe(true);
    expect((e2eFrame!.d as any).content).toBe('[Encrypted]');
    expect(JSON.stringify(e2eFrame)).not.toContain('CIPHERTEXT_SECRET_SHOULD_NOT_LEAK');

    expect(f2.some((f) => f.t === 'MESSAGE_UPDATE')).toBe(true);
    expect(f2.some((f) => f.t === 'MESSAGE_DELETE')).toBe(true);
    expect(f2.some((f) => f.t === 'GUILD_MEMBER_ADD')).toBe(true);
    expect(f2.some((f) => f.t === 'GUILD_MEMBER_REMOVE')).toBe(true);
    expect(f2.some((f) => f.t === 'INTERACTION_CREATE')).toBe(true);

    ws1.close();
    ws2.close();
  });

  it('routes events deterministically by shard and falls back to Webhook POST when WS is offline', async () => {
    const webhookRequests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const { eventDispatcher } = await startServer({
      webhookFetch: async (url, init) => {
        const headers: Record<string, string> = {};
        if (init?.headers && typeof init.headers === 'object') {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
            headers[k.toLowerCase()] = v;
          }
        }
        webhookRequests.push({
          url: String(url),
          headers,
          body: JSON.parse(String(init?.body ?? '{}')),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const { bot, token } = await botsService.createBot({
      ownerId: 'owner_sh',
      name: 'ShardedWebhookBot',
      flags:
        GatewayIntentBits.GUILDS |
        GatewayIntentBits.GUILD_MESSAGES |
        GatewayIntentBits.MESSAGE_CONTENT,
    });

    // Pick two spaces mapping to shard 0 and shard 1 when total_shards = 2
    let spaceShard0 = '';
    let spaceShard1 = '';
    for (let i = 0; i < 50; i += 1) {
      const candidate = `space_shard_probe_${i}`;
      const shard = computeShardId(candidate, 2);
      if (shard === 0 && !spaceShard0) spaceShard0 = candidate;
      if (shard === 1 && !spaceShard1) spaceShard1 = candidate;
    }
    expect(spaceShard0).toBeTruthy();
    expect(spaceShard1).toBeTruthy();

    await botsService.installBot({
      botId: bot.id,
      targetId: spaceShard0,
      targetType: 'space',
      permissions: '0',
      installedBy: 'owner_sh',
    });
    await botsService.installBot({
      botId: bot.id,
      targetId: spaceShard1,
      targetType: 'space',
      permissions: '0',
      installedBy: 'owner_sh',
    });

    // Register webhook via PUT /gateway/webhook using Bot token
    const webhookRes = await app!.inject({
      method: 'PUT',
      url: '/gateway/webhook',
      headers: { Authorization: `Bot ${token}` },
      payload: {
        url: 'https://bot.example.com/webhooks/nebron',
        secret: 'super_secret_hmac_key',
      },
    });
    expect(webhookRes.statusCode).toBe(200);
    expect(webhookRes.json().bot.webhookUrl).toBe('https://bot.example.com/webhooks/nebron');

    // Connect two shards
    const ws0 = new WebSocket(`${baseWsUrl}/gateway?shard=0&total_shards=2`, {
      headers: { Authorization: `Bot ${token}` },
    });
    const ws1 = new WebSocket(`${baseWsUrl}/gateway?shard=1&total_shards=2`, {
      headers: { Authorization: `Bot ${token}` },
    });
    const frames0 = collectFrames(ws0);
    const frames1 = collectFrames(ws1);

    await Promise.all([
      nextMessage(ws0, (f) => f.t === 'READY'),
      nextMessage(ws1, (f) => f.t === 'READY'),
    ]);

    // Dispatch event to spaceShard1 -> ONLY ws1 receives it; webhook is NOT fired while online
    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'm_s1',
      conversationId: 'conv_s1',
      spaceId: spaceShard1,
      senderId: 'user_a',
      bodyPreview: 'Shard 1 event',
      encrypted: false,
    });

    await new Promise((r) => setTimeout(r, 50));
    expect(frames0.some((f) => f.t === 'MESSAGE_CREATE')).toBe(false);
    expect(frames1.some((f) => f.t === 'MESSAGE_CREATE' && (f.d as any).messageId === 'm_s1')).toBe(true);
    expect(webhookRequests).toHaveLength(0);

    // Close both shards so bot goes completely offline
    ws0.close();
    ws1.close();
    await new Promise((r) => setTimeout(r, 50));

    // Dispatch offline event -> Webhook POST receives it with HMAC signature
    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'm_offline_1',
      conversationId: 'conv_s0',
      spaceId: spaceShard0,
      senderId: 'user_b',
      bodyPreview: 'Delivered via webhook',
      encrypted: false,
    });

    expect(webhookRequests).toHaveLength(1);
    expect(webhookRequests[0].url).toBe('https://bot.example.com/webhooks/nebron');
    expect(webhookRequests[0].headers['x-nebron-event']).toBe('MESSAGE_CREATE');
    expect(webhookRequests[0].body.t).toBe('MESSAGE_CREATE');
    expect(webhookRequests[0].body.d.content).toBe('Delivered via webhook');

    const expectedSig = crypto
      .createHmac('sha256', 'super_secret_hmac_key')
      .update(JSON.stringify(webhookRequests[0].body))
      .digest('hex');
    expect(webhookRequests[0].headers['x-nebron-signature-256']).toBe(`sha256=${expectedSig}`);
  });

  it('handles WS Voice Opcode 4 (join -> Opcode 5 server update) and Opcode 6 state updates, enforcing CONNECT & SPEAK', async () => {
    const stubBridge: Partial<PlatformBridge> = {
      getConversationMeta: async (id: string): Promise<ConversationMeta> => ({
        id,
        kind: 'channel',
        name: 'voice-lounge',
        spaceId: 'space_vc_1',
        channelId: id,
        memberIds: ['user_1'],
        encryptionLocked: false,
      }),
    };
    const { gatewayHub } = await startServer({ bridge: stubBridge as PlatformBridge });

    const { bot: speakBot, token: speakToken } = await botsService.createBot({
      ownerId: 'owner_vc',
      name: 'MusicBot',
      flags: GatewayIntentBits.GUILDS | GatewayIntentBits.VOICE_CONNECT,
    });
    await botsService.installBot({
      botId: speakBot.id,
      targetId: 'space_vc_1',
      targetType: 'space',
      permissions: serializePermissions(PermissionBits.CONNECT | PermissionBits.SPEAK),
      installedBy: 'owner_vc',
    });

    const { bot: listenOnlyBot, token: listenOnlyToken } = await botsService.createBot({
      ownerId: 'owner_vc2',
      name: 'ListenerBot',
      flags: GatewayIntentBits.GUILDS | GatewayIntentBits.VOICE_CONNECT,
    });
    await botsService.installBot({
      botId: listenOnlyBot.id,
      targetId: 'space_vc_1',
      targetType: 'space',
      permissions: serializePermissions(PermissionBits.CONNECT),
      installedBy: 'owner_vc2',
    });

    const ws1 = new WebSocket(`${baseWsUrl}/gateway`, {
      headers: { Authorization: `Bot ${speakToken}` },
    });
    await nextMessage(ws1, (f) => f.t === 'READY');

    ws1.send(
      JSON.stringify({
        op: GatewayOpcode.VOICE_STATE_UPDATE,
        d: { channel_id: 'vc_lounge_1', self_mute: false, self_deaf: false },
      })
    );
    const op5 = await nextMessage(ws1, (f) => f.op === GatewayOpcode.VOICE_SERVER_UPDATE);
    expect((op5.d as any).channel_id).toBe('vc_lounge_1');
    expect((op5.d as any).room_name).toBe('space-voice-vc_lounge_1');
    expect(typeof (op5.d as any).token).toBe('string');
    expect((op5.d as any).can_speak).toBe(true);

    // Opcode 6 -> mute & deafen state update
    ws1.send(
      JSON.stringify({
        op: GatewayOpcode.VOICE_STATE_MODIFY,
        d: { self_mute: true, self_deaf: true },
      })
    );
    const vsDispatch = await nextMessage(ws1, (f) => f.t === 'VOICE_STATE_UPDATE');
    expect((vsDispatch.d as any).self_mute).toBe(true);
    expect((vsDispatch.d as any).self_deaf).toBe(true);
    expect(gatewayHub.getBotVoiceState(speakBot.id)).toMatchObject({
      channelId: 'vc_lounge_1',
      selfMute: true,
      selfDeaf: true,
      canSpeak: true,
    });

    // POST /voice/speak succeeds with CONNECT + SPEAK
    const speakOk = await app!.inject({
      method: 'POST',
      url: '/channels/vc_lounge_1/voice/speak',
      headers: { Authorization: `Bot ${speakToken}` },
      payload: { type: 'tts', text: 'Hello VC' },
    });
    expect(speakOk.statusCode).toBe(200);

    // Listen-only bot gets can_speak: false on Op 5 and 403 on /voice/speak
    const ws2 = new WebSocket(`${baseWsUrl}/gateway`, {
      headers: { Authorization: `Bot ${listenOnlyToken}` },
    });
    await nextMessage(ws2, (f) => f.t === 'READY');
    ws2.send(
      JSON.stringify({
        op: GatewayOpcode.VOICE_STATE_UPDATE,
        d: { channel_id: 'vc_lounge_1', self_mute: false, self_deaf: false },
      })
    );
    const op5ListenOnly = await nextMessage(ws2, (f) => f.op === GatewayOpcode.VOICE_SERVER_UPDATE);
    expect((op5ListenOnly.d as any).can_speak).toBe(false);

    const speakDenied = await app!.inject({
      method: 'POST',
      url: '/channels/vc_lounge_1/voice/speak',
      headers: { Authorization: `Bot ${listenOnlyToken}` },
      payload: { type: 'tts', text: 'Blocked' },
    });
    expect(speakDenied.statusCode).toBe(403);
    expect(speakDenied.json().error.code).toBe('missing_permissions');

    ws1.close();
    ws2.close();
  });
});
