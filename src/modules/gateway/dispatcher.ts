import os from 'node:os';
import { ObjectId, type Db } from 'mongodb';
import type { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import {
  getBotInstallsCollection,
  getBotsCollection,
  getDb,
  type BotDocument,
} from '../../plugins/mongo.js';
import type { BotGatewayHub } from './hub.js';
import {
  buildBotMessageEventData,
  GatewayIntentBits,
  hasIntent,
  type GatewayEventName,
} from './protocol.js';

export interface ParsedPlatformEvent {
  id: string;
  type: string;
  data: Record<string, any>;
}

export class BotEventDispatcher {
  private readonly customDb?: Db;
  private readonly hub: BotGatewayHub;

  constructor(options: { db?: Db; hub: BotGatewayHub }) {
    this.customDb = options.db;
    this.hub = options.hub;
  }

  private resolveDb(): Db {
    return this.customDb ?? getDb();
  }

  private async findTargetBotsForSpace(spaceId: string): Promise<BotDocument[]> {
    const installs = await getBotInstallsCollection(this.resolveDb())
      .find({ targetId: spaceId, targetType: 'space' })
      .toArray();
    return this.loadBotsByIds(installs.map((i) => i.botId));
  }

  private async findTargetBotsForUsers(userIds: string[]): Promise<BotDocument[]> {
    const cleanIds = Array.from(new Set(userIds.filter(Boolean)));
    if (cleanIds.length === 0) return [];
    const installs = await getBotInstallsCollection(this.resolveDb())
      .find({ targetId: { $in: cleanIds }, targetType: 'user' })
      .toArray();
    return this.loadBotsByIds(installs.map((i) => i.botId));
  }

  private async loadBotsByIds(rawIds: string[]): Promise<BotDocument[]> {
    const uniqueObjectIds = Array.from(new Set(rawIds))
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));
    if (uniqueObjectIds.length === 0) return [];
    return getBotsCollection(this.resolveDb())
      .find({ _id: { $in: uniqueObjectIds } })
      .toArray();
  }

  public async handlePlatformEvent(
    eventType: string,
    payload: Record<string, any>
  ): Promise<number> {
    let dispatched = 0;

    switch (eventType) {
      case 'chat.message.created':
      case 'chat.message.edited': {
        const gatewayEvent: GatewayEventName =
          eventType === 'chat.message.created' ? 'MESSAGE_CREATE' : 'MESSAGE_UPDATE';
        const spaceId = typeof payload.spaceId === 'string' && payload.spaceId ? payload.spaceId : null;
        const encrypted = Boolean(payload.encrypted);
        const senderId = typeof payload.senderId === 'string' ? payload.senderId : null;
        const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
        const conversationId =
          typeof payload.conversationId === 'string' ? payload.conversationId : '';

        if (!messageId || !conversationId) return 0;

        const bots = spaceId
          ? await this.findTargetBotsForSpace(spaceId)
          : await this.findTargetBotsForUsers(
              Array.isArray(payload.recipientIds) ? payload.recipientIds : []
            );

        const requiredIntent = spaceId
          ? GatewayIntentBits.GUILD_MESSAGES
          : GatewayIntentBits.DIRECT_MESSAGES;

        for (const bot of bots) {
          const botId = bot._id!.toString();
          if (senderId && senderId === botId) continue;
          if (!hasIntent(bot.flags ?? 0, requiredIntent)) continue;

          const rawContent =
            eventType === 'chat.message.created'
              ? (typeof payload.bodyPreview === 'string' ? payload.bodyPreview : payload.body ?? '')
              : (typeof payload.body === 'string' ? payload.body : '');

          const eventData = buildBotMessageEventData({
            messageId,
            conversationId,
            spaceId,
            channelId: typeof payload.channelId === 'string' ? payload.channelId : null,
            senderId,
            rawContent,
            encrypted,
            botFlags: bot.flags ?? 0,
            at: payload.editedAt ?? payload.at,
          });

          const outcome = await this.hub.dispatchToBot({
            botId,
            event: gatewayEvent,
            spaceId,
            data: eventData,
            botDoc: bot,
          });
          if (outcome === 'ws' || outcome === 'webhook') {
            dispatched += 1;
          }
        }
        break;
      }

      case 'chat.message.deleted': {
        const spaceId = typeof payload.spaceId === 'string' && payload.spaceId ? payload.spaceId : null;
        const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
        const conversationId =
          typeof payload.conversationId === 'string' ? payload.conversationId : '';
        if (!messageId || !conversationId) return 0;

        const bots = spaceId
          ? await this.findTargetBotsForSpace(spaceId)
          : await this.findTargetBotsForUsers(
              Array.isArray(payload.recipientIds) ? payload.recipientIds : []
            );

        const requiredIntent = spaceId
          ? GatewayIntentBits.GUILD_MESSAGES
          : GatewayIntentBits.DIRECT_MESSAGES;

        for (const bot of bots) {
          const botId = bot._id!.toString();
          if (!hasIntent(bot.flags ?? 0, requiredIntent)) continue;

          const outcome = await this.hub.dispatchToBot({
            botId,
            event: 'MESSAGE_DELETE',
            spaceId,
            data: {
              id: messageId,
              messageId,
              channelId: conversationId,
              conversationId,
              spaceId,
              guildId: spaceId,
              deletedBy: payload.deletedBy ?? null,
              at: payload.at ?? new Date().toISOString(),
            },
            botDoc: bot,
          });
          if (outcome === 'ws' || outcome === 'webhook') {
            dispatched += 1;
          }
        }
        break;
      }

      case 'spaces.member.added':
      case 'spaces.member.removed': {
        const gatewayEvent: GatewayEventName =
          eventType === 'spaces.member.added' ? 'GUILD_MEMBER_ADD' : 'GUILD_MEMBER_REMOVE';
        const spaceId = typeof payload.spaceId === 'string' ? payload.spaceId : '';
        const userId = typeof payload.userId === 'string' ? payload.userId : '';
        if (!spaceId || !userId) return 0;

        const bots = await this.findTargetBotsForSpace(spaceId);
        for (const bot of bots) {
          const botId = bot._id!.toString();
          if (!hasIntent(bot.flags ?? 0, GatewayIntentBits.GUILD_MEMBERS)) continue;

          const outcome = await this.hub.dispatchToBot({
            botId,
            event: gatewayEvent,
            spaceId,
            data: {
              guildId: spaceId,
              spaceId,
              userId,
              actorId: payload.addedBy ?? payload.removedBy ?? null,
              at: payload.at ?? new Date().toISOString(),
            },
            botDoc: bot,
          });
          if (outcome === 'ws' || outcome === 'webhook') {
            dispatched += 1;
          }
        }
        break;
      }

      case 'bot.interaction.created': {
        const botId = typeof payload.botId === 'string' ? payload.botId : '';
        if (!botId || !ObjectId.isValid(botId)) return 0;

        const bot = await getBotsCollection(this.resolveDb()).findOne({
          _id: new ObjectId(botId),
        });
        if (!bot) return 0;

        const spaceId = typeof payload.spaceId === 'string' && payload.spaceId ? payload.spaceId : null;
        const actionType = typeof payload.type === 'string' ? payload.type : '';
        const isContextAction =
          actionType === 'context_message' ||
          actionType === 'context_user' ||
          actionType === 'message_context' ||
          actionType === 'user_context';
        const outcome = await this.hub.dispatchToBot({
          botId,
          event: isContextAction ? 'ACTION_TRIGGERED' : 'INTERACTION_CREATE',
          spaceId,
          data: payload,
          botDoc: bot,
        });
        if (outcome === 'ws' || outcome === 'webhook') {
          dispatched += 1;
        }
        break;
      }

      default:
        break;
    }

    return dispatched;
  }
}

export class BotEventsConsumer {
  private readonly redis: Redis;
  private readonly dispatcher: BotEventDispatcher;
  private readonly streamName: string;
  private readonly groupName: string;
  private readonly consumerName: string;
  private readonly dlqStream: string;
  private isRunning = false;
  private loopPromise: Promise<void> | null = null;
  private readonly retryCounts = new Map<string, number>();

  constructor(options: {
    redis: Redis;
    dispatcher: BotEventDispatcher;
    streamName?: string;
    groupName?: string;
    consumerName?: string;
  }) {
    this.redis = options.redis;
    this.dispatcher = options.dispatcher;
    this.streamName = options.streamName ?? env.EVENTS_STREAM;
    this.groupName = options.groupName ?? env.CONSUMER_GROUP;
    this.consumerName = options.consumerName ?? `bot-gateway-${os.hostname()}-${process.pid}`;
    this.dlqStream = `${this.streamName}.dlq:${this.groupName}`;
  }

  public async ensureGroup(): Promise<void> {
    try {
      await (this.redis as any).xgroup(
        'CREATE',
        this.streamName,
        this.groupName,
        '$',
        'MKSTREAM'
      );
    } catch (err: any) {
      if (!String(err?.message || '').includes('BUSYGROUP')) {
        throw err;
      }
    }
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    await this.ensureGroup();
    this.isRunning = true;
    this.loopPromise = this.consumeLoop();
  }

  public async stop(): Promise<void> {
    this.isRunning = false;
    if (this.loopPromise) {
      await this.loopPromise.catch(() => {});
      this.loopPromise = null;
    }
  }

  public parseMessage(messageId: string, rawFields: string[]): ParsedPlatformEvent {
    const fields: Record<string, string> = {};
    for (let i = 0; i < rawFields.length; i += 2) {
      fields[rawFields[i]] = rawFields[i + 1];
    }

    if (fields.event) {
      try {
        const parsed = JSON.parse(fields.event);
        return {
          id: messageId,
          type: parsed.type || fields.type || 'unknown',
          data: parsed.payload || parsed.data || parsed,
        };
      } catch {
        // fall through
      }
    }

    if (fields.payload) {
      try {
        const parsed = JSON.parse(fields.payload);
        return {
          id: messageId,
          type: fields.type || parsed.type || 'unknown',
          data: parsed.payload || parsed.data || parsed,
        };
      } catch {
        // fall through
      }
    }

    return {
      id: messageId,
      type: fields.type || 'unknown',
      data: fields,
    };
  }

  private async consumeLoop(): Promise<void> {
    while (this.isRunning) {
      try {
        const response = (await (this.redis as any).xreadgroup(
          'GROUP',
          this.groupName,
          this.consumerName,
          'BLOCK',
          2000,
          'COUNT',
          25,
          'STREAMS',
          this.streamName,
          '>'
        )) as [string, [string, string[]][]][] | null;

        if (!response || response.length === 0) continue;

        for (const [, messages] of response) {
          for (const [messageId, rawFields] of messages) {
            const event = this.parseMessage(messageId, rawFields);
            try {
              await this.dispatcher.handlePlatformEvent(event.type, event.data);
              await this.redis.xack(this.streamName, this.groupName, messageId);
              this.retryCounts.delete(messageId);
            } catch (err: any) {
              const retries = (this.retryCounts.get(messageId) ?? 0) + 1;
              this.retryCounts.set(messageId, retries);
              if (retries >= 3) {
                await this.redis.xadd(
                  this.dlqStream,
                  '*',
                  'type',
                  event.type,
                  'payload',
                  JSON.stringify(event.data),
                  'error',
                  String(err?.message ?? 'unknown')
                );
                await this.redis.xack(this.streamName, this.groupName, messageId);
                this.retryCounts.delete(messageId);
              }
            }
          }
        }
      } catch (err: any) {
        if (!this.isRunning) break;
        console.warn('[BotEventsConsumer] Loop error:', err?.message);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
}
