import crypto from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import { URL } from 'node:url';
import type { Db } from 'mongodb';
import { WebSocket, WebSocketServer } from 'ws';
import { hasPermission, PermissionBits } from '@nebron/permissions';
import { env } from '../../config/env.js';
import type { AuthBot } from '../../plugins/jwt.js';
import {
  getBotInstallsCollection,
  getBotsCollection,
  getDb,
  type BotDocument,
} from '../../plugins/mongo.js';
import { BotTokenBucketLimiter } from '../../plugins/rate-limit.js';
import { BotsService, defaultBotsService } from '../bots/service.js';
import { defaultPlatformBridge, type PlatformBridge } from '../bridges/platform-bridge.js';
import { assertChannelPermission, assertSpacePermission } from '../permissions/guard.js';
import { mintBotLiveKitToken } from '../voice/token.js';
import {
  computeShardId,
  GatewayIntentBits,
  GatewayOpcode,
  hasIntent,
  type GatewayEventName,
  type GatewayFrame,
} from './protocol.js';
import { deliverWebhookEvent, type WebhookFetch } from './webhook-dispatcher.js';

export interface GatewayConnection {
  id: string;
  ws: WebSocket;
  bot: AuthBot;
  shard: number;
  totalShards: number;
  seq: number;
  lastHeartbeatAt: number;
  connectedAt: number;
  sessionId: string;
}

export interface BotVoiceState {
  botId: string;
  channelId: string | null;
  spaceId: string | null;
  roomName: string | null;
  selfMute: boolean;
  selfDeaf: boolean;
  canSpeak: boolean;
  updatedAt: string;
}

export interface BotGatewayHubOptions {
  db?: Db;
  botsService?: BotsService;
  bridge?: PlatformBridge;
  wsRateLimiter?: BotTokenBucketLimiter;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  sweepIntervalMs?: number;
  webhookFetch?: WebhookFetch;
}

export class BotGatewayHub {
  private readonly customDb?: Db;
  private readonly botsService: BotsService;
  private readonly bridge: PlatformBridge;
  private readonly wsRateLimiter: BotTokenBucketLimiter;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly sweepIntervalMs: number;
  private readonly webhookFetch?: WebhookFetch;

  private wss: WebSocketServer | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly connectionsByBot = new Map<string, Set<GatewayConnection>>();
  private readonly closedUptimeMsByBot = new Map<string, number>();
  private readonly presenceByBot = new Map<
    string,
    { status: 'online' | 'idle' | 'dnd'; activity: string | null; updatedAt: string }
  >();
  private readonly voiceStatesByBot = new Map<string, BotVoiceState>();
  private serverAttached: Server | null = null;
  private readonly upgradeHandler: (
    request: IncomingMessage,
    socket: Socket,
    head: Buffer
  ) => void;

  constructor(options: BotGatewayHubOptions = {}) {
    this.customDb = options.db;
    this.botsService =
      options.botsService ?? (options.db ? new BotsService(options.db) : defaultBotsService);
    this.bridge = options.bridge ?? defaultPlatformBridge;
    this.wsRateLimiter =
      options.wsRateLimiter ??
      new BotTokenBucketLimiter({
        capacity: env.BOT_WS_EVENTS_PER_MINUTE,
        windowMs: 60_000,
        keyPrefix: 'ratelimit:bot:ws:',
      });
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 45_000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 5_000;
    this.webhookFetch = options.webhookFetch;

    this.upgradeHandler = (request, socket, head) => {
      void this.handleUpgrade(request, socket, head);
    };
  }

  private resolveDb(): Db {
    return this.customDb ?? getDb();
  }

  public attachToServer(server: Server): void {
    if (this.wss) return;

    this.wss = new WebSocketServer({ noServer: true });
    this.serverAttached = server;
    server.on('upgrade', this.upgradeHandler);

    this.sweepTimer = setInterval(() => {
      this.sweepDeadConnections();
    }, this.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  public async close(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }

    if (this.serverAttached) {
      this.serverAttached.off('upgrade', this.upgradeHandler);
      this.serverAttached = null;
    }

    for (const set of this.connectionsByBot.values()) {
      for (const conn of set) {
        try {
          conn.ws.close(1001, 'Server shutting down');
        } catch {
          // ignore
        }
      }
    }
    this.connectionsByBot.clear();

    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss!.close(() => resolve());
      });
      this.wss = null;
    }
  }

  private rejectUpgrade(socket: Socket, statusCode: number, statusText: string): void {
    try {
      socket.write(
        `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${statusText}`
      );
    } catch {
      // ignore
    }
    socket.destroy();
  }

  private async handleUpgrade(
    request: IncomingMessage,
    socket: Socket,
    head: Buffer
  ): Promise<void> {
    if (!this.wss) return;

    const parsedUrl = new URL(request.url || '/', 'http://localhost');
    if (parsedUrl.pathname !== '/gateway') {
      return;
    }

    const rawShard = parsedUrl.searchParams.get('shard') ?? '0';
    const rawTotalShards = parsedUrl.searchParams.get('total_shards') ?? '1';
    const shard = Number.parseInt(rawShard, 10);
    const totalShards = Number.parseInt(rawTotalShards, 10);

    if (
      !Number.isInteger(shard) ||
      !Number.isInteger(totalShards) ||
      totalShards < 1 ||
      shard < 0 ||
      shard >= totalShards
    ) {
      this.rejectUpgrade(socket, 400, 'Invalid shard configuration');
      return;
    }

    const authHeader =
      typeof request.headers.authorization === 'string'
        ? request.headers.authorization
        : parsedUrl.searchParams.get('token')
          ? `Bot ${parsedUrl.searchParams.get('token')}`
          : undefined;

    let bot: AuthBot;
    try {
      bot = await this.botsService.authenticateBotToken(authHeader);
    } catch {
      this.rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    this.wss.handleUpgrade(request, socket, head, (ws) => {
      void this.onConnection(ws, bot, shard, totalShards);
    });
  }

  private async onConnection(
    ws: WebSocket,
    bot: AuthBot,
    shard: number,
    totalShards: number
  ): Promise<void> {
    const now = Date.now();
    const conn: GatewayConnection = {
      id: crypto.randomUUID(),
      ws,
      bot,
      shard,
      totalShards,
      seq: 0,
      lastHeartbeatAt: now,
      connectedAt: now,
      sessionId: crypto.randomBytes(12).toString('hex'),
    };

    if (!this.connectionsByBot.has(bot.botId)) {
      this.connectionsByBot.set(bot.botId, new Set());
    }
    this.connectionsByBot.get(bot.botId)!.add(conn);

    ws.on('message', (raw) => {
      this.handleIncomingFrame(conn, raw);
    });

    const cleanup = () => {
      const set = this.connectionsByBot.get(bot.botId);
      if (set && set.has(conn)) {
        set.delete(conn);
        const elapsed = Math.max(0, Date.now() - conn.connectedAt);
        this.closedUptimeMsByBot.set(
          bot.botId,
          (this.closedUptimeMsByBot.get(bot.botId) ?? 0) + elapsed
        );
        if (set.size === 0) {
          this.connectionsByBot.delete(bot.botId);
          this.presenceByBot.delete(bot.botId);
          this.voiceStatesByBot.delete(bot.botId);
        }
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);

    // Send HELLO (op 10)
    this.sendFrame(conn.ws, {
      op: GatewayOpcode.HELLO,
      d: { heartbeat_interval: this.heartbeatIntervalMs },
    });

    // Send READY (op 0) with bot metadata & sharded installed spaces
    let spaces: Array<{ id: string; permissions: string; installedBy: string; locale: string }> = [];
    try {
      const installs = await getBotInstallsCollection(this.resolveDb())
        .find({ botId: bot.botId, targetType: 'space' })
        .toArray();
      const sharded = installs.filter(
        (inst) => computeShardId(inst.targetId, totalShards) === shard
      );
      spaces = await Promise.all(
        sharded.map(async (inst) => {
          const spaceLocale =
            (await this.bridge.getUserLocale?.(inst.installedBy).catch(() => null)) ||
            bot.locale ||
            'en-US';
          return {
            id: inst.targetId,
            permissions: inst.permissions,
            installedBy: inst.installedBy,
            locale: spaceLocale,
          };
        })
      );
    } catch {
      spaces = [];
    }

    let voiceStates: Array<{
      userId: string;
      spaceId: string;
      guildId: string;
      channelId: string;
      muted: boolean;
      deafened: boolean;
      joinedAt?: string;
    }> = [];
    const wantsVoice =
      ((bot.flags ?? 0) &
        (GatewayIntentBits.VOICE_CONNECT | GatewayIntentBits.GUILD_VOICE_STATES)) !==
      0;
    if (wantsVoice && spaces.length > 0 && typeof this.bridge.listActiveVoiceUsers === 'function') {
      try {
        const spaceIdSet = new Set(spaces.map((s) => s.id));
        const active = await this.bridge.listActiveVoiceUsers();
        voiceStates = active
          .filter((entry) => entry.spaceId && spaceIdSet.has(entry.spaceId) && entry.channelId)
          .map((entry) => ({
            userId: entry.userId,
            spaceId: entry.spaceId,
            guildId: entry.spaceId,
            channelId: entry.channelId,
            muted: Boolean(entry.muted),
            deafened: Boolean(entry.deafened),
            joinedAt: entry.joinedAt,
          }));
      } catch {
        voiceStates = [];
      }
    }

    conn.seq += 1;
    this.sendFrame(conn.ws, {
      op: GatewayOpcode.DISPATCH,
      t: 'READY',
      s: conn.seq,
      d: {
        v: 1,
        session_id: conn.sessionId,
        shard: [shard, totalShards],
        locale: bot.locale ?? 'en-US',
        bot: {
          id: bot.botId,
          name: bot.name,
          avatarUrl: bot.avatarUrl,
          ownerId: bot.ownerId,
          flags: bot.flags,
          isVerified: bot.isVerified,
          isBot: true,
          locale: bot.locale ?? 'en-US',
        },
        spaces,
        guilds: spaces,
        voiceStates,
        voice_states: voiceStates,
      },
    });
  }

  private handleIncomingFrame(conn: GatewayConnection, raw: unknown): void {
    let text = '';
    if (typeof raw === 'string') {
      text = raw;
    } else if (Buffer.isBuffer(raw)) {
      text = raw.toString('utf8');
    } else if (Array.isArray(raw)) {
      text = Buffer.concat(raw as Buffer[]).toString('utf8');
    } else {
      return;
    }

    let parsed: GatewayFrame;
    try {
      parsed = JSON.parse(text) as GatewayFrame;
    } catch {
      return;
    }

    if (parsed.op === GatewayOpcode.HEARTBEAT) {
      conn.lastHeartbeatAt = Date.now();
      this.sendFrame(conn.ws, { op: GatewayOpcode.HEARTBEAT_ACK });
    } else if (parsed.op === GatewayOpcode.HEARTBEAT_ACK) {
      conn.lastHeartbeatAt = Date.now();
    } else if (parsed.op === GatewayOpcode.PRESENCE_UPDATE) {
      const payload = (parsed.d ?? {}) as { status?: unknown; activity?: unknown };
      const rawStatus = typeof payload.status === 'string' ? payload.status.toLowerCase() : 'online';
      const status: 'online' | 'idle' | 'dnd' =
        rawStatus === 'idle' || rawStatus === 'dnd' ? rawStatus : 'online';
      const activity =
        typeof payload.activity === 'string' && payload.activity.trim()
          ? payload.activity.trim().slice(0, 128)
          : null;
      this.presenceByBot.set(conn.bot.botId, {
        status,
        activity,
        updatedAt: new Date().toISOString(),
      });
    } else if (parsed.op === GatewayOpcode.VOICE_STATE_UPDATE) {
      const payload = (parsed.d ?? {}) as {
        channel_id?: unknown;
        channelId?: unknown;
        space_id?: unknown;
        spaceId?: unknown;
        self_mute?: unknown;
        self_deaf?: unknown;
      };
      const rawChannel =
        payload.channel_id !== undefined ? payload.channel_id : payload.channelId;
      const channelId =
        typeof rawChannel === 'string' && rawChannel.trim() ? rawChannel.trim() : null;
      const rawSpace = payload.space_id !== undefined ? payload.space_id : payload.spaceId;
      const spaceId =
        typeof rawSpace === 'string' && rawSpace.trim() ? rawSpace.trim() : null;
      void this.handleVoiceStateUpdate(conn, {
        channelId,
        spaceId,
        selfMute: Boolean(payload.self_mute),
        selfDeaf: Boolean(payload.self_deaf),
      });
    } else if (parsed.op === GatewayOpcode.VOICE_STATE_MODIFY) {
      const payload = (parsed.d ?? {}) as {
        self_mute?: unknown;
        self_deaf?: unknown;
      };
      const prev = this.voiceStatesByBot.get(conn.bot.botId);
      const next: BotVoiceState = {
        botId: conn.bot.botId,
        channelId: prev?.channelId ?? null,
        spaceId: prev?.spaceId ?? null,
        roomName: prev?.roomName ?? null,
        selfMute:
          payload.self_mute !== undefined
            ? Boolean(payload.self_mute)
            : (prev?.selfMute ?? false),
        selfDeaf:
          payload.self_deaf !== undefined
            ? Boolean(payload.self_deaf)
            : (prev?.selfDeaf ?? false),
        canSpeak: prev?.canSpeak ?? false,
        updatedAt: new Date().toISOString(),
      };
      this.voiceStatesByBot.set(conn.bot.botId, next);
      if (next.channelId) {
        this.sendFrame(conn.ws, {
          op: GatewayOpcode.DISPATCH,
          t: 'VOICE_STATE_UPDATE',
          s: ++conn.seq,
          d: {
            botId: conn.bot.botId,
            channelId: next.channelId,
            spaceId: next.spaceId,
            self_mute: next.selfMute,
            self_deaf: next.selfDeaf,
            muted: next.selfMute,
            deafened: next.selfDeaf,
            at: next.updatedAt,
          },
        });
      }
    }
  }

  private async handleVoiceStateUpdate(
    conn: GatewayConnection,
    params: {
      channelId: string | null;
      spaceId: string | null;
      selfMute: boolean;
      selfDeaf: boolean;
    }
  ): Promise<void> {
    if (!params.channelId) {
      this.voiceStatesByBot.delete(conn.bot.botId);
      this.sendFrame(conn.ws, {
        op: GatewayOpcode.VOICE_SERVER_UPDATE,
        d: {
          channel_id: null,
          connected: false,
          self_mute: params.selfMute,
          self_deaf: params.selfDeaf,
        },
      });
      return;
    }

    if (!hasIntent(conn.bot.flags ?? 0, GatewayIntentBits.VOICE_CONNECT)) {
      this.sendFrame(conn.ws, {
        op: GatewayOpcode.VOICE_SERVER_UPDATE,
        d: {
          channel_id: params.channelId,
          error: 'missing_scope',
          message: 'Bot lacks the voice.connect scope (GatewayIntentBits.VOICE_CONNECT)',
        },
      });
      return;
    }

    let spaceId: string | null = params.spaceId;
    let canSpeak = false;
    try {
      const checked = await assertChannelPermission({
        db: this.resolveDb(),
        bridge: this.bridge,
        botId: conn.bot.botId,
        channelId: params.channelId,
        requiredBit: PermissionBits.CONNECT,
      }).catch(async (err) => {
        if (err?.code === 'channel_not_found' && params.spaceId) {
          const install = await assertSpacePermission({
            db: this.resolveDb(),
            botId: conn.bot.botId,
            spaceId: params.spaceId,
            requiredBit: PermissionBits.CONNECT,
          });
          return { conv: null, install };
        }
        throw err;
      });
      spaceId = checked.conv?.spaceId ?? params.spaceId ?? null;
      canSpeak = hasPermission(checked.install.permissions, PermissionBits.SPEAK);
    } catch (err: any) {
      this.sendFrame(conn.ws, {
        op: GatewayOpcode.VOICE_SERVER_UPDATE,
        d: {
          channel_id: params.channelId,
          error: err?.code ?? 'forbidden',
          message: err?.message ?? 'Insufficient voice permissions',
        },
      });
      return;
    }

    const lk = await mintBotLiveKitToken({
      botId: conn.bot.botId,
      botName: conn.bot.name,
      avatarUrl: conn.bot.avatarUrl ?? null,
      channelId: params.channelId,
      spaceId,
      canSpeak,
      canListen: !params.selfDeaf,
    });

    const state: BotVoiceState = {
      botId: conn.bot.botId,
      channelId: params.channelId,
      spaceId,
      roomName: lk.roomName,
      selfMute: params.selfMute,
      selfDeaf: params.selfDeaf,
      canSpeak,
      updatedAt: new Date().toISOString(),
    };
    this.voiceStatesByBot.set(conn.bot.botId, state);

    this.sendFrame(conn.ws, {
      op: GatewayOpcode.VOICE_SERVER_UPDATE,
      d: {
        channel_id: params.channelId,
        channelId: params.channelId,
        space_id: spaceId,
        room_name: lk.roomName,
        roomName: lk.roomName,
        livekit_url: lk.livekitUrl,
        livekitUrl: lk.livekitUrl,
        token: lk.token,
        can_speak: canSpeak,
        canSpeak,
        can_publish: canSpeak,
        can_subscribe: !params.selfDeaf,
        self_mute: params.selfMute,
        self_deaf: params.selfDeaf,
        sampleRate: 48000,
        channels: 2,
      },
    });
  }

  public getBotVoiceState(botId: string): BotVoiceState | null {
    return this.voiceStatesByBot.get(botId) ?? null;
  }

  public getBotPresence(botId: string): {
    status: 'online' | 'idle' | 'dnd' | 'offline';
    activity: string | null;
    updatedAt: string | null;
  } {
    const active = this.getBotMetrics(botId).isOnline;
    const saved = this.presenceByBot.get(botId);
    if (!active) {
      return { status: 'offline', activity: null, updatedAt: saved?.updatedAt ?? null };
    }
    if (saved) {
      return saved;
    }
    return { status: 'online', activity: null, updatedAt: null };
  }

  public getPresences(
    botIds: string[]
  ): Record<
    string,
    {
      status: 'online' | 'idle' | 'dnd' | 'offline';
      activity: string | null;
      updatedAt: string | null;
    }
  > {
    const out: Record<
      string,
      {
        status: 'online' | 'idle' | 'dnd' | 'offline';
        activity: string | null;
        updatedAt: string | null;
      }
    > = {};
    const targetIds = botIds.length > 0 ? botIds : Array.from(this.presenceByBot.keys());
    for (const id of targetIds) {
      out[id] = this.getBotPresence(id);
    }
    return out;
  }

  public sweepDeadConnections(nowMs: number = Date.now()): number {
    let closedCount = 0;
    for (const [botId, set] of this.connectionsByBot.entries()) {
      for (const conn of Array.from(set)) {
        if (nowMs - conn.lastHeartbeatAt > this.heartbeatTimeoutMs) {
          closedCount += 1;
          set.delete(conn);
          try {
            conn.ws.close(4009, 'Heartbeat timeout');
          } catch {
            // ignore
          }
        }
      }
      if (set.size === 0) {
        this.connectionsByBot.delete(botId);
      }
    }
    return closedCount;
  }

  private sendFrame(ws: WebSocket, frame: GatewayFrame): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame));
    }
  }

  public getBotMetrics(botId: string): {
    isOnline: boolean;
    activeConnections: number;
    wsUptimeSeconds: number;
  } {
    const set = this.connectionsByBot.get(botId);
    const active = set
      ? Array.from(set).filter((c) => c.ws.readyState === WebSocket.OPEN)
      : [];
    const now = Date.now();
    const activeMs = active.reduce(
      (sum, c) => sum + Math.max(0, now - c.connectedAt),
      0
    );
    const totalMs = (this.closedUptimeMsByBot.get(botId) ?? 0) + activeMs;
    return {
      isOnline: active.length > 0,
      activeConnections: active.length,
      wsUptimeSeconds: Math.floor(totalMs / 1000),
    };
  }

  public getConnectionCount(botId?: string): number {
    if (botId) {
      return this.connectionsByBot.get(botId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.connectionsByBot.values()) {
      for (const conn of set) {
        if (conn.ws.readyState === WebSocket.OPEN) {
          total += 1;
        }
      }
    }
    return total;
  }

  public async dispatchToBot(params: {
    botId: string;
    event: GatewayEventName;
    spaceId?: string | null;
    data: Record<string, unknown>;
    botDoc?: BotDocument | null;
  }): Promise<'ws' | 'webhook' | 'rate_limited' | 'dropped'> {
    const activeSet = this.connectionsByBot.get(params.botId);
    const matchingConns = activeSet
      ? Array.from(activeSet).filter(
          (conn) =>
            conn.ws.readyState === WebSocket.OPEN &&
            computeShardId(params.spaceId, conn.totalShards) === conn.shard
        )
      : [];

    if (matchingConns.length > 0) {
      const rl = await this.wsRateLimiter.consume(params.botId);
      if (!rl.allowed) {
        return 'rate_limited';
      }

      for (const conn of matchingConns) {
        conn.seq += 1;
        this.sendFrame(conn.ws, {
          op: GatewayOpcode.DISPATCH,
          t: params.event,
          s: conn.seq,
          d: params.data,
        });
      }
      return 'ws';
    }

    // Bot has no live WS connection for this shard; check overall online state vs webhook fallback
    const hasAnyOpenWs =
      activeSet !== undefined &&
      Array.from(activeSet).some((conn) => conn.ws.readyState === WebSocket.OPEN);

    if (hasAnyOpenWs) {
      // Bot IS connected, just not on the shard owning this space -> do not fire offline webhook
      return 'dropped';
    }

    // Offline fallback to webhookUrl if configured
    let botDoc = params.botDoc;
    if (!botDoc) {
      const bots = getBotsCollection(this.resolveDb());
      const { ObjectId } = await import('mongodb');
      if (ObjectId.isValid(params.botId)) {
        botDoc = await bots.findOne({ _id: new ObjectId(params.botId) });
      }
    }

    if (botDoc?.webhookUrl) {
      const ok = await deliverWebhookEvent({
        botId: params.botId,
        webhookUrl: botDoc.webhookUrl,
        webhookSecret: botDoc.webhookSecret ?? null,
        event: params.event,
        data: params.data,
        fetchImpl: this.webhookFetch,
      });
      return ok ? 'webhook' : 'dropped';
    }

    return 'dropped';
  }
}
