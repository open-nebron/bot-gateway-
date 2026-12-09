import crypto from 'node:crypto';
import http from 'node:http';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { PermissionBits, serializePermissions } from '@nebron/permissions';
import {
  Agent,
  CardBuilder,
  ClickableBuilder,
  PanelBuilder,
  Scopes,
} from '../../../nebron-bot-sdk/dist/index.js';
import { buildApp } from '../../src/app.js';
import { BotsService } from '../../src/modules/bots/service.js';
import { jwksService } from '../../src/plugins/jwt.js';
import type {
  BotMessagePayload,
  ConversationMeta,
  PlatformBridge,
} from '../../src/modules/bridges/platform-bridge.js';
import { BotGatewayHub } from '../../src/modules/gateway/hub.js';
import { BotEventDispatcher } from '../../src/modules/gateway/dispatcher.js';
import { GatewayIntentBits } from '../../src/modules/gateway/protocol.js';
import { BotTokenBucketLimiter } from '../../src/plugins/rate-limit.js';
import { createMockDb } from '../helpers/mock-db.js';

interface RecordedChannelMessage {
  id: string;
  conversationId: string;
  senderId: string;
  content: string;
  replyToId?: string | null;
  cards?: Array<Record<string, unknown>>;
  panels?: Array<Record<string, unknown>>;
  ephemeral?: boolean;
  targetUserId?: string;
  isBot?: boolean;
}

describe('STAGE BOTS-7: Comprehensive Bot Platform E2E Test Suite', () => {
  let app: FastifyInstance | null = null;
  let sdkAgent: Agent | null = null;
  let webhookServer: http.Server | null = null;
  let baseUrl = '';
  let privateKey: CryptoKey;

  let db = createMockDb();
  let botsService: BotsService;
  let eventDispatcher: BotEventDispatcher;
  let channelMessages: RecordedChannelMessage[] = [];
  let userEphemeralInbox: RecordedChannelMessage[] = [];
  let dmInbox: RecordedChannelMessage[] = [];
  let timeoutsByUser = new Map<string, string | null>();
  let reactionsDb: Array<{ conversationId: string; messageId: string; emoji: string; userId: string }> = [];
  let e2eLockedChannels = new Set<string>();

  beforeEach(async () => {
    db = createMockDb();
    botsService = new BotsService(db);
    channelMessages = [];
    userEphemeralInbox = [];
    dmInbox = [];
    timeoutsByUser = new Map();
    reactionsDb = [];
    e2eLockedChannels = new Set(['conv_e2e_locked']);

    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    const publicJwk = await exportJWK(pair.publicKey);
    publicJwk.kid = 'e2e-key-1';
    publicJwk.use = 'sig';
    publicJwk.alg = 'RS256';
    jwksService.setLocalJwks({ keys: [publicJwk] });

    const bridge: PlatformBridge = {
      getConversationMeta: async (conversationId: string): Promise<ConversationMeta | null> => ({
        id: conversationId,
        kind: 'channel',
        name: 'general',
        spaceId: 'space_e2e_main',
        channelId: `ch_${conversationId}`,
        memberIds: ['user_alice', 'user_bob'],
        encryptionLocked: e2eLockedChannels.has(conversationId),
      }),
      sendBotMessage: async (conversationId: string, payload: BotMessagePayload) => {
        const msg: RecordedChannelMessage = {
          id: `msg_${channelMessages.length + userEphemeralInbox.length + 1}`,
          conversationId,
          senderId: payload.senderId,
          content: payload.content ?? '',
          replyToId: payload.replyToId ?? null,
          cards: payload.cards,
          panels: payload.panels,
          ephemeral: Boolean(payload.ephemeral),
          targetUserId: payload.targetUserId,
          isBot: true,
        };
        if (payload.ephemeral && payload.targetUserId) {
          userEphemeralInbox.push(msg);
        } else {
          channelMessages.push(msg);
        }
        return {
          ...msg,
          channelId: conversationId,
          body: msg.content,
        };
      },
      editBotMessage: async (conversationId, msgId, payload) => ({
        id: msgId,
        conversationId,
        senderId: payload.senderId,
        body: payload.content ?? '',
        isBot: true,
      }),
      deleteMessage: async () => {},
      triggerTyping: async () => {},
      addBotReaction: async (conversationId, messageId, emoji, botId) => {
        reactionsDb.push({ conversationId, messageId, emoji, userId: botId });
      },
      removeBotReaction: async (conversationId, messageId, emoji, botId) => {
        reactionsDb = reactionsDb.filter(
          (r) =>
            !(
              r.conversationId === conversationId &&
              r.messageId === messageId &&
              r.emoji === emoji &&
              r.userId === botId
            )
        );
      },
      sendBotDirectMessage: async (userId, payload) => {
        const dmConvId = `dm_${payload.senderId}_${userId}`;
        const msg: RecordedChannelMessage = {
          id: `msg_${channelMessages.length + userEphemeralInbox.length + dmInbox.length + 1}`,
          conversationId: dmConvId,
          senderId: payload.senderId,
          content: payload.content ?? '',
          replyToId: payload.replyToId ?? null,
          cards: payload.cards,
          panels: payload.panels,
          ephemeral: false,
          targetUserId: userId,
          isBot: true,
        };
        dmInbox.push(msg);
        channelMessages.push(msg);
        return {
          conversationId: dmConvId,
          message: { ...msg, channelId: dmConvId, body: msg.content },
        };
      },
      checkUserSharesSpace: async (userId) => userId === 'user_alice' || userId === 'user_bob',
      getUserDmPolicy: async (userId) => (userId === 'user_open_dm' ? 'everyone' : 'known'),
      getUserProfile: async (userId) => ({
        id: userId,
        userId,
        username: `user_${userId}`,
        name: `User ${userId}`,
        isBot: false,
        messageRequestPolicy: userId === 'user_open_dm' ? 'everyone' : 'known',
      }),
      createBotThread: async (conversationId, parentMessageId, payload) => ({
        threadConversationId: `thread_${parentMessageId}`,
        parentConversationId: conversationId,
        parentMessageId,
        title: payload.name,
        autoArchiveMinutes: payload.autoArchive ?? 1440,
      }),
      addMemberRole: async (_spaceId, userId, roleId) => ({
        userId,
        roles: [roleId],
      }),
      removeMemberRole: async (_spaceId, userId) => ({
        userId,
        roles: [],
      }),
      banMember: async () => {},
      unbanMember: async () => {},
      kickMember: async () => {},
      timeoutMember: async (_spaceId, userId, _actorId, until) => {
        timeoutsByUser.set(userId, until);
        return {
          userId,
          timeoutUntil: until,
        };
      },
      openBotModal: async () => {},
      installBotInSpace: async (p) => ({
        spaceId: p.spaceId,
        botId: p.botId,
        encryptionEnabled: false,
        installed: true,
      }),
      mintUserAppAccessToken: async () => 'stub_user_app_jwt',
      createUserAppPost: async (p) => ({ id: 'post_1', ...p }),
      createUserAppComment: async (p) => ({ id: 'comment_1', ...p }),
      getUserUnreadNotifications: async () => ({
        notifications: [],
        unreadCount: 0,
        hasMore: false,
        nextCursor: null,
      }),
      sendUserAppMessage: async (id, p) => ({ id: 'msg_ua_1', conversationId: id, ...p }),
    };

    const gatewayHub = new BotGatewayHub({
      db,
      botsService,
      bridge,
      wsRateLimiter: new BotTokenBucketLimiter({ capacity: 120, windowMs: 60_000 }),
    });
    eventDispatcher = new BotEventDispatcher({ db, hub: gatewayHub });

    app = await buildApp({
      db,
      botsService,
      bridge,
      rateLimiter: new BotTokenBucketLimiter({ capacity: 50, windowMs: 1000 }),
      gatewayHub,
      eventDispatcher,
    });
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterEach(async () => {
    if (sdkAgent) {
      sdkAgent.destroy();
      sdkAgent = null;
    }
    if (webhookServer) {
      await new Promise<void>((resolve) => webhookServer!.close(() => resolve()));
      webhookServer = null;
    }
    if (app) {
      await app.close();
      app = null;
    }
  });

  async function signUserJwt(userId: string): Promise<string> {
    return new SignJWT({ sub: userId, role: 'user' })
      .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key-1' })
      .setIssuer('nebron-auth')
      .setAudience('core')
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  async function provisionInstalledBot(permissionsBigInt: bigint) {
    const { bot, token, clientSecret } = await botsService.createBot({
      ownerId: 'user_alice',
      name: 'NebronE2EBot',
      description: 'End-to-end verified bot',
      flags:
        GatewayIntentBits.GUILDS |
        GatewayIntentBits.GUILD_MESSAGES |
        GatewayIntentBits.MESSAGE_CONTENT |
        GatewayIntentBits.INTERACTIONS,
    });

    await botsService.installBot({
      botId: bot.id,
      targetId: 'space_e2e_main',
      targetType: 'space',
      permissions: serializePermissions(permissionsBigInt),
      installedBy: 'user_alice',
    });

    return { bot, token, clientSecret };
  }

  it('1-4. SDK Connect (READY), Message Reply, Slash Command (/hello), and Button Click Collector', async () => {
    const { bot, token } = await provisionInstalledBot(
      PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES
    );
    const aliceJwt = await signUserJwt('user_alice');

    // Register /hello command
    const regCmd = await app!.inject({
      method: 'PUT',
      url: `/bots/${bot.id}/commands`,
      headers: { Authorization: `Bearer ${aliceJwt}` },
      payload: {
        name: 'hello',
        description: 'Greet the interacting user',
        options: [{ name: 'target', description: 'Optional name', type: 'string', required: false }],
      },
    });
    expect(regCmd.statusCode).toBe(200);

    // 1. SDK Connect & verify READY payload
    sdkAgent = new Agent({
      scopes: [Scopes.Spaces, Scopes.Messages, Scopes.MessageContent, Scopes.Actions],
      baseUrl,
    });

    let readyPayload: any = null;
    sdkAgent.onReady((payload) => {
      readyPayload = payload;
    });

    const buttonCollectedPromise = new Promise<string>((resolve) => {
      sdkAgent!.onMessage(async (msg) => {
        if (msg.encrypted) return;
        if (msg.content === '!ping') {
          await msg.reply('Pong!');
        }
        if (msg.content === '!confirm') {
          const prompt = await msg.reply({
            content: 'Click Confirm below',
            cards: [new CardBuilder().setTitle('Confirm Action').setColor('#10b981')],
            panels: [
              new PanelBuilder().addClickable(
                new ClickableBuilder()
                  .setId('confirm_yes')
                  .setLabel('Confirm')
                  .setStyle('Primary')
              ),
            ],
          });

          const click = await prompt.awaitAction({
            filter: (i) => i.customId === 'confirm_yes' && i.userId === 'user_alice',
            time: 5000,
          });
          await click.reply({ content: 'Button confirmed!', ephemeral: true });
          resolve(click.customId || '');
        }
      });
    });

    const slashHandledPromise = new Promise<string>((resolve) => {
      sdkAgent!.onAction(async (action) => {
        if (action.isTrigger() && action.triggerName === 'hello') {
          const target = action.getOption<string>('target') || 'Developer';
          await action.reply({ content: `Hello, ${target}!`, ephemeral: true });
          resolve(`Hello, ${target}!`);
        }
      });
    });

    await sdkAgent.login(token);
    expect(readyPayload).toBeTruthy();
    expect(readyPayload.bot.id).toBe(bot.id);
    expect(readyPayload.bot.isBot).toBe(true);
    expect(readyPayload.spaces).toHaveLength(1);
    expect(readyPayload.spaces[0].id).toBe('space_e2e_main');

    // 2. Message Reply: User sends "!ping" -> Bot replies "Pong!" -> User sees reply in channel
    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'u_msg_1',
      conversationId: 'conv_plain_1',
      spaceId: 'space_e2e_main',
      senderId: 'user_alice',
      bodyPreview: '!ping',
      encrypted: false,
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(channelMessages.some((m) => m.content === 'Pong!' && m.isBot)).toBe(true);

    // 3. Slash Command: User types /hello -> Bot responds ephemerally
    const cmdTrigRes = await app!.inject({
      method: 'POST',
      url: '/bot-gateway/interactions',
      headers: { Authorization: `Bearer ${aliceJwt}` },
      payload: {
        type: 'command',
        botId: bot.id,
        conversationId: 'conv_plain_1',
        commandName: 'hello',
        options: { target: 'Nebron' },
      },
    });
    expect(cmdTrigRes.statusCode).toBe(201);
    expect(await slashHandledPromise).toBe('Hello, Nebron!');
    expect(
      userEphemeralInbox.some(
        (m) => m.content === 'Hello, Nebron!' && m.ephemeral && m.targetUserId === 'user_alice'
      )
    ).toBe(true);
    expect(channelMessages.some((m) => m.content === 'Hello, Nebron!')).toBe(false);

    // 4. Button Click: Bot sends button -> User clicks -> Collector resolves & replies ephemerally
    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'u_msg_2',
      conversationId: 'conv_plain_1',
      spaceId: 'space_e2e_main',
      senderId: 'user_alice',
      bodyPreview: '!confirm',
      encrypted: false,
    });
    await new Promise((r) => setTimeout(r, 80));

    const promptMsg = channelMessages.find((m) => m.content === 'Click Confirm below');
    expect(promptMsg).toBeTruthy();
    expect(promptMsg!.cards?.[0]?.title).toBe('Confirm Action');
    expect((promptMsg!.panels?.[0] as any)?.type).toBe('panel');
    expect((promptMsg!.panels?.[0] as any)?.components?.[0]?.type).toBe('clickable');
    expect((promptMsg!.panels?.[0] as any)?.components?.[0]?.id).toBe('confirm_yes');

    const btnClickRes = await app!.inject({
      method: 'POST',
      url: '/bot-gateway/interactions',
      headers: { Authorization: `Bearer ${aliceJwt}` },
      payload: {
        type: 'clickable',
        botId: bot.id,
        conversationId: 'conv_plain_1',
        messageId: promptMsg!.id,
        id: 'confirm_yes',
      },
    });
    expect(btnClickRes.statusCode).toBe(201);
    expect(await buttonCollectedPromise).toBe('confirm_yes');
    expect(
      userEphemeralInbox.some(
        (m) => m.content === 'Button confirmed!' && m.ephemeral && m.targetUserId === 'user_alice'
      )
    ).toBe(true);
  });

  it('5-6. Enforces Permissions (403 without MANAGE_MESSAGES) and Rate Limits (100 req/s -> 429 + Retry-After)', async () => {
    const { token } = await provisionInstalledBot(PermissionBits.SEND_MESSAGES);

    // 5. Bot without MANAGE_MESSAGES attempts DELETE -> 403 Forbidden
    const delRes = await app!.inject({
      method: 'DELETE',
      url: '/channels/conv_plain_1/messages/msg_any',
      headers: { Authorization: `Bot ${token}` },
    });
    expect(delRes.statusCode).toBe(403);
    expect(delRes.json().error.code).toBe('missing_permissions');

    // 6. Rate Limit: Send 100 requests in rapid burst within 1s (capacity 50) -> verify 429 + Retry-After
    const responses = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        app!.inject({
          method: 'POST',
          url: '/channels/conv_plain_1/messages',
          headers: { Authorization: `Bot ${token}` },
          payload: { content: `Burst ${i}` },
        })
      )
    );

    const okCount = responses.filter((r) => r.statusCode === 201).length;
    const rateLimited = responses.filter((r) => r.statusCode === 429);

    expect(okCount).toBeGreaterThanOrEqual(50);
    expect(okCount).toBeLessThanOrEqual(55);
    expect(rateLimited.length).toBe(100 - okCount);
    expect(rateLimited.length).toBeGreaterThanOrEqual(45);
    expect(rateLimited[0].headers['retry-after']).toBeTruthy();
    expect(rateLimited[0].headers['x-ratelimit-limit']).toBe('50');
    expect(rateLimited[0].headers['x-ratelimit-remaining']).toBe('0');
  });

  it('7. E2E Encryption Rule: Bot receives [Encrypted] metadata only and cannot send into encrypted channel', async () => {
    const { token } = await provisionInstalledBot(PermissionBits.ADMINISTRATOR);

    sdkAgent = new Agent({
      scopes: [Scopes.Spaces, Scopes.Messages, Scopes.MessageContent],
      baseUrl,
    });

    const receivedEncrypted = new Promise<{ content: string | null; encrypted: boolean; metadataOnly: boolean }>(
      (resolve) => {
        sdkAgent!.onMessage((msg) => {
          resolve({
            content: msg.content,
            encrypted: msg.encrypted,
            metadataOnly: msg.metadataOnly,
          });
        });
      }
    );

    await sdkAgent.login(token);

    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'msg_e2e_99',
      conversationId: 'conv_e2e_locked',
      spaceId: 'space_e2e_main',
      senderId: 'user_alice',
      bodyPreview: 'AES_GCM_SECRET_CIPHERTEXT_BLOB',
      encrypted: true,
    });

    const observed = await receivedEncrypted;
    expect(observed.encrypted).toBe(true);
    expect(observed.metadataOnly).toBe(true);
    expect(observed.content).toBe('[Encrypted]');
    expect(observed.content).not.toContain('AES_GCM_SECRET_CIPHERTEXT_BLOB');

    // Bot attempting to send into encrypted channel gets 403 channel_encrypted
    const sendAttempt = await app!.inject({
      method: 'POST',
      url: '/channels/conv_e2e_locked/messages',
      headers: { Authorization: `Bot ${token}` },
      payload: { content: 'Injecting plaintext' },
    });
    expect(sendAttempt.statusCode).toBe(403);
    expect(sendAttempt.json().error.code).toBe('channel_encrypted');
  });

  it('8. Webhook Fallback: Close WS -> send message -> Webhook endpoint receives event with HMAC signature', async () => {
    const receivedWebhooks: Array<{ headers: http.IncomingHttpHeaders; body: any; raw: string }> = [];
    webhookServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        receivedWebhooks.push({
          headers: req.headers,
          body: JSON.parse(raw),
          raw,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => {
      webhookServer!.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (webhookServer.address() as { port: number }).port;
    const webhookUrl = `http://127.0.0.1:${port}/bot-events`;
    const webhookSecret = 'wh_e2e_signing_secret';

    const { token } = await provisionInstalledBot(PermissionBits.SEND_MESSAGES);

    // Connect SDK Agent, register webhook, then close WS
    sdkAgent = new Agent({
      scopes: [Scopes.Spaces, Scopes.Messages, Scopes.MessageContent],
      baseUrl,
    });
    await sdkAgent.login(token);
    await sdkAgent.triggers.setWebhook(webhookUrl, webhookSecret);
    sdkAgent.destroy();
    sdkAgent = null;
    await new Promise((r) => setTimeout(r, 60));

    // User sends message while WS is closed -> Webhook receives MESSAGE_CREATE
    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'u_msg_offline_1',
      conversationId: 'conv_plain_1',
      spaceId: 'space_e2e_main',
      senderId: 'user_bob',
      bodyPreview: 'Wake up bot via webhook',
      encrypted: false,
    });

    expect(receivedWebhooks).toHaveLength(1);
    expect(receivedWebhooks[0].headers['x-nebron-event']).toBe('MESSAGE_CREATE');
    expect(receivedWebhooks[0].body.t).toBe('MESSAGE_CREATE');
    expect(receivedWebhooks[0].body.d.content).toBe('Wake up bot via webhook');

    const expectedHmac = crypto
      .createHmac('sha256', webhookSecret)
      .update(receivedWebhooks[0].raw)
      .digest('hex');
    expect(receivedWebhooks[0].headers['x-nebron-signature-256']).toBe(`sha256=${expectedHmac}`);
  });

  it('9. Stage 2 Features: Context Menus (ACTION_TRIGGERED), Reactions, Threads, Presence (Op 3), and Voice PCM Stream', async () => {
    const { bot, token } = await provisionInstalledBot(
      PermissionBits.VIEW_CHANNEL |
        PermissionBits.SEND_MESSAGES |
        PermissionBits.ADD_REACTIONS |
        PermissionBits.CONNECT
    );
    await botsService.updateBot({
      botId: bot.id,
      actorUserId: 'user_alice',
      flags:
        GatewayIntentBits.GUILDS |
        GatewayIntentBits.GUILD_MESSAGES |
        GatewayIntentBits.MESSAGE_CONTENT |
        GatewayIntentBits.INTERACTIONS |
        GatewayIntentBits.VOICE_CONNECT,
    });

    const aliceJwt = await signUserJwt('user_alice');

    const regCtxRes = await app!.inject({
      method: 'PUT',
      url: `/bots/${bot.id}/commands`,
      headers: { Authorization: `Bearer ${aliceJwt}` },
      payload: {
        name: 'quote_message',
        description: 'Quote selected message',
        type: 'message_context',
      },
    });
    expect(regCtxRes.statusCode).toBe(200);
    expect(regCtxRes.json().command.type).toBe('message_context');

    const cmdsRes = await app!.inject({
      method: 'GET',
      url: '/channels/conv_plain_1/commands',
      headers: { Authorization: `Bearer ${aliceJwt}` },
    });
    expect(cmdsRes.statusCode).toBe(200);
    expect(cmdsRes.json().commands[0].type).toBe('message_context');

    sdkAgent = new Agent({
      scopes: [
        Scopes.Spaces,
        Scopes.Messages,
        Scopes.MessageContent,
        Scopes.Actions,
        Scopes.VoiceConnect,
      ],
      baseUrl,
    });

    const ctxHandled = new Promise<string | null>((resolve) => {
      sdkAgent!.onAction('quote_message', async (action) => {
        expect(action.isContextMenu()).toBe(true);
        await action.reply({ content: `Quoted ${action.targetMessageId}`, ephemeral: true });
        resolve(action.targetMessageId);
      });
    });

    await sdkAgent.login(token);

    sdkAgent.setPresence({ status: 'idle', activity: 'Watching the feed' });
    await new Promise((r) => setTimeout(r, 60));

    const presRes = await app!.inject({
      method: 'GET',
      url: `/bots/presence?botIds=${bot.id}`,
    });
    expect(presRes.statusCode).toBe(200);
    expect(presRes.json().presences[bot.id].status).toBe('idle');
    expect(presRes.json().presences[bot.id].activity).toBe('Watching the feed');

    const ctxRes = await app!.inject({
      method: 'POST',
      url: '/bot-gateway/interactions',
      headers: { Authorization: `Bearer ${aliceJwt}` },
      payload: {
        type: 'context_message',
        botId: bot.id,
        conversationId: 'conv_plain_1',
        targetMessageId: 'msg_target_77',
        triggerName: 'quote_message',
      },
    });
    expect(ctxRes.statusCode).toBe(201);
    expect(await ctxHandled).toBe('msg_target_77');

    const msg = await sdkAgent.channels.send('conv_plain_1', 'Thread starter');
    await msg.react('+1');
    const thread = await msg.startThread({ name: 'New Thread', autoArchive: 1440 });
    expect(thread.title).toBe('New Thread');

    const voiceStream = await sdkAgent.voice.join('voice_ch_9');
    expect(voiceStream.sampleRate).toBe(48000);
    expect(voiceStream.channels).toBe(2);
    expect(typeof voiceStream.token).toBe('string');
    expect(voiceStream.token.split('.')).toHaveLength(3);
    await voiceStream.leave();
  });

  it('10. Stage 3 Full Chain: Agent connects -> sets Presence -> onMessage sends CardBuilder + ClickableBuilder -> user clicks -> Agent handles onAction', async () => {
    const { bot, token } = await provisionInstalledBot(
      PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES
    );
    const aliceJwt = await signUserJwt('user_alice');

    sdkAgent = new Agent({
      scopes: [Scopes.Spaces, Scopes.Messages, Scopes.MessageContent, Scopes.Actions],
      baseUrl,
    });

    const actionHandled = new Promise<string>((resolve) => {
      sdkAgent!.onAction('launch_btn', async (action) => {
        expect(action.isClickable()).toBe(true);
        await action.reply({ content: 'Launched via onAction!', ephemeral: true });
        resolve(action.clickableId || action.customId || '');
      });
    });

    sdkAgent.onMessage(async (msg) => {
      if (msg.encrypted || msg.content !== '!launch') return;
      const card = new CardBuilder()
        .setTitle('Mission Control')
        .setDescription('Press Launch to begin')
        .setColor('#10b981');
      const clickable = new ClickableBuilder()
        .setId('launch_btn')
        .setLabel('Launch')
        .setStyle('Primary');
      const panel = new PanelBuilder().addClickable(clickable);

      await msg.reply({
        content: 'Ready for takeoff',
        cards: [card],
        panels: [panel],
      });
    });

    await sdkAgent.login(token);
    sdkAgent.setPresence({ status: 'dnd', activity: 'Monitoring launches' });
    await new Promise((r) => setTimeout(r, 60));

    const presCheck = await app!.inject({
      method: 'GET',
      url: `/bots/presence?botIds=${bot.id}`,
    });
    expect(presCheck.statusCode).toBe(200);
    expect(presCheck.json().presences[bot.id].status).toBe('dnd');
    expect(presCheck.json().presences[bot.id].activity).toBe('Monitoring launches');

    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'u_launch_1',
      conversationId: 'conv_plain_1',
      spaceId: 'space_e2e_main',
      senderId: 'user_alice',
      bodyPreview: '!launch',
      encrypted: false,
    });
    await new Promise((r) => setTimeout(r, 80));

    const botCardMsg = channelMessages.find((m) => m.content === 'Ready for takeoff');
    expect(botCardMsg).toBeTruthy();
    expect(botCardMsg!.cards?.[0]?.title).toBe('Mission Control');
    expect((botCardMsg!.panels?.[0] as any)?.components?.[0]?.id).toBe('launch_btn');

    const clickRes = await app!.inject({
      method: 'POST',
      url: '/bot-gateway/interactions',
      headers: { Authorization: `Bearer ${aliceJwt}` },
      payload: {
        type: 'clickable',
        botId: bot.id,
        conversationId: 'conv_plain_1',
        messageId: botCardMsg!.id,
        id: 'launch_btn',
      },
    });
    expect(clickRes.statusCode).toBe(201);
    expect(await actionHandled).toBe('launch_btn');
    expect(
      userEphemeralInbox.some(
        (m) => m.content === 'Launched via onAction!' && m.ephemeral && m.targetUserId === 'user_alice'
      )
    ).toBe(true);
  });

  it('11. STAGE BOTS-ACT-1: Complete Lifecycle Event Coverage across Member, Moderation, Message, Reaction, Voice, and Channel events', async () => {
    const { bot, token } = await provisionInstalledBot(PermissionBits.ADMINISTRATOR);
    await botsService.updateBot({
      botId: bot.id,
      actorUserId: 'user_alice',
      flags:
        GatewayIntentBits.GUILDS |
        GatewayIntentBits.GUILD_MEMBERS |
        GatewayIntentBits.GUILD_MESSAGES |
        GatewayIntentBits.MESSAGE_CONTENT |
        GatewayIntentBits.GUILD_MESSAGE_REACTIONS |
        GatewayIntentBits.GUILD_VOICE_STATES,
    });

    sdkAgent = new Agent({
      scopes: [
        Scopes.Spaces,
        Scopes.Members,
        Scopes.Messages,
        Scopes.MessageContent,
        Scopes.Reactions,
        Scopes.VoiceStates,
      ],
      baseUrl,
    });

    const received: Record<string, any[]> = {
      memberJoin: [],
      memberLeave: [],
      memberUpdate: [],
      memberBan: [],
      memberTimeout: [],
      messageUpdate: [],
      messageDelete: [],
      reactionAdd: [],
      reactionRemove: [],
      voiceStateUpdate: [],
      channelCreate: [],
      channelDelete: [],
    };

    sdkAgent.on('memberJoin', (p) => received.memberJoin.push(p));
    sdkAgent.on('memberLeave', (p) => received.memberLeave.push(p));
    sdkAgent.on('memberUpdate', (p) => received.memberUpdate.push(p));
    sdkAgent.on('memberBan', (p) => received.memberBan.push(p));
    sdkAgent.on('memberTimeout', (p) => received.memberTimeout.push(p));
    sdkAgent.on('messageUpdate', (m) => received.messageUpdate.push(m));
    sdkAgent.on('messageDelete', (p) => received.messageDelete.push(p));
    sdkAgent.on('reactionAdd', (r, u) => received.reactionAdd.push({ r, u }));
    sdkAgent.on('reactionRemove', (r, u) => received.reactionRemove.push({ r, u }));
    sdkAgent.on('voiceStateUpdate', (oldS, newS) => received.voiceStateUpdate.push({ oldS, newS }));
    sdkAgent.on('channelCreate', (c) => received.channelCreate.push(c));
    sdkAgent.on('channelDelete', (c) => received.channelDelete.push(c));

    await sdkAgent.login(token);

    await eventDispatcher.handlePlatformEvent('spaces.member.added', {
      spaceId: 'space_e2e_main',
      userId: 'user_bob',
      addedBy: 'user_alice',
    });
    await eventDispatcher.handlePlatformEvent('spaces.member.updated', {
      spaceId: 'space_e2e_main',
      userId: 'user_bob',
      nickname: 'BobNick',
      roles: ['role_mod'],
      by: 'user_alice',
    });
    await eventDispatcher.handlePlatformEvent('spaces.member.timed_out', {
      spaceId: 'space_e2e_main',
      userId: 'user_bob',
      timeoutUntil: '2026-12-10T12:00:00.000Z',
      by: 'user_alice',
    });
    await eventDispatcher.handlePlatformEvent('spaces.member.banned', {
      spaceId: 'space_e2e_main',
      userId: 'user_bob',
      bannedBy: 'user_alice',
      reason: 'Rule violation',
    });
    await eventDispatcher.handlePlatformEvent('spaces.member.removed', {
      spaceId: 'space_e2e_main',
      userId: 'user_bob',
      removedBy: 'user_alice',
    });

    await eventDispatcher.handlePlatformEvent('chat.message.edited', {
      messageId: 'm_edit_1',
      conversationId: 'conv_plain_1',
      spaceId: 'space_e2e_main',
      senderId: 'user_alice',
      body: 'Updated hello',
      encrypted: false,
    });
    await eventDispatcher.handlePlatformEvent('chat.message.deleted', {
      messageId: 'm_edit_1',
      conversationId: 'conv_plain_1',
      spaceId: 'space_e2e_main',
      deletedBy: 'user_alice',
    });

    await eventDispatcher.handlePlatformEvent('chat.message.reaction.added', {
      conversationId: 'conv_plain_1',
      spaceId: 'space_e2e_main',
      messageId: 'm_react_1',
      emoji: '+1',
      userId: 'user_alice',
    });
    await eventDispatcher.handlePlatformEvent('chat.message.reaction.added', {
      conversationId: 'conv_e2e_locked',
      spaceId: 'space_e2e_main',
      messageId: 'm_react_e2e',
      emoji: 'secret_emoji',
      userId: 'user_alice',
      encrypted: true,
    });
    await eventDispatcher.handlePlatformEvent('chat.message.reaction.removed', {
      conversationId: 'conv_plain_1',
      spaceId: 'space_e2e_main',
      messageId: 'm_react_1',
      emoji: '+1',
      userId: 'user_alice',
    });

    await eventDispatcher.handlePlatformEvent('voice.spaces.participant_state_changed', {
      spaceId: 'space_e2e_main',
      channelId: 'vc_lobby',
      userId: 'user_alice',
      action: 'joined',
      muted: false,
      deafened: false,
    });
    await eventDispatcher.handlePlatformEvent('voice.spaces.participant_state_changed', {
      spaceId: 'space_e2e_main',
      channelId: 'vc_lobby',
      userId: 'user_alice',
      action: 'updated',
      muted: true,
      deafened: false,
    });

    await eventDispatcher.handlePlatformEvent('spaces.channel.created', {
      spaceId: 'space_e2e_main',
      channelId: 'ch_new_1',
      kind: 'text',
      name: 'announcements',
    });
    await eventDispatcher.handlePlatformEvent('spaces.channel.deleted', {
      spaceId: 'space_e2e_main',
      channelId: 'ch_new_1',
      by: 'user_alice',
    });

    await new Promise((r) => setTimeout(r, 120));

    expect(received.memberJoin).toHaveLength(1);
    expect(received.memberUpdate[0].nickname).toBe('BobNick');
    expect(received.memberTimeout[0].timeoutUntil).toBe('2026-12-10T12:00:00.000Z');
    expect(received.memberBan[0].reason).toBe('Rule violation');
    expect(received.memberLeave).toHaveLength(1);
    expect(received.messageUpdate[0].content).toBe('Updated hello');
    expect(received.messageDelete[0].messageId).toBe('m_edit_1');
    expect(received.reactionAdd).toHaveLength(2);
    expect(received.reactionAdd[0].r.emoji).toBe('+1');
    expect(received.reactionAdd[0].u.userId).toBe('user_alice');
    expect(received.reactionAdd[1].r.emoji).toBe('[Encrypted]');
    expect(received.reactionAdd[1].r.encrypted).toBe(true);
    expect(received.reactionRemove[0].r.emoji).toBe('+1');
    expect(received.voiceStateUpdate).toHaveLength(2);
    expect(received.voiceStateUpdate[0].oldS).toBeNull();
    expect(received.voiceStateUpdate[0].newS.muted).toBe(false);
    expect(received.voiceStateUpdate[1].oldS.muted).toBe(false);
    expect(received.voiceStateUpdate[1].newS.muted).toBe(true);
    expect(received.channelCreate[0].name).toBe('announcements');
    expect(received.channelDelete[0].channelId).toBe('ch_new_1');
  });

  it('12. STAGE BOTS-ACT-5 Moderation Test: Bot times out author in spaces-service and enforces BAN_MEMBERS permission', async () => {
    const { token } = await provisionInstalledBot(
      PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES | PermissionBits.MUTE_MEMBERS
    );
    sdkAgent = new Agent({
      scopes: [Scopes.Spaces, Scopes.Messages, Scopes.MessageContent],
      baseUrl,
    });

    const handled = new Promise<{ timeoutUntil: string | null; banRejectedStatus: number }>((resolve) => {
      sdkAgent!.on('message', async (msg) => {
        if (msg.authorId !== 'user_bob' || !msg.member) return;
        const res = await msg.member.timeout(60 * 60 * 1000, 'Automated 1h timeout');
        let banStatus = 0;
        try {
          await msg.member.ban('Should fail without BAN_MEMBERS');
        } catch (err: any) {
          banStatus = err?.status ?? err?.statusCode ?? 0;
        }
        resolve({
          timeoutUntil: String((res.member as any)?.timeoutUntil ?? null),
          banRejectedStatus: banStatus,
        });
      });
    });

    await sdkAgent.login(token);
    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'msg_spam_bob',
      conversationId: 'conv_plain_1',
      spaceId: 'space_e2e_main',
      senderId: 'user_bob',
      bodyPreview: 'spam spam spam',
      encrypted: false,
    });

    const outcome = await handled;
    expect(outcome.banRejectedStatus).toBe(403);
    expect(timeoutsByUser.get('user_bob')).toBeTruthy();
    expect(new Date(timeoutsByUser.get('user_bob')!).getTime()).toBeGreaterThan(Date.now());
  });

  it('13. STAGE BOTS-ACT-5 DM Test: User messages bot in Space -> Bot replies inline in Space -> Bot sends private DM', async () => {
    const { token } = await provisionInstalledBot(
      PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES
    );
    sdkAgent = new Agent({
      scopes: [Scopes.Spaces, Scopes.Messages, Scopes.MessageContent, Scopes.DirectMessages],
      baseUrl,
    });

    const done = new Promise<void>((resolve) => {
      sdkAgent!.on('message', async (msg) => {
        if (msg.content !== '!verify' || !msg.authorId) return;
        await msg.reply('Check your DMs for your code.');
        const user = await sdkAgent!.users.fetch(msg.authorId);
        await user.send('Here is your private verification code: 1234');
        resolve();
      });
    });

    await sdkAgent.login(token);
    await eventDispatcher.handlePlatformEvent('chat.message.created', {
      messageId: 'msg_user_verify_1',
      conversationId: 'conv_plain_1',
      spaceId: 'space_e2e_main',
      senderId: 'user_alice',
      bodyPreview: '!verify',
      encrypted: false,
    });

    await done;

    const spaceReply = channelMessages.find(
      (m) => m.conversationId === 'conv_plain_1' && m.content === 'Check your DMs for your code.'
    );
    expect(spaceReply).toBeTruthy();
    expect(spaceReply!.replyToId).toBe('msg_user_verify_1');

    const privateDm = dmInbox.find(
      (m) =>
        m.targetUserId === 'user_alice' &&
        m.content === 'Here is your private verification code: 1234'
    );
    expect(privateDm).toBeTruthy();
  });

  it('14. STAGE BOTS-ACT-5 Reaction Test: Bot reacts & unreacts to message with DB/WS sync', async () => {
    const { bot, token } = await provisionInstalledBot(
      PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES | PermissionBits.ADD_REACTIONS
    );
    await botsService.updateBot({
      botId: bot.id,
      actorUserId: 'user_alice',
      flags:
        GatewayIntentBits.GUILDS |
        GatewayIntentBits.GUILD_MESSAGES |
        GatewayIntentBits.MESSAGE_CONTENT |
        GatewayIntentBits.GUILD_MESSAGE_REACTIONS,
    });

    // Observer bot in the same Space verifies WS sync of Bot A's reaction DB writes
    const observer = await botsService.createBot({
      ownerId: 'user_alice',
      name: 'ObserverBot',
      flags: GatewayIntentBits.GUILDS | GatewayIntentBits.GUILD_MESSAGE_REACTIONS,
    });
    await botsService.installBot({
      botId: observer.bot.id,
      targetId: 'space_e2e_main',
      targetType: 'space',
      permissions: serializePermissions(PermissionBits.VIEW_CHANNEL),
      installedBy: 'user_alice',
    });

    sdkAgent = new Agent({
      scopes: [Scopes.Spaces, Scopes.Messages, Scopes.MessageContent, Scopes.Reactions],
      baseUrl,
    });
    const observerAgent = new Agent({
      scopes: [Scopes.Spaces, Scopes.Reactions],
      baseUrl,
    });

    const wsReactions: Array<{ type: string; emoji: string; userId: string }> = [];
    observerAgent.on('reactionAdd', (r, u) =>
      wsReactions.push({ type: 'add', emoji: r.emoji, userId: u.userId })
    );
    observerAgent.on('reactionRemove', (r, u) =>
      wsReactions.push({ type: 'remove', emoji: r.emoji, userId: u.userId })
    );

    const reacted = new Promise<void>((resolve) => {
      sdkAgent!.on('message', async (msg) => {
        if (msg.id !== 'msg_react_target') return;
        await msg.react('+1');
        resolve();
      });
    });

    try {
      await Promise.all([sdkAgent.login(token), observerAgent.login(observer.token)]);
      await eventDispatcher.handlePlatformEvent('chat.message.created', {
        messageId: 'msg_react_target',
        conversationId: 'conv_plain_1',
        spaceId: 'space_e2e_main',
        senderId: 'user_alice',
        bodyPreview: 'Upvote me',
        encrypted: false,
      });
      await reacted;

      expect(
        reactionsDb.some(
          (r) => r.messageId === 'msg_react_target' && r.emoji === '+1' && r.userId === bot.id
        )
      ).toBe(true);

      await eventDispatcher.handlePlatformEvent('chat.message.reaction.added', {
        conversationId: 'conv_plain_1',
        spaceId: 'space_e2e_main',
        messageId: 'msg_react_target',
        emoji: '+1',
        userId: bot.id,
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(wsReactions).toContainEqual({ type: 'add', emoji: '+1', userId: bot.id });

      const { Message } = await import('../../../nebron-bot-sdk/dist/index.js');
      const msgRef = new Message(sdkAgent, { id: 'msg_react_target', channelId: 'conv_plain_1' });
      await msgRef.unreact('+1');
      expect(
        reactionsDb.some(
          (r) => r.messageId === 'msg_react_target' && r.emoji === '+1' && r.userId === bot.id
        )
      ).toBe(false);

      await eventDispatcher.handlePlatformEvent('chat.message.reaction.removed', {
        conversationId: 'conv_plain_1',
        spaceId: 'space_e2e_main',
        messageId: 'msg_react_target',
        emoji: '+1',
        userId: bot.id,
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(wsReactions).toContainEqual({ type: 'remove', emoji: '+1', userId: bot.id });
    } finally {
      observerAgent.destroy();
    }
  });

  it('15. STAGE BOTS-ACT-5 Voice Test: Bot joins VC via Op 4/5, speaks TTS with SPEAK perm, and leaves VC', async () => {
    const { bot, token } = await provisionInstalledBot(
      PermissionBits.VIEW_CHANNEL | PermissionBits.CONNECT | PermissionBits.SPEAK
    );
    await botsService.updateBot({
      botId: bot.id,
      actorUserId: 'user_alice',
      flags: GatewayIntentBits.GUILDS | GatewayIntentBits.VOICE_CONNECT,
    });

    sdkAgent = new Agent({
      scopes: [Scopes.Spaces, Scopes.VoiceConnect],
      baseUrl,
    });
    await sdkAgent.login(token);

    const connection = await sdkAgent.voice.join('vc_stage5_lobby');
    expect(connection.roomName).toBe('space-voice-vc_stage5_lobby');
    expect(connection.canSpeak).toBe(true);
    expect(connection.token.split('.')).toHaveLength(3);

    const tts = await connection.speak('Hello, I am a Nebron bot.');
    expect(tts.framesSent).toBeGreaterThan(0);
    expect(tts.bytesSent).toBeGreaterThan(0);
    expect(connection.bytesSent).toBe(tts.bytesSent);

    await connection.leave();
    expect(connection.connected).toBe(false);
  });
});
