import crypto from 'node:crypto';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { authenticateJwt } from '../../plugins/jwt.js';
import {
  getActivityInstancesCollection,
  getActivityTicketsCollection,
  getBotActivitiesCollection,
  getBotInstallsCollection,
  getDb,
  type BotActivityDocument,
  type ActivityPlayerEntry,
} from '../../plugins/mongo.js';
import { sha256Hex } from '../../utils/crypto.js';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../../utils/errors.js';
import { BotsService, defaultBotsService } from '../bots/service.js';
import { defaultPlatformBridge, type PlatformBridge } from '../bridges/platform-bridge.js';
import type { BotGatewayHub } from '../gateway/hub.js';
import {
  ActivityBundleStore,
  extractAndValidateHtml,
  extractAndValidateZip,
  sanitizeBundlePath,
  validateExternalUrl,
} from './bundle-store.js';
import { buildActivitySdkScript } from './sdk-script.js';

const SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const MAX_UPLOAD_BODY_BYTES = 16 * 1024 * 1024; // 16 MB for base64 10 MB ZIP

// Simple in-memory per-ticket action rate limiter (20 actions/sec per player)
const actionBuckets = new Map<string, { count: number; resetAt: number }>();
function checkActionRate(key: string, maxPerSec = 20): boolean {
  const now = Date.now();
  const cur = actionBuckets.get(key);
  if (!cur || now >= cur.resetAt) {
    actionBuckets.set(key, { count: 1, resetAt: now + 1000 });
    return true;
  }
  if (cur.count >= maxPerSec) return false;
  cur.count += 1;
  return true;
}

// In-memory SSE subscriber registry per instanceId
type SseClient = {
  id: string;
  userId: string;
  write: (event: string, data: unknown) => void;
  close: () => void;
};
const instanceSubscribers = new Map<string, Set<SseClient>>();

function broadcastToInstance(instanceId: string, event: string, data: unknown): void {
  const subs = instanceSubscribers.get(instanceId);
  if (!subs) return;
  for (const sub of subs) {
    try {
      sub.write(event, data);
    } catch {
      subs.delete(sub);
    }
  }
}

const upsertActivitySchema = z.object({
  slug: z.string().trim().toLowerCase().regex(SLUG_REGEX, 'Slug must be 2-48 lowercase letters, numbers, - or _'),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).optional().default(''),
  iconUrl: z.string().url().nullable().optional(),
  sourceType: z.enum(['html', 'zip', 'external']),
  html: z.string().optional(),
  zipBase64: z.string().optional(),
  externalUrl: z.string().optional(),
  mode: z.enum(['modal', 'inline']).optional().default('modal'),
  minPlayers: z.coerce.number().int().min(1).max(50).optional().default(1),
  maxPlayers: z.coerce.number().int().min(1).max(50).optional().default(8),
  enabled: z.boolean().optional().default(true),
});

const launchBodySchema = z.object({
  botId: z.string().min(1),
  slug: z.string().trim().toLowerCase().regex(SLUG_REGEX),
  conversationId: z.string().min(1),
  spaceId: z.string().nullable().optional(),
  instanceId: z.string().max(100).optional(),
  platform: z.enum(['web', 'desktop', 'mobile']).optional().default('web'),
});

const actionBodySchema = z.object({
  ticket: z.string().min(16),
  action: z.string().trim().min(1).max(64),
  payload: z.unknown().optional(),
});

const scoreBodySchema = z.object({
  ticket: z.string().min(16),
  score: z.coerce.number().finite(),
  meta: z.record(z.string(), z.unknown()).optional().nullable(),
});

const stateUpdateBodySchema = z.object({
  state: z.unknown(),
});

const postResultBodySchema = z.object({
  content: z.string().max(2000).optional(),
  cards: z.array(z.record(z.string(), z.unknown())).max(5).optional(),
  title: z.string().max(120).optional(),
  description: z.string().max(2000).optional(),
  color: z.string().max(20).optional(),
});

function formatActivity(doc: BotActivityDocument, baseUrl: string) {
  return {
    id: doc._id?.toString() ?? `${doc.botId}:${doc.slug}`,
    botId: doc.botId,
    slug: doc.slug,
    name: doc.name,
    description: doc.description ?? '',
    iconUrl: doc.iconUrl ?? null,
    sourceType: doc.sourceType,
    externalUrl: doc.externalUrl ?? null,
    externalDomain: doc.externalDomain ?? null,
    mode: doc.mode ?? 'modal',
    minPlayers: doc.minPlayers ?? 1,
    maxPlayers: doc.maxPlayers ?? 8,
    enabled: doc.enabled !== false,
    version: doc.version ?? 1,
    fileCount: doc.fileCount ?? 0,
    totalBytes: doc.totalBytes ?? 0,
    playUrl:
      doc.sourceType === 'external'
        ? doc.externalUrl
        : `${baseUrl}/play/${encodeURIComponent(doc.botId)}/${encodeURIComponent(doc.slug)}`,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export interface ActivitiesRouteDeps {
  db?: Db;
  botsService?: BotsService;
  gatewayHub: BotGatewayHub;
  bridge?: PlatformBridge;
}

export function createActivitiesRoutes(deps: ActivitiesRouteDeps): FastifyPluginAsync {
  const botsService =
    deps.botsService ?? (deps.db ? new BotsService(deps.db) : defaultBotsService);
  const bridge = deps.bridge ?? defaultPlatformBridge;
  const resolveDb = () => deps.db ?? getDb();
  const baseUrl = () => env.ACTIVITIES_PUBLIC_URL.replace(/\/+$/, '');
  const sdkUrl = () => `${baseUrl()}/sdk/nebron-activity.js`;

  async function saveActivity(botId: string, rawBody: unknown) {
    const body = upsertActivitySchema.parse(rawBody ?? {});
    const db = resolveDb();
    const col = getBotActivitiesCollection(db);
    const store = new ActivityBundleStore(db);

    const existing = await col.findOne({ botId, slug: body.slug });
    const version = (existing?.version ?? 0) + 1;

    let fileCount = 0;
    let totalBytes = 0;
    let externalUrl: string | null = null;
    let externalOrigin: string | null = null;
    let externalDomain: string | null = null;

    if (body.sourceType === 'html') {
      if (!body.html || !body.html.trim()) {
        throw new BadRequestError('html field is required for sourceType="html"', 'missing_html');
      }
      const entries = extractAndValidateHtml(body.html, sdkUrl());
      const stored = await store.replaceBundle(botId, body.slug, version, entries);
      fileCount = stored.fileCount;
      totalBytes = stored.totalBytes;
    } else if (body.sourceType === 'zip') {
      if (!body.zipBase64 || !body.zipBase64.trim()) {
        throw new BadRequestError('zipBase64 field is required for sourceType="zip"', 'missing_zip');
      }
      const stripped = body.zipBase64.replace(/^data:[^;]+;base64,/, '');
      const buf = Buffer.from(stripped, 'base64');
      const entries = extractAndValidateZip(buf, sdkUrl());
      const stored = await store.replaceBundle(botId, body.slug, version, entries);
      fileCount = stored.fileCount;
      totalBytes = stored.totalBytes;
    } else {
      if (!body.externalUrl || !body.externalUrl.trim()) {
        throw new BadRequestError('externalUrl field is required for sourceType="external"', 'missing_url');
      }
      const validated = validateExternalUrl(body.externalUrl);
      externalUrl = validated.url;
      externalOrigin = validated.origin;
      externalDomain = validated.domain;
      // Clean up any old uploaded files if switching from html/zip to external
      if (existing && existing.sourceType !== 'external') {
        await store.deleteBundle(botId, body.slug);
      }
    }

    const now = new Date();
    const doc: Omit<BotActivityDocument, '_id'> = {
      botId,
      slug: body.slug,
      name: body.name,
      description: body.description,
      iconUrl: body.iconUrl ?? null,
      sourceType: body.sourceType,
      externalUrl,
      externalOrigin,
      externalDomain,
      mode: body.mode,
      minPlayers: body.minPlayers,
      maxPlayers: Math.max(body.minPlayers, body.maxPlayers),
      enabled: body.enabled,
      version,
      fileCount,
      totalBytes,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    await col.updateOne({ botId, slug: body.slug }, { $set: doc }, { upsert: true });
    const saved = await col.findOne({ botId, slug: body.slug });
    return formatActivity(saved!, baseUrl());
  }

  async function verifyTicket(ticket: string, instanceId: string) {
    const db = resolveDb();
    const ticketsCol = getActivityTicketsCollection(db);
    const ticketHash = sha256Hex(ticket);
    const doc = await ticketsCol.findOne({ ticketHash, instanceId });
    if (!doc || doc.expiresAt.getTime() < Date.now()) {
      throw new UnauthorizedError('Invalid or expired activity ticket');
    }
    return doc;
  }

  async function assertBotAccess(botId: string, userId: string) {
    const bot = await botsService.getBotById(botId);
    const allowed = bot.ownerId === userId || (bot.teamMemberIds ?? []).includes(userId);
    if (!allowed) {
      throw new ForbiddenError('Only the bot owner or team can manage activities');
    }
    return bot;
  }

  async function resolvePlayerProfile(userId: string): Promise<ActivityPlayerEntry> {
    const profile = await bridge.getUserProfile(userId).catch(() => null);
    const displayName =
      (typeof profile?.displayName === 'string' && profile.displayName.trim()) ||
      (typeof profile?.username === 'string' && profile.username.trim()) ||
      'Player';
    const username =
      (typeof profile?.username === 'string' && profile.username.trim()) || displayName;
    return {
      id: userId,
      username,
      displayName,
      avatarUrl: typeof profile?.avatarUrl === 'string' ? profile.avatarUrl : null,
      isVerified: Boolean(profile?.isVerified),
      joinedAt: new Date().toISOString(),
    };
  }

  return async (app: FastifyInstance) => {
    // -----------------------------------------------------------------------
    // 1. Public Isolated SDK & Bundle Host (activities.nebron.live)
    // -----------------------------------------------------------------------
    app.get('/sdk/nebron-activity.js', async (_req, reply) => {
      reply
        .header('Content-Type', 'application/javascript; charset=utf-8')
        .header('Cache-Control', 'public, max-age=300')
        .header('Cross-Origin-Resource-Policy', 'cross-origin')
        .header('X-Content-Type-Options', 'nosniff')
        .send(buildActivitySdkScript());
    });

    const serveBundleFile = async (
      botId: string,
      slug: string,
      wildcard: string,
      reply: any
    ) => {
      const db = resolveDb();
      const act = await getBotActivitiesCollection(db).findOne({ botId, slug });
      if (!act || act.enabled === false) {
        return reply.status(404).type('text/plain').send('Activity not found or disabled.');
      }
      if (act.sourceType === 'external') {
        return reply.status(404).type('text/plain').send('This activity is hosted externally.');
      }
      const targetPath = sanitizeBundlePath(wildcard || 'index.html') ?? 'index.html';
      const store = new ActivityBundleStore(db);
      const file = await store.openFile(botId, slug, targetPath);
      if (!file) {
        return reply.status(404).type('text/plain').send('Asset not found.');
      }

      const csp = [
        "default-src 'self' data: blob: https:",
        `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: ${baseUrl()} https:`,
        "style-src 'self' 'unsafe-inline' https:",
        "img-src 'self' data: blob: https:",
        "font-src 'self' data: https:",
        "media-src 'self' data: blob: https:",
        "connect-src 'self' https: wss:",
        "frame-ancestors https://app.nebron.live https://bot.nebron.live https://dev.nebron.live https://*.nebron.live http://localhost:3000 http://localhost:3001",
      ].join('; ');

      reply
        .header('Content-Type', file.contentType)
        .header('Content-Security-Policy', csp)
        .header('X-Content-Type-Options', 'nosniff')
        .header('Referrer-Policy', 'no-referrer')
        .header('Cross-Origin-Resource-Policy', 'cross-origin')
        .header('Cache-Control', targetPath === 'index.html' ? 'no-cache' : 'public, max-age=3600');
      return reply.send(file.stream);
    };

    app.get('/play/:botId/:slug', async (req, reply) => {
      const { botId, slug } = req.params as { botId: string; slug: string };
      return serveBundleFile(botId, slug, 'index.html', reply);
    });

    app.get('/play/:botId/:slug/*', async (req, reply) => {
      const params = req.params as { botId: string; slug: string; '*': string };
      return serveBundleFile(params.botId, params.slug, params['*'] || 'index.html', reply);
    });

    // -----------------------------------------------------------------------
    // 2. Developer Dashboard & Bot SDK Management Routes
    // -----------------------------------------------------------------------
    app.get('/bots/:botId/activities', { preHandler: authenticateJwt }, async (request) => {
      const { botId } = request.params as { botId: string };
      await assertBotAccess(botId, request.user!.userId);
      const docs = await getBotActivitiesCollection(resolveDb())
        .find({ botId })
        .sort({ updatedAt: -1 })
        .toArray();
      return { activities: docs.map((d) => formatActivity(d, baseUrl())) };
    });

    app.post(
      '/bots/:botId/activities',
      { bodyLimit: MAX_UPLOAD_BODY_BYTES, preHandler: authenticateJwt },
      async (request, reply) => {
        const { botId } = request.params as { botId: string };
        await assertBotAccess(botId, request.user!.userId);
        const activity = await saveActivity(botId, request.body);
        return reply.status(201).send({ activity });
      }
    );

    app.delete('/bots/:botId/activities/:slug', { preHandler: authenticateJwt }, async (request) => {
      const { botId, slug } = request.params as { botId: string; slug: string };
      await assertBotAccess(botId, request.user!.userId);
      const db = resolveDb();
      const store = new ActivityBundleStore(db);
      await store.deleteBundle(botId, slug);
      await getBotActivitiesCollection(db).deleteOne({ botId, slug });
      return { deleted: true, slug };
    });

    app.get('/gateway/activities', async (request) => {
      const bot = await botsService.authenticateBotToken(request.headers.authorization);
      const docs = await getBotActivitiesCollection(resolveDb())
        .find({ botId: bot.botId })
        .sort({ updatedAt: -1 })
        .toArray();
      return { activities: docs.map((d) => formatActivity(d, baseUrl())) };
    });

    app.put(
      '/gateway/activities',
      { bodyLimit: MAX_UPLOAD_BODY_BYTES },
      async (request) => {
        const bot = await botsService.authenticateBotToken(request.headers.authorization);
        const activity = await saveActivity(bot.botId, request.body);
        return { activity };
      }
    );

    app.delete('/gateway/activities/:slug', async (request) => {
      const bot = await botsService.authenticateBotToken(request.headers.authorization);
      const { slug } = request.params as { slug: string };
      const db = resolveDb();
      const store = new ActivityBundleStore(db);
      await store.deleteBundle(bot.botId, slug);
      await getBotActivitiesCollection(db).deleteOne({ botId: bot.botId, slug });
      return { deleted: true, slug };
    });

    app.post('/gateway/activities/instances/:instanceId/state', async (request) => {
      const bot = await botsService.authenticateBotToken(request.headers.authorization);
      const { instanceId } = request.params as { instanceId: string };
      const body = stateUpdateBodySchema.parse(request.body ?? {});
      const db = resolveDb();
      const instances = getActivityInstancesCollection(db);
      const inst = await instances.findOne({ instanceId, botId: bot.botId });
      if (!inst) throw new NotFoundError('Activity instance not found', 'instance_not_found');
      await instances.updateOne(
        { instanceId },
        { $set: { state: body.state ?? null, updatedAt: new Date() } }
      );
      broadcastToInstance(instanceId, 'state', body.state ?? null);
      return { ok: true, instanceId };
    });

    app.post('/gateway/activities/instances/:instanceId/result', async (request) => {
      const bot = await botsService.authenticateBotToken(request.headers.authorization);
      const { instanceId } = request.params as { instanceId: string };
      const body = postResultBodySchema.parse(request.body ?? {});
      const db = resolveDb();
      const inst = await getActivityInstancesCollection(db).findOne({
        instanceId,
        botId: bot.botId,
      });
      if (!inst) throw new NotFoundError('Activity instance not found', 'instance_not_found');

      const cards =
        body.cards ??
        (body.title || body.description
          ? [
              {
                title: body.title ?? 'Game Result',
                description: body.description ?? '',
                color: body.color ?? '#22c55e',
              },
            ]
          : undefined);

      const message = await bridge.sendBotMessage(inst.conversationId, {
        senderId: bot.botId,
        botName: bot.name,
        botAvatarUrl: bot.avatarUrl,
        content: body.content,
        cards,
      });
      return { ok: true, message };
    });

    // -----------------------------------------------------------------------
    // 3. Player Launch & Realtime Bridge Routes (app.nebron.live)
    // -----------------------------------------------------------------------
    app.post('/activities/launch', { preHandler: authenticateJwt }, async (request) => {
      const userId = request.user!.userId;
      const body = launchBodySchema.parse(request.body ?? {});
      const db = resolveDb();

      const activity = await getBotActivitiesCollection(db).findOne({
        botId: body.botId,
        slug: body.slug,
      });
      if (!activity || activity.enabled === false) {
        throw new NotFoundError('Activity not found or disabled', 'activity_not_found');
      }

      // STRICT RULE: If launched inside a Space, the bot MUST be installed in that Space.
      const meta = await bridge.getConversationMeta(body.conversationId).catch(() => null);
      const effectiveSpaceId = body.spaceId ?? meta?.spaceId ?? null;
      if (effectiveSpaceId) {
        const install = await getBotInstallsCollection(db).findOne({
          botId: body.botId,
          targetId: effectiveSpaceId,
          targetType: 'space',
        });
        if (!install) {
          throw new ForbiddenError(
            'This bot is not installed in this Space. Add the bot to the Space first.',
            'bot_not_installed'
          );
        }
      }

      const player = await resolvePlayerProfile(userId);
      const instances = getActivityInstancesCollection(db);
      const instanceId =
        body.instanceId?.trim() ||
        `act_${crypto.randomBytes(8).toString('hex')}`;

      const now = new Date();
      let playersList: ActivityPlayerEntry[];
      let currentState: unknown = null;
      const existingInst = await instances.findOne({ instanceId });
      if (!existingInst) {
        playersList = [player];
        await instances.insertOne({
          instanceId,
          botId: body.botId,
          slug: body.slug,
          conversationId: body.conversationId,
          spaceId: effectiveSpaceId,
          hostUserId: userId,
          players: playersList,
          state: null,
          scores: [],
          createdAt: now,
          updatedAt: now,
        });
      } else {
        if (existingInst.botId !== body.botId || existingInst.slug !== body.slug) {
          throw new ForbiddenError('Instance belongs to a different activity', 'instance_mismatch');
        }
        const already = existingInst.players.some((p) => p.id === player.id);
        if (!already && existingInst.players.length >= (activity.maxPlayers || 8)) {
          throw new ForbiddenError('This game session is full', 'session_full');
        }
        playersList = already
          ? existingInst.players.map((p) => (p.id === player.id ? player : p))
          : [...existingInst.players, player];
        currentState = existingInst.state ?? null;
        await instances.updateOne(
          { instanceId },
          { $set: { players: playersList, updatedAt: now } }
        );
        broadcastToInstance(instanceId, 'players', playersList);
      }

      const rawTicket = `nb_act_${crypto.randomBytes(24).toString('hex')}`;
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 min active play ticket
      await getActivityTicketsCollection(db).insertOne({
        ticketHash: sha256Hex(rawTicket),
        instanceId,
        botId: body.botId,
        slug: body.slug,
        userId,
        conversationId: body.conversationId,
        spaceId: effectiveSpaceId,
        expiresAt,
      });

      // Notify bot over WS / webhook
      await deps.gatewayHub.dispatchToBot({
        botId: body.botId,
        event: 'ACTIVITY_LAUNCH',
        spaceId: effectiveSpaceId,
        data: {
          instanceId,
          slug: body.slug,
          activityId: activity._id?.toString() ?? `${body.botId}:${body.slug}`,
          conversationId: body.conversationId,
          spaceId: effectiveSpaceId,
          user: player,
          players: playersList,
          timestamp: now.toISOString(),
        },
      });

      const baseLaunchUrl =
        activity.sourceType === 'external'
          ? activity.externalUrl!
          : `${baseUrl()}/play/${encodeURIComponent(body.botId)}/${encodeURIComponent(body.slug)}`;

      const launchUrl = `${baseLaunchUrl}#nebron_ticket=${encodeURIComponent(rawTicket)}`;

      return {
        ticket: rawTicket,
        launchUrl,
        frameOrigin:
          activity.sourceType === 'external'
            ? activity.externalOrigin
            : baseUrl(),
        activity: formatActivity(activity, baseUrl()),
        context: {
          spaceId: effectiveSpaceId,
          channelId: body.conversationId,
          instanceId,
          botId: body.botId,
          activityId: activity._id?.toString() ?? `${body.botId}:${body.slug}`,
          theme: 'dark',
          platform: body.platform,
        },
        user: player,
        players: playersList,
        state: currentState,
      };
    });

    app.get('/activities/session/:instanceId/stream', async (req, reply) => {
      const { instanceId } = req.params as { instanceId: string };
      const { ticket } = req.query as { ticket?: string };
      if (!ticket) {
        return reply.status(401).send({ error: { code: 'unauthorized', message: 'Ticket required' } });
      }
      const ticketDoc = await verifyTicket(ticket, instanceId);

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const clientId = crypto.randomUUID();
      const write = (event: string, data: unknown) => {
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      const sub: SseClient = {
        id: clientId,
        userId: ticketDoc.userId,
        write,
        close: () => {
          try {
            reply.raw.end();
          } catch {
            // ignore
          }
        },
      };

      let set = instanceSubscribers.get(instanceId);
      if (!set) {
        set = new Set();
        instanceSubscribers.set(instanceId, set);
      }
      set.add(sub);

      // Push initial snapshot
      const inst = await getActivityInstancesCollection(resolveDb()).findOne({ instanceId });
      if (inst) {
        write('players', inst.players);
        if (inst.state !== null && inst.state !== undefined) {
          write('state', inst.state);
        }
      }

      const ping = setInterval(() => {
        try {
          reply.raw.write(': keepalive\n\n');
        } catch {
          clearInterval(ping);
        }
      }, 20000);

      req.raw.on('close', () => {
        clearInterval(ping);
        const cur = instanceSubscribers.get(instanceId);
        if (cur) {
          cur.delete(sub);
          if (cur.size === 0) instanceSubscribers.delete(instanceId);
        }
      });

      return reply.hijack();
    });

    app.post('/activities/session/:instanceId/action', async (request) => {
      const { instanceId } = request.params as { instanceId: string };
      const body = actionBodySchema.parse(request.body ?? {});
      const ticketDoc = await verifyTicket(body.ticket, instanceId);

      if (!checkActionRate(`${ticketDoc.userId}:${instanceId}`)) {
        throw new BadRequestError('Too many game actions per second', 'rate_limited');
      }

      const db = resolveDb();
      const inst = await getActivityInstancesCollection(db).findOne({ instanceId });
      const player = inst?.players.find((p) => p.id === ticketDoc.userId) ??
        (await resolvePlayerProfile(ticketDoc.userId));

      await deps.gatewayHub.dispatchToBot({
        botId: ticketDoc.botId,
        event: 'ACTIVITY_ACTION',
        spaceId: ticketDoc.spaceId,
        data: {
          instanceId,
          slug: ticketDoc.slug,
          conversationId: ticketDoc.conversationId,
          spaceId: ticketDoc.spaceId,
          action: body.action,
          payload: body.payload ?? null,
          user: player,
          timestamp: new Date().toISOString(),
        },
      });

      return { ok: true };
    });

    app.post('/activities/session/:instanceId/score', async (request) => {
      const { instanceId } = request.params as { instanceId: string };
      const body = scoreBodySchema.parse(request.body ?? {});
      const ticketDoc = await verifyTicket(body.ticket, instanceId);

      const db = resolveDb();
      const player = await resolvePlayerProfile(ticketDoc.userId);
      const scoreEntry = {
        userId: player.id,
        username: player.username,
        displayName: player.displayName,
        score: body.score,
        meta: body.meta ?? null,
        at: new Date().toISOString(),
      };

      await getActivityInstancesCollection(db).updateOne(
        { instanceId },
        { $push: { scores: scoreEntry }, $set: { updatedAt: new Date() } }
      );

      await deps.gatewayHub.dispatchToBot({
        botId: ticketDoc.botId,
        event: 'ACTIVITY_SCORE',
        spaceId: ticketDoc.spaceId,
        data: {
          instanceId,
          slug: ticketDoc.slug,
          conversationId: ticketDoc.conversationId,
          spaceId: ticketDoc.spaceId,
          user: player,
          score: body.score,
          meta: body.meta ?? null,
          timestamp: scoreEntry.at,
        },
      });

      return { ok: true, score: scoreEntry };
    });

    app.post('/activities/session/:instanceId/leave', async (request) => {
      const { instanceId } = request.params as { instanceId: string };
      const body = z.object({ ticket: z.string().min(16) }).parse(request.body ?? {});
      const ticketDoc = await verifyTicket(body.ticket, instanceId);

      const db = resolveDb();
      const instances = getActivityInstancesCollection(db);
      const inst = await instances.findOne({ instanceId });
      if (inst) {
        const remaining = inst.players.filter((p) => p.id !== ticketDoc.userId);
        await instances.updateOne(
          { instanceId },
          { $set: { players: remaining, updatedAt: new Date() } }
        );
        broadcastToInstance(instanceId, 'players', remaining);
      }

      await deps.gatewayHub.dispatchToBot({
        botId: ticketDoc.botId,
        event: 'ACTIVITY_LEAVE',
        spaceId: ticketDoc.spaceId,
        data: {
          instanceId,
          slug: ticketDoc.slug,
          conversationId: ticketDoc.conversationId,
          spaceId: ticketDoc.spaceId,
          userId: ticketDoc.userId,
          timestamp: new Date().toISOString(),
        },
      });

      return { ok: true };
    });
  };
}
